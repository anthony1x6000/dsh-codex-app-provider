import assert from 'node:assert/strict'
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
