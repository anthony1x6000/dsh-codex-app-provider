import assert from 'node:assert/strict'
import test from 'node:test'

import { CodexAppAdapter } from '../lib/adapter.js'
import { createSessionLog } from '../lib/binding.js'
import { assistant, baseConfig, drain, makeServer, makeSession, user } from './helpers.mjs'

function setup({ server, session = makeSession(), agent = { session }, ...options }) {
  const sessionLog = createSessionLog({
    appendRecord: (target, type, data) => target.append(type, data),
    readRecord: event => (event?.type?.startsWith('plugin:') ? event : undefined),
  })
  const adapter = new CodexAppAdapter({
    config: baseConfig,
    supervisor: { acquire: async () => server },
    sessionLog,
    resolveSession: () => session,
    resolveAgent: () => agent,
    describeSession: () => ({ events: session.events, sandboxMode: 'workspace-write', approvalPolicy: 'ask' }),
    ...options,
  })
  const run = (messages = [user('go')], extra = {}) => drain(adapter.stream({ model: 'gpt-a', sessionId: session.id, messages, ...extra }))
  return { adapter, session, run }
}
const item = (server, method, value) => server.emit(`item/${method}`, { item: value })
const cards = session => session.events.filter(event => event.type === 'tool/call').map(event => ({ name: event.data.name, args: JSON.parse(event.data.arguments) }))
const results = session => session.events.filter(event => event.type === 'tool/result')

test('Codex tools become DSH cards and never raw text', async () => {
  const command = { id: 'c1', type: 'commandExecution', command: "/bin/bash -lc 'npm test'", commandActions: [{ type: 'unknown', command: 'npm test' }] }
  const server = makeServer({ turns: [(s) => {
    item(s, 'started', command)
    item(s, 'completed', { ...command, status: 'failed', exitCode: 2, aggregatedOutput: 'boom' })
    const change = { id: 'f1', type: 'fileChange', changes: [{ path: '/w/a.js', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-a\n+b\n' }, { path: '/w/new.js', kind: { type: 'add' }, diff: 'x\n' }] }
    item(s, 'started', change)
    item(s, 'completed', { ...change, status: 'completed' })
    item(s, 'started', { id: 'm1', type: 'mcpToolCall', server: 'docs', tool: 'find', arguments: { q: 1 } })
    item(s, 'completed', { id: 'm1', type: 'mcpToolCall', server: 'docs', tool: 'find', arguments: { q: 1 }, status: 'completed', result: { content: [{ type: 'text', text: 'hit' }] } })
    item(s, 'started', { id: 'w1', type: 'webSearch', query: '', action: null })
    item(s, 'completed', { id: 'w1', type: 'webSearch', query: 'dsh', action: { type: 'search', query: 'dsh', queries: null } })
    item(s, 'started', { id: 'd1', type: 'dynamicToolCall', tool: 'dsh_tool_call', arguments: { name: 'notion_search', arguments: { query: 'x' } } })
    item(s, 'completed', { id: 'd1', type: 'dynamicToolCall', tool: 'dsh_tool_call', status: 'completed', success: true, contentItems: [{ type: 'inputText', text: 'page' }] })
  }] })
  const { session, run } = setup({ server })
  const chunks = await run()
  assert.equal(chunks.some(chunk => chunk.type === 'text-delta'), false)
  const seen = cards(session)
  assert.deepEqual(seen.map(card => card.name), ['bash', 'apply_patch', 'mcp__docs__find', 'web_search', 'notion_search'])
  assert.equal(seen[0].args.command, 'npm test')
  assert.match(seen[1].args.input, /\*\*\* Update File: \/w\/a\.js\n@@ -1 \+1 @@\n-a\n\+b\n\*\*\* Add File: \/w\/new\.js\n\+x\n/)
  assert.deepEqual(seen[3].args, { queries: ['dsh'] })
  assert.deepEqual(seen[4].args, { query: 'x' })
  const [first] = results(session)
  assert.equal(first.data.message.isError, true)
  assert.match(first.data.message.content[0].text, /boom\n\[exit code: 2\]/)
  assert.equal(results(session).length, seen.length)
})

test('a card left open by the turn is closed as an error', async () => {
  const server = makeServer({ turns: [s => item(s, 'started', { id: 'c1', type: 'commandExecution', command: 'x' })] })
  const { session, run } = setup({ server })
  await run()
  assert.equal(results(session)[0].data.message.isError, true)
})

test('a plan update shows as a todo card', async () => {
  const server = makeServer({ turns: [s => s.emit('turn/plan/updated', { plan: [{ step: 'a', status: 'inProgress' }] })] })
  const { session, run } = setup({ server })
  await run()
  assert.deepEqual(cards(session), [{ name: 'todo_write', args: { todos: [{ content: 'a', status: 'in_progress' }] } }])
})

test('a steering message joins the running turn once and leaves the inbox', async () => {
  const session = makeSession()
  const message = { id: 'q1', ...user('also this') }
  const nextStep = []
  const agent = { session, inbox: { nextStep, remove: (id) => { const at = nextStep.findIndex(entry => entry.id === id); return at >= 0 && nextStep.splice(at, 1).length > 0 } } }
  const handlers = new Map()
  const server = makeServer({ turns: [async () => {
    nextStep.push(message)
    await handlers.get('agent/inbox/inserted')({ agent, message })
  }] })
  const { run } = setup({ server, session, agent, onHostEvent: (event, handler) => { handlers.set(event, handler); return () => handlers.delete(event) } })
  await run()
  const steer = server.requests.filter(request => request.method === 'turn/steer')
  assert.equal(steer.length, 1)
  assert.equal(steer[0].params.expectedTurnId, 'turn-1')
  assert.equal(steer[0].params.input[0].text, 'also this')
  assert.equal(nextStep.length, 0)
  assert.equal(session.events.filter(event => event.type === 'user/message').length, 1)
  assert.equal(handlers.size, 0)
})

test('a steer Codex refuses stays in the inbox for the next step', async () => {
  const session = makeSession()
  const message = { id: 'q1', ...user('later') }
  const nextStep = [message]
  const agent = { session, inbox: { nextStep, remove: () => assert.fail('must stay queued') } }
  const handlers = new Map()
  const server = makeServer({
    responses: { 'turn/steer': () => { throw new Error('not steerable') } },
    turns: [() => handlers.get('agent/inbox/inserted')({ agent, message })],
  })
  const { run } = setup({ server, session, agent, onHostEvent: (event, handler) => { handlers.set(event, handler); return () => {} } })
  await run()
  assert.deepEqual(nextStep, [message])
})

test('Codex questions are answered through DSH', async () => {
  const asked = []
  const server = makeServer()
  const { adapter, session } = setup({ server, askQuestions: async (request) => { asked.push(request); return { answers: [{ id: 'q', selected: ['Yes'], custom: 'please' }] } } })
  const answer = await adapter.handleServerRequest(
    { method: 'item/tool/requestUserInput', params: { threadId: 'thr-1', questions: [{ id: 'q', header: 'H', question: 'Ok?', options: [{ label: 'Yes', description: '' }] }] } },
    { session, agent: { session }, threadId: 'thr-1' },
  )
  assert.deepEqual(answer, { answers: { q: { answers: ['Yes', 'please'] } } })
  assert.equal(asked[0].questions[0].question, 'Ok?')
})

test('a permissions request answers with the scope the protocol requires', async () => {
  const { adapter } = setup({ server: makeServer() })
  const answer = await adapter.handleServerRequest({ method: 'item/permissions/requestApproval', params: {} }, {})
  assert.equal(answer.scope, 'turn')
})

test('failures carry DSH codes and readable messages', async () => {
  for (const [info, code] of [['usageLimitExceeded', 'QUOTA'], ['unauthorized', 'AUTH'], ['contextWindowExceeded', 'CONTEXT_WINDOW_EXCEEDED'], [{ httpConnectionFailed: { httpStatusCode: 502 } }, 'TRANSPORT'], ['other', 'CODEX_TURN_FAILED']]) {
    const server = makeServer()
    server.terminal = { status: 'failed', error: { message: 'It broke', codexErrorInfo: info } }
    const finish = (await setup({ server }).run()).at(-1)
    assert.equal(finish.reason.failure.code, code)
    assert.match(finish.reason.failure.message, /^It broke/)
  }
})

test('compaction and /codex-fresh start a new thread seeded with the DSH history', async () => {
  const server = makeServer()
  const { adapter, session, run } = setup({ server })
  const started = () => server.requests.filter(request => request.method === 'thread/start').length
  await run()
  await run()
  assert.equal(started(), 1)
  session.append('compaction/summary', {})
  await run([user('SUMMARY', 'compact-checkpoint'), assistant('kept'), user('next')])
  assert.equal(started(), 2)
  assert.match(server.requests.findLast(request => request.method === 'turn/start').params.input[0].text, /SUMMARY[\s\S]*kept/)
  adapter.startFresh(session.id)
  await run()
  assert.equal(started(), 3)
  await run()
  assert.equal(started(), 3)
})

test('auxiliary calls see the whole conversation and the caller system prompt', async () => {
  const server = makeServer()
  const { run } = setup({ server })
  await run([user('question'), assistant('answer'), { role: 'user', content: [{ type: 'text', text: 'Summarize the above' }] }], { purpose: 'compaction', system: 'Be brief' })
  const start = server.requests.find(request => request.method === 'thread/start').params
  assert.equal(start.ephemeral, true)
  assert.equal(start.developerInstructions, 'Be brief')
  const text = server.requests.find(request => request.method === 'turn/start').params.input.map(entry => entry.text).join('\n')
  assert.match(text, /question[\s\S]*answer[\s\S]*Summarize the above/)
})

test('agent instructions reach the Codex thread', async () => {
  const server = makeServer()
  await setup({ server }).run([user('Start every reply with a name', 'agent-instructions'), user('hi')])
  assert.equal(server.requests.find(request => request.method === 'thread/start').params.developerInstructions, 'Start every reply with a name')
})

test('workspace-write enables networkAccess by default and honors networkAccess: false', async () => {
  const defaultServer = makeServer()
  await setup({ server: defaultServer }).run()
  assert.equal(defaultServer.requests.find(request => request.method === 'turn/start').params.sandboxPolicy.networkAccess, true)

  const offlineServer = makeServer()
  await setup({ server: offlineServer, config: { ...baseConfig, networkAccess: false } }).run()
  assert.equal(offlineServer.requests.find(request => request.method === 'turn/start').params.sandboxPolicy.networkAccess, false)

  const readOnlyServer = makeServer()
  const session = makeSession()
  await setup({
    server: readOnlyServer,
    session,
    describeSession: () => ({ events: session.events, sandboxMode: 'read-only', approvalPolicy: 'ask' }),
  }).run()
  assert.equal(readOnlyServer.requests.find(request => request.method === 'turn/start').params.sandboxPolicy.networkAccess, false)
})

test('mid-turn token usage updates synthetic assistant messages and request/context without duplicating', async () => {
  const command = { id: 'c1', type: 'commandExecution', command: 'echo hi' }
  const server = makeServer({ turns: [(s) => {
    s.emit('thread/tokenUsage/updated', {
      tokenUsage: {
        modelContextWindow: 258400,
        last: { inputTokens: 1200, cachedInputTokens: 200, cacheWriteInputTokens: 0, outputTokens: 50, totalTokens: 1250 },
      },
    })
    s.emit('thread/tokenUsage/updated', {
      tokenUsage: {
        modelContextWindow: 258400,
        last: { inputTokens: 1500, cachedInputTokens: 500, cacheWriteInputTokens: 0, outputTokens: 60, totalTokens: 1560 },
      },
    })
    item(s, 'started', command)
    item(s, 'completed', { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'hi' })
  }] })
  const { session, run } = setup({ server })
  session.append('request/context', { provider: 'codex-app', model: 'gpt-a', contextWindow: 200000 })
  await run()
  const contexts = session.events.filter(event => event.type === 'request/context')
  assert.deepEqual(contexts.map(event => event.data.contextWindow), [200000, 258400])
  const synthetic = session.events.find(event => event.type === 'assistant/message')
  assert.deepEqual(synthetic.data.usage, { inputTokens: 1000, outputTokens: 60, totalTokens: 1560, cacheReadTokens: 500 })
})

test('contextCompaction items are recorded without triggering a DSH thread reset', async () => {
  const server = makeServer({ turns: [(s) => {
    item(s, 'started', { id: 'cc1', type: 'contextCompaction' })
    item(s, 'completed', { id: 'cc1', type: 'contextCompaction' })
  }] })
  const { session, run } = setup({ server })
  await run()
  await run()
  assert.equal(server.requests.filter(request => request.method === 'thread/start').length, 1)
  const compactionItems = session.events.filter(event => event.type === 'plugin:codex-app/item' && event.data.kind === 'contextCompaction')
  assert.equal(compactionItems.length, 2)
  assert.equal(compactionItems[0].data.title, 'Context compaction')
})
