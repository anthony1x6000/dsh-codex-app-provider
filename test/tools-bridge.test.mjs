import assert from 'node:assert/strict'
import test from 'node:test'

import { CodexAppAdapter } from '../lib/adapter.js'
import { CodexAppServer } from '../lib/app-server.js'
import { createSessionLog, ITEM_RECORD_TYPE } from '../lib/binding.js'
import {
  DSH_CORE_TOOLS,
  LAZY_CALL_TOOL,
  LAZY_SEARCH_TOOL,
  buildLazyToolPool,
  formatDynamicToolError,
  handleLazyToolSearch,
  normalizeToolArguments,
  selectBridgeTools,
  toDynamicToolContent,
} from '../lib/tools.js'

const sampleTools = [
  { name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
  { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  { name: 'skill', description: 'Load skill', parameters: { type: 'object' } },
  { name: 'subagent', description: 'Spawn subagent', parameters: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] } },
  { name: 'notion_search', description: 'Search Notion', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
  { name: 'cu_screenshot', description: 'Take screenshot' },
  { name: 'blender_render', description: 'Render scene', parameters: null },
]

test('selectBridgeTools defaults to lazy meta-tools and plugins mode omits DSH core twins', () => {
  const defaultSpecs = selectBridgeTools(sampleTools, {})
  assert.deepEqual(defaultSpecs.map(tool => tool.name), [LAZY_SEARCH_TOOL, LAZY_CALL_TOOL])

  const specs = selectBridgeTools(sampleTools, { bridgeTools: 'plugins' })
  const names = specs.map(tool => tool.name)
  assert.ok(DSH_CORE_TOOLS.includes('bash'))
  assert.deepEqual(names, ['subagent', 'notion_search', 'cu_screenshot', 'blender_render'])
  for (const spec of specs) {
    assert.equal(typeof spec.name, 'string')
    assert.equal(typeof spec.description, 'string')
    assert.equal(spec.inputSchema?.type, 'object')
  }
})

test('selectBridgeTools supports all, none, bridgeToolNames, and denyBridgeTools patterns', () => {
  assert.equal(selectBridgeTools(sampleTools, { bridgeTools: 'none' }).length, 0)
  assert.equal(selectBridgeTools(sampleTools, { bridgeTools: 'all' }).length, sampleTools.length)

  const forced = selectBridgeTools(sampleTools, {
    bridgeTools: 'plugins',
    bridgeToolNames: ['skill'],
    denyBridgeTools: ['cu_*', 'blender_render'],
  })
  assert.deepEqual(forced.map(tool => tool.name), ['skill', 'subagent', 'notion_search'])
})

test('selectBridgeTools ignores malformed entries and ensures non-empty schema object', () => {
  const specs = selectBridgeTools([
    null,
    {},
    { name: '' },
    { name: 'custom_tool', parameters: 'not-an-object' },
  ], { bridgeTools: 'all' })
  assert.deepEqual(specs, [{
    name: 'custom_tool',
    description: '',
    inputSchema: { type: 'object', properties: {} },
  }])
})

test('normalizeToolArguments accepts objects, JSON strings, nullish, and rejects broken JSON', () => {
  assert.deepEqual(normalizeToolArguments({ a: 1 }), { ok: true, json: '{"a":1}', value: { a: 1 } })
  assert.deepEqual(normalizeToolArguments('{"a":2}'), { ok: true, json: '{"a":2}', value: { a: 2 } })
  assert.deepEqual(normalizeToolArguments(undefined), { ok: true, json: '{}', value: {} })
  assert.deepEqual(normalizeToolArguments(''), { ok: true, json: '{}', value: {} })
  const bad = normalizeToolArguments('{broken')
  assert.equal(bad.ok, false)
})

test('toDynamicToolContent converts text, inline images, attachment images, errors, and empty results', async () => {
  const textAndImages = await toDynamicToolContent({
    content: [
      { type: 'text', text: 'first' },
      { type: 'text', text: 'second' },
      { type: 'image', dataUrl: 'data:image/png;base64,AAAA' },
      { type: 'image', attachment: { id: 'att-1', mediaType: 'image/jpeg' } },
      { type: 'image', attachment: { id: 'att-missing' } },
      { type: 'custom', value: 42 },
    ],
  }, {
    readImage: async ref => ref.id === 'att-1'
      ? { data: Uint8Array.from([1, 2, 3]), ref: { mediaType: 'image/jpeg' } }
      : undefined,
  })
  assert.equal(textAndImages.success, true)
  assert.deepEqual(textAndImages.contentItems, [
    { type: 'inputText', text: 'first' },
    { type: 'inputText', text: 'second' },
    { type: 'inputImage', imageUrl: 'data:image/png;base64,AAAA' },
    { type: 'inputImage', imageUrl: 'data:image/jpeg;base64,AQID' },
    { type: 'inputText', text: '[image attachment omitted: att-missing]' },
    { type: 'inputText', text: '{"type":"custom","value":42}' },
  ])

  const failed = await toDynamicToolContent({
    isError: true,
    content: [{ type: 'text', text: 'boom' }],
  })
  assert.equal(failed.success, false)
  assert.deepEqual(failed.contentItems, [{ type: 'inputText', text: 'Error: boom' }])

  const empty = await toDynamicToolContent({ content: [] })
  assert.deepEqual(empty, { success: true, contentItems: [{ type: 'inputText', text: '(no output)' }] })
  assert.deepEqual(formatDynamicToolError('nope'), {
    success: false,
    contentItems: [{ type: 'inputText', text: 'Error: nope' }],
  })
})

function makeSession(id = 's1', cwd = '/work') {
  const events = []
  return {
    id,
    header: { cwd },
    events,
    snapshotEvents: () => events.slice(),
    appendEvent: (type, data) => events.push({ type, data }),
  }
}

function makeMockServer() {
  const requests = []
  const notificationListeners = new Set()
  const serverRequestListeners = new Set()
  const closeListeners = new Set()
  return {
    requests,
    async request(method, params) {
      requests.push({ method, params })
      if (method === 'thread/start') return { thread: { id: 'thr-1', path: '/rollout.jsonl' } }
      if (method === 'thread/resume') return { thread: { id: params.threadId, path: '/rollout.jsonl', turns: [] } }
      if (method === 'turn/start') {
        queueMicrotask(() => {
          for (const listener of notificationListeners) {
            listener({ method: 'item/started', params: { threadId: params.threadId, turnId: 'turn-1', item: { id: 'dyn-1', type: 'dynamicToolCall', tool: 'notion_search', arguments: { query: 'hi' }, status: 'inProgress' } } })
            listener({ method: 'item/completed', params: { threadId: params.threadId, turnId: 'turn-1', item: { id: 'dyn-1', type: 'dynamicToolCall', tool: 'notion_search', status: 'completed', success: true } } })
            listener({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'turn-1', status: 'completed' } } })
          }
        })
        return { turn: { id: 'turn-1' } }
      }
      return {}
    },
    onNotification(listener) {
      notificationListeners.add(listener)
      return () => notificationListeners.delete(listener)
    },
    onServerRequest(listener) {
      serverRequestListeners.add(listener)
      return () => serverRequestListeners.delete(listener)
    },
    onClose(listener) {
      closeListeners.add(listener)
      return () => closeListeners.delete(listener)
    },
  }
}

test('CodexAppAdapter passes dynamicTools on thread/start only and skips them on ephemeral threads', async () => {
  const server = makeMockServer()
  const session = makeSession()
  const appended = []
  const sessionLog = createSessionLog({
    appendRecord: (s, type, data) => { appended.push({ type, data }); s.appendEvent(type, data) },
    readRecord: event => event?.type?.startsWith('plugin:') ? event : undefined,
  })
  const adapter = new CodexAppAdapter({
    config: {
      bridgeTools: 'plugins',
      bridgeToolNames: [],
      denyBridgeTools: [],
      defaultContextWindow: 200_000,
      maxOutputTokens: 0,
      requestTimeoutMs: 10_000,
      recordLimitBytes: 8192,
      sandboxMode: 'inherit',
      approvalPolicy: 'inherit',
    },
    supervisor: { acquire: async () => server },
    sessionLog,
    resolveSession: () => session,
    resolveAgent: () => ({ id: 'agent-1', session }),
    describeSession: () => ({ events: session.events, sandboxMode: 'workspace-write', approvalPolicy: 'ask' }),
    executeTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  })

  const chunks = []
  for await (const chunk of adapter.stream({
    model: 'gpt-5',
    sessionId: session.id,
    tools: sampleTools,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'search' }], source: { kind: 'user' } }],
  })) chunks.push(chunk)

  const startCall = server.requests.find(r => r.method === 'thread/start')
  assert.ok(startCall)
  assert.deepEqual(startCall.params.dynamicTools.map(t => t.name), ['subagent', 'notion_search', 'cu_screenshot', 'blender_render'])
  const itemRecords = appended.filter(r => r.type === ITEM_RECORD_TYPE && r.data.kind === 'dynamicToolCall')
  assert.equal(itemRecords.length, 2)
  assert.equal(itemRecords[0].data.title, 'Tool notion_search')
  assert.equal(chunks.some(c => c.type === 'text-delta'), false, 'tool activity is a card, not reply text')

  server.requests.length = 0
  for await (const _ of adapter.stream({
    model: 'gpt-5',
    purpose: 'session-title',
    tools: sampleTools,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'title' }], source: { kind: 'user' } }],
  })) { /* drain */ }
  const ephemeralStart = server.requests.find(r => r.method === 'thread/start')
  assert.equal(ephemeralStart.params.ephemeral, true)
  assert.equal(ephemeralStart.params.dynamicTools, undefined)
})

test('CodexAppAdapter routes item/tool/call by threadId, checks allowlist, executes tool, and contains errors', async () => {
  const executed = []
  const session = makeSession()
  const agent = { id: 'agent-1', session }
  const adapter = new CodexAppAdapter({
    config: {
      bridgeTools: 'plugins',
      bridgeToolNames: [],
      denyBridgeTools: [],
      defaultContextWindow: 200_000,
      maxOutputTokens: 0,
      requestTimeoutMs: 10_000,
      recordLimitBytes: 8192,
      sandboxMode: 'inherit',
      approvalPolicy: 'inherit',
    },
    supervisor: { acquire: async () => makeMockServer() },
    sessionLog: { append() {}, readThread: () => undefined, writeThread() {} },
    resolveSession: () => session,
    resolveAgent: () => agent,
    describeSession: () => ({ events: [], sandboxMode: 'workspace-write', approvalPolicy: 'ask' }),
    executeTool: async (call) => {
      executed.push(call)
      if (call.name === 'boom_tool') throw new Error('harness exploded')
      if (call.name === 'err_tool') return { isError: true, content: [{ type: 'text', text: 'denied' }] }
      return { content: [{ type: 'text', text: `ran ${call.name}` }] }
    },
  })

  const context = {
    session,
    agent,
    approvalPolicy: 'ask',
    threadId: 'thr-1',
    allowedTools: new Set(['notion_search', 'boom_tool', 'err_tool']),
    signal: undefined,
  }

  const wrongThread = await adapter.handleServerRequest(
    { id: 1, method: 'item/tool/call', params: { threadId: 'thr-other', tool: 'notion_search', arguments: {}, callId: 'c1' } },
    context,
  )
  assert.equal(wrongThread, undefined)

  const unbridged = await adapter.handleServerRequest(
    { id: 2, method: 'item/tool/call', params: { threadId: 'thr-1', tool: 'bash', arguments: { cmd: 'ls' }, callId: 'c2' } },
    context,
  )
  assert.equal(unbridged.success, false)
  assert.match(unbridged.contentItems[0].text, /not bridged/i)

  const ok = await adapter.handleServerRequest(
    { id: 3, method: 'item/tool/call', params: { threadId: 'thr-1', tool: 'notion_search', arguments: { query: 'dsh' }, callId: 'c3' } },
    context,
  )
  assert.deepEqual(ok, { success: true, contentItems: [{ type: 'inputText', text: 'ran notion_search' }] })
  assert.equal(executed[0].callId, 'c3')
  assert.equal(executed[0].argumentsJson, '{"query":"dsh"}')
  assert.equal(executed[0].agent, agent)

  const isErr = await adapter.handleServerRequest(
    { id: 4, method: 'item/tool/call', params: { threadId: 'thr-1', tool: 'err_tool', arguments: {}, callId: 'c4' } },
    context,
  )
  assert.deepEqual(isErr, { success: false, contentItems: [{ type: 'inputText', text: 'Error: denied' }] })

  const thrown = await adapter.handleServerRequest(
    { id: 5, method: 'item/tool/call', params: { threadId: 'thr-1', tool: 'boom_tool', arguments: {}, callId: 'c5' } },
    context,
  )
  assert.deepEqual(thrown, { success: false, contentItems: [{ type: 'inputText', text: 'Error: harness exploded' }] })
})

test('CodexAppServer sends experimentalApi capability when enabled', () => {
  const enabled = new CodexAppServer({ command: 'codex', experimentalApi: true, startupTimeoutMs: 5000 })
  assert.equal(enabled.experimentalApi, true)
  assert.deepEqual(enabled.initializeCapabilities(), { experimentalApi: true })

  const disabled = new CodexAppServer({ command: 'codex', experimentalApi: false, startupTimeoutMs: 5000 })
  assert.equal(disabled.experimentalApi, false)
  assert.deepEqual(disabled.initializeCapabilities(), {})
})

test('DSH_CORE_TOOLS omits apply_patch so Codex keeps its native patch tool', () => {
  assert.ok(DSH_CORE_TOOLS.includes('apply_patch'))
  const specs = selectBridgeTools([
    { name: 'apply_patch', description: 'Patch files', parameters: { type: 'object' } },
    { name: 'notion_search', description: 'Search', parameters: { type: 'object' } },
  ], { bridgeTools: 'plugins' })
  assert.deepEqual(specs.map(t => t.name), ['notion_search'])
})

test('lazy mode sends only compact meta-tools plus eager bridgeToolNames', () => {
  const lazySpecs = selectBridgeTools(sampleTools, { bridgeTools: 'lazy' })
  assert.deepEqual(lazySpecs.map(t => t.name), [LAZY_SEARCH_TOOL, LAZY_CALL_TOOL])
  assert.ok(JSON.stringify(lazySpecs).length < 1000)

  const withEager = selectBridgeTools(sampleTools, {
    bridgeTools: 'lazy',
    bridgeToolNames: ['subagent', 'notion_search'],
    denyBridgeTools: ['notion_*'],
  })
  assert.deepEqual(withEager.map(t => t.name), [LAZY_SEARCH_TOOL, LAZY_CALL_TOOL, 'subagent'])
})

test('buildLazyToolPool and handleLazyToolSearch filter compactly and return exact schema', () => {
  const pool = buildLazyToolPool([
    ...sampleTools,
    { name: 'apply_patch', description: 'Patch files', parameters: { type: 'object' } },
    { name: LAZY_SEARCH_TOOL, description: 'Collision guard', parameters: { type: 'object' } },
  ], { denyBridgeTools: ['cu_*'] })
  assert.equal(pool.has('bash'), false)
  assert.equal(pool.has('apply_patch'), false)
  assert.equal(pool.has('cu_screenshot'), false)
  assert.equal(pool.has(LAZY_SEARCH_TOOL), false)
  assert.equal(pool.has('notion_search'), true)

  const list = handleLazyToolSearch(pool, { query: 'notion' })
  assert.equal(list.success, true)
  assert.match(list.contentItems[0].text, /^notion_search — Search Notion$/)

  const exact = handleLazyToolSearch(pool, { name: 'notion_search' })
  assert.equal(exact.success, true)
  const parsed = JSON.parse(exact.contentItems[0].text)
  assert.equal(parsed.name, 'notion_search')
  assert.deepEqual(parsed.inputSchema, { type: 'object', properties: { query: { type: 'string' } } })

  const missing = handleLazyToolSearch(pool, { name: 'bash' })
  assert.equal(missing.success, false)
})

test('CodexAppAdapter executes lazy dsh_tool_search and dsh_tool_call with allowlist enforcement', async () => {
  const executed = []
  const session = makeSession()
  const agent = { id: 'agent-1', session }
  const server = makeMockServer()
  const adapter = new CodexAppAdapter({
    config: {
      bridgeTools: 'lazy',
      bridgeToolNames: ['subagent'],
      denyBridgeTools: ['cu_*'],
      defaultContextWindow: 200_000,
      maxOutputTokens: 0,
      requestTimeoutMs: 10_000,
      recordLimitBytes: 8192,
      sandboxMode: 'inherit',
      approvalPolicy: 'inherit',
    },
    supervisor: { acquire: async () => server },
    sessionLog: { append() {}, readThread: () => undefined, writeThread() {} },
    resolveSession: () => session,
    resolveAgent: () => agent,
    describeSession: () => ({ events: [], sandboxMode: 'workspace-write', approvalPolicy: 'ask' }),
    executeTool: async (call) => {
      executed.push(call)
      return { content: [{ type: 'text', text: `ran ${call.name}` }] }
    },
  })

  for await (const _ of adapter.stream({
    model: 'gpt-5',
    sessionId: session.id,
    tools: sampleTools,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }],
  })) { /* drain */ }

  const startCall = server.requests.find(r => r.method === 'thread/start')
  assert.deepEqual(startCall.params.dynamicTools.map(t => t.name), [LAZY_SEARCH_TOOL, LAZY_CALL_TOOL, 'subagent'])

  const lazyToolPool = buildLazyToolPool(sampleTools, { bridgeToolNames: ['subagent'], denyBridgeTools: ['cu_*'] })
  const context = {
    session,
    agent,
    approvalPolicy: 'ask',
    threadId: 'thr-1',
    allowedTools: new Set([LAZY_SEARCH_TOOL, LAZY_CALL_TOOL, 'subagent']),
    lazyToolPool,
    signal: undefined,
  }

  const found = await adapter.handleServerRequest(
    { id: 10, method: 'item/tool/call', params: { threadId: 'thr-1', tool: LAZY_SEARCH_TOOL, arguments: { prefix: 'notion_' }, callId: 'c10' } },
    context,
  )
  assert.equal(found.success, true)
  assert.match(found.contentItems[0].text, /notion_search/)

  const called = await adapter.handleServerRequest(
    { id: 11, method: 'item/tool/call', params: { threadId: 'thr-1', tool: LAZY_CALL_TOOL, arguments: { name: 'notion_search', arguments: { query: 'dsh' } }, callId: 'c11' } },
    context,
  )
  assert.deepEqual(called, { success: true, contentItems: [{ type: 'inputText', text: 'ran notion_search' }] })
  assert.equal(executed[0].name, 'notion_search')
  assert.equal(executed[0].argumentsJson, '{"query":"dsh"}')

  const denied = await adapter.handleServerRequest(
    { id: 12, method: 'item/tool/call', params: { threadId: 'thr-1', tool: LAZY_CALL_TOOL, arguments: { name: 'cu_screenshot', arguments: {} }, callId: 'c12' } },
    context,
  )
  assert.equal(denied.success, false)
  assert.match(denied.contentItems[0].text, /not bridged/i)

  const core = await adapter.handleServerRequest(
    { id: 13, method: 'item/tool/call', params: { threadId: 'thr-1', tool: LAZY_CALL_TOOL, arguments: { name: 'bash', arguments: { cmd: 'ls' } }, callId: 'c13' } },
    context,
  )
  assert.equal(core.success, false)
  assert.match(core.contentItems[0].text, /not bridged/i)

  const meta = await adapter.handleServerRequest(
    { id: 14, method: 'item/tool/call', params: { threadId: 'thr-1', tool: LAZY_CALL_TOOL, arguments: { name: LAZY_CALL_TOOL, arguments: {} }, callId: 'c14' } },
    context,
  )
  assert.equal(meta.success, false)
  assert.match(meta.contentItems[0].text, /not bridged/i)
})
