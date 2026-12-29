import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { CodexAppAdapter } from '../lib/adapter.js'
import { registerProvider, SETTINGS_NS } from '../lib/host.js'
import { baseConfig, makeServer } from './helpers.mjs'

const raw = (id, extra = {}) => ({ id, displayName: id.toUpperCase(), hidden: false, inputModalities: ['text', 'image', 'audio'], supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'fast' }], defaultReasoningEffort: 'low', ...extra })
const pages = (params) => params.cursor === 'p2'
  ? { data: [raw('gpt-c')], nextCursor: null }
  : { data: [raw('gpt-a'), raw('gpt-b'), raw('gpt-secret', { hidden: true })], nextCursor: 'p2' }

function makeAdapter(config = {}, server = makeServer({ responses: { 'model/list': pages } })) {
  return { server, adapter: new CodexAppAdapter({ config: { ...baseConfig, ...config }, supervisor: { acquire: async () => server }, sessionLog: { append() {}, readThread: () => undefined, writeThread() {} } }) }
}
const ids = list => list.map(model => model.id)

test('the catalog reads every page, hides hidden models, and advertises only modalities DSH knows', async () => {
  const { adapter } = makeAdapter()
  const models = await adapter.listModels('codex-app')
  assert.deepEqual(ids(models), ['gpt-a', 'gpt-b', 'gpt-c'])
  assert.deepEqual(models[0].inputModalities, ['text', 'image'])
  assert.equal(models[0].name, 'GPT-A')
})

test('a curated list narrows the picker live, while discovery and stored selections keep every model', async () => {
  let curated = ['gpt-c', 'gpt-a']
  const models = { get: () => curated, [Symbol.for('cosmokit.volatile.write')]() {} }
  const { adapter } = makeAdapter({ models })
  assert.deepEqual(ids(await adapter.listModels('codex-app')), ['gpt-c', 'gpt-a'])
  assert.deepEqual(ids(await adapter.discoverModels()), ['gpt-a', 'gpt-b', 'gpt-c'])
  assert.equal((await adapter.resolveModel('codex-app', 'gpt-b')).name, 'GPT-B')
  curated = undefined
  assert.equal((await adapter.listModels('codex-app')).length, 3)
})

test('a failed refresh keeps the last good catalog', async () => {
  let fail = false
  let now = 0
  const server = makeServer({ responses: { 'model/list': (params) => { if (fail) throw new Error('down'); return pages(params) } } })
  const { adapter } = makeAdapter({ now: () => now }, server)
  await adapter.listModels('codex-app')
  fail = true
  now = 60 * 60_000
  assert.equal((await adapter.listModels('codex-app')).length, 3)
})

test('the settings namespace is the config row id, or the Models page hides the provider', async () => {
  const calls = {}
  const events = new Map()
  const emitted = []
  let dispose
  const ctx = {
    on: (event, handler) => events.set(event, handler),
    emit: (...args) => emitted.push(args),
    effect: (run) => { dispose = run() },
    llm: {
      registerAdapter: (routes) => { calls.routes = routes; return () => { calls.adapterGone = true } },
      registerModelDiscovery: (ns, discover) => { calls.ns = ns; calls.discover = discover; return () => { calls.discoveryGone = true } },
      registerConfigurableProviders: (entries) => { calls.entries = entries; return () => { calls.directoryGone = true } },
    },
  }
  const { adapter } = makeAdapter()
  registerProvider(ctx, { adapter, displayName: 'Codex' })
  assert.equal(SETTINGS_NS, 'codex-app')
  assert.deepEqual(calls.routes, ['codex-app'])
  assert.equal(calls.ns, 'codex-app')
  assert.deepEqual(calls.entries, [{ provider: 'codex-app', displayName: 'Codex', settingsNs: 'codex-app', settingsPath: [] }])
  assert.deepEqual(await calls.discover(), [{ id: 'gpt-a', name: 'GPT-A' }, { id: 'gpt-b', name: 'GPT-B' }, { id: 'gpt-c', name: 'GPT-C' }])
  events.get('loader/volatile-update')()
  assert.deepEqual(emitted, [['llm/models-updated', 'codex-app']])
  dispose()
  assert.ok(calls.adapterGone && calls.discoveryGone && calls.directoryGone)
})

test('the adapter answers every question the DSH runtime asks an adapter', () => {
  const { adapter } = makeAdapter()
  // The token meter calls this on every measurement; a throw there disables all compaction.
  assert.equal(adapter.imageRequestPricing('codex-app', 'gpt-a'), undefined)
  assert.deepEqual(adapter.imageRequestTarget('codex-app', 'gpt-a', { width: 4, height: 3, bytes: 99 }), {
    width: 4, height: 3, maxImageBytes: 99, imageTargetBytes: 99,
  })
})

test('the context window comes from Codex\'s own model cache until a turn reports it', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'))
  try {
    writeFileSync(join(home, 'models_cache.json'), JSON.stringify({ models: [
      { slug: 'gpt-a', context_window: 500_000, effective_context_window_percent: 95 },
      { slug: 'gpt-b', context_window: 272_000 },
      { slug: 'gpt-c' },
    ] }))
    const { adapter } = makeAdapter({ codexHome: home, defaultContextWindow: 1_000 })
    const windowOf = async model => (await adapter.resolveModel('codex-app', model)).context.contextWindow
    assert.equal(await windowOf('gpt-a'), 475_000)
    assert.equal(await windowOf('gpt-b'), 272_000)
    assert.equal(await windowOf('gpt-c'), 1_000)
    adapter.contextWindows.set('gpt-a', 400_000)
    assert.equal(await windowOf('gpt-a'), 400_000)
    writeFileSync(join(home, 'models_cache.json'), 'not json')
    assert.equal(await windowOf('gpt-b'), 1_000)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
