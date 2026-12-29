import assert from 'node:assert/strict'
import test from 'node:test'

import { CodexAppAdapter } from '../lib/adapter.js'
import { createSessionLog } from '../lib/binding.js'
import { registerProvider } from '../lib/host.js'
import { baseConfig, drain, makeServer, makeSession, user } from './helpers.mjs'

const settle = () => new Promise(resolve => setImmediate(resolve))

/** DSH host double: session services that create children, and a job registry. */
function makeHost({ withJobs = true, withSessions = true } = {}) {
  const children = []
  const jobs = []
  const services = {
    ...withSessions ? {
      sessionPersistence: { create() {} },
      sessionData: { create: async (id, meta) => ({ header: { id, createdAt: 5, ...meta }, flush: async () => {}, close: async () => {} }) },
      sessions: {
        prepare: (data) => {
          const child = makeSession(data.header.id)
          child.events.length = 0
          child.header = data.header
          children.push(child)
          return child
        },
        enter: session => () => { session.detached = true },
        announce() {},
      },
    } : {},
    ...withJobs ? {
      jobs: {
        start(spec) {
          const job = { id: `codex-task-${jobs.length + 1}`, spec, output: '', outcome: undefined }
          job.hooks = spec.run({ id: job.id, append: (text) => { job.output += text }, updateProgress() {} })
          void job.hooks.done.then((outcome) => { job.outcome = outcome })
          jobs.push(job)
          return job.id
        },
      },
    } : {},
  }
  return {
    children,
    jobs,
    get: name => services[name],
    effect(run) {
      const cleanups = []
      for (const cleanup of run()) cleanups.push(cleanup)
      return () => { for (const cleanup of cleanups.reverse()) cleanup() }
    },
  }
}

function setup(server, host = makeHost()) {
  const session = makeSession()
  const adapter = new CodexAppAdapter({
    config: baseConfig,
    supervisor: { acquire: async () => server },
    sessionLog: createSessionLog({
      appendRecord: (target, type, data) => target.append(type, data),
      readRecord: event => (event?.type?.startsWith('plugin:') ? event : undefined),
    }),
    resolveSession: () => session,
    resolveAgent: () => ({ session }),
    host,
  })
  return { adapter, session, host, run: () => drain(adapter.stream({ model: 'gpt-6-sol', sessionId: session.id, messages: [user('go')] })) }
}

const item = (server, method, value, params) => server.emit(`item/${method}`, { item: value, ...params })
const CHILD = { threadId: 'child-1', turnId: 'child-turn' }
const startChild = server => server.emit('turn/started', { ...CHILD, turn: { id: 'child-turn', rootTurnId: 'turn-1' } })
const endChild = (server, status = 'completed') => server.emit('turn/completed', { ...CHILD, turn: { id: 'child-turn', status } })
const usage = (inputTokens, outputTokens, total, cachedInputTokens = 0) => ({ last: { inputTokens, outputTokens, cachedInputTokens, cacheWriteInputTokens: 0, totalTokens: inputTokens + outputTokens }, total: { totalTokens: total } })
const texts = session => session.events.filter(event => event.type.endsWith('/message')).flatMap(event => event.data.message?.content ?? event.data.content).map(block => block.text).filter(Boolean)

const command = { id: 'c1', type: 'commandExecution', command: "/bin/bash -lc 'npm run dev'", processId: '77', commandActions: [{ type: 'unknown', command: 'npm run dev' }] }
const listed = { data: [{ itemId: 'c1', processId: '77', command: 'npm run dev' }], nextCursor: null }
const resultText = session => session.events.find(event => event.type === 'tool/result').data.message

test('a Codex subagent becomes a DSH child session with its conversation', async () => {
  const server = makeServer({ turns: [(s) => {
    item(s, 'completed', { id: 'a1', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['child-1'], prompt: 'Count the files', model: 'gpt-6-luna' })
    startChild(s)
    const run = { id: 'x', type: 'commandExecution', command: 'ls', processId: '1' }
    item(s, 'started', run, CHILD)
    item(s, 'completed', { ...run, status: 'completed', exitCode: 0, aggregatedOutput: 'a b' }, CHILD)
    item(s, 'completed', { id: 'm', type: 'agentMessage', text: 'Two files', phase: 'final_answer' }, CHILD)
    endChild(s)
  }] })
  const { session, host, run } = setup(server)
  const chunks = await run()
  await settle()
  const [child] = host.children
  assert.equal(child.header.parentSession, 's1')
  assert.equal(child.header.origin, 'subagent')
  assert.deepEqual(child.events.map(event => event.type), [
    'subagent/descriptor', 'turn/start', 'step/start', 'user/message',
    'assistant/message', 'tool/call', 'tool/result', 'assistant/message', 'step/end', 'turn/end',
  ])
  assert.equal(texts(child)[0], 'Count the files')
  assert.ok(texts(child).includes('Two files'))
  assert.equal(child.events.at(-1).data.reason.kind, 'completed')
  assert.equal(child.detached, true)
  const row = session.events.find(event => event.type === 'subagent/catalog')
  assert.equal(row.data.childId, child.id)
  assert.equal(row.data.label, 'Count the files')
  assert.equal(chunks.some(chunk => chunk.text?.includes('Two files')), false, 'child text stays out of the parent reply')
})

test('newer models announce a subagent by its path', async () => {
  const server = makeServer({ turns: [(s) => {
    item(s, 'started', { id: 'a1', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child-1', agentPath: '/root/run_echo', model: 'gpt-6-luna' })
    startChild(s)
    endChild(s, 'interrupted')
  }] })
  const { session, host, run } = setup(server)
  await run()
  await settle()
  assert.equal(host.children.length, 1)
  assert.equal(host.children[0].events[0].data.label, 'run_echo')
  assert.equal(host.children[0].events.at(-1).data.reason.kind, 'interrupted')
  assert.equal(session.events.find(event => event.type === 'tool/call').data.name, 'codex_spawnAgent')
})

test('a subagent of its own is mirrored under the subagent', async () => {
  const server = makeServer({ turns: [(s) => {
    item(s, 'completed', { id: 'a1', type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['child-1'], prompt: 'outer' })
    startChild(s)
    item(s, 'completed', { id: 'a2', type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['child-2'], prompt: 'inner' }, CHILD)
    s.emit('turn/started', { threadId: 'child-2', turn: { id: 't2', rootTurnId: 'turn-1' } })
    s.emit('turn/completed', { threadId: 'child-2', turn: { id: 't2', status: 'completed' } })
    endChild(s)
  }] })
  const { host, run } = setup(server)
  await run()
  await settle()
  assert.equal(host.children[1].header.parentSession, host.children[0].id)
})

test('another session\'s thread is never mirrored', async () => {
  const server = makeServer({ turns: [s => s.emit('turn/started', { threadId: 'other', turn: { id: 'o', rootTurnId: 'o' } })] })
  const { host, run } = setup(server)
  await run()
  await settle()
  assert.equal(host.children.length, 0)
})

test('a subagent that outlives the turn is followed to its end, then forgotten', async () => {
  const server = makeServer({ turns: [(s) => {
    item(s, 'completed', { id: 'a1', type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['child-1'], prompt: 'slow' })
    startChild(s)
  }] })
  const { adapter, host, run } = setup(server)
  await run()
  await settle()
  assert.equal(host.children[0].detached, undefined)
  assert.equal(adapter.mirrors.size, 1)
  endChild(server)
  await settle()
  assert.equal(host.children[0].detached, true)
  assert.equal(adapter.mirrors.size, 0)
})

test('subagent approvals are answered with the parent session\'s policy', async () => {
  let decision
  const server = makeServer({ turns: [async (s) => {
    startChild(s)
    decision = await s.ask('item/commandExecution/requestApproval', { threadId: 'child-1', itemId: 'x', command: 'ls' })
    assert.equal(await s.ask('item/commandExecution/requestApproval', { threadId: 'stranger', itemId: 'x' }), undefined)
    endChild(s)
  }] })
  const { adapter, run } = setup(server)
  adapter.describeSession = () => ({ events: [], sandboxMode: 'workspace-write', approvalPolicy: 'never' })
  await run()
  assert.deepEqual(decision, { decision: 'accept' })
})

test('without session services subagents still run, unmirrored', async () => {
  const server = makeServer({ turns: [(s) => { startChild(s); endChild(s) }] })
  assert.equal((await setup(server, makeHost({ withSessions: false })).run()).at(-1).reason.kind, 'stop')
})

test('a command still running after the turn becomes a DSH job', async () => {
  const server = makeServer({
    responses: { 'thread/backgroundTerminals/list': listed },
    turns: [(s) => { item(s, 'started', command); s.emit('item/commandExecution/outputDelta', { itemId: 'c1', delta: 'one\n' }) }],
  })
  const { adapter, session, host, run } = setup(server)
  await run()
  const [job] = host.jobs
  assert.equal(job.spec.owner, 's1')
  assert.equal(job.spec.label, 'npm run dev')
  const card = resultText(session)
  assert.equal(card.isError, false)
  assert.match(card.content[0].text, /codex-task-1/)
  server.emit('item/commandExecution/outputDelta', { itemId: 'c1', delta: 'two\n' })
  item(server, 'completed', { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'one\ntwo\n' })
  await settle()
  assert.equal(job.output, 'one\ntwo\n')
  assert.deepEqual(job.outcome, { status: 'completed', exitCode: 0, detail: 'exit code: 0' })
  assert.equal(adapter.mirrors.size, 0)
})

test('killing the DSH job stops the Codex command', async () => {
  const server = makeServer({
    responses: {
      'thread/backgroundTerminals/list': listed,
      'thread/backgroundTerminals/terminate': () => { item(server, 'completed', { ...command, status: 'failed', exitCode: -1 }); return { terminated: true } },
    },
    turns: [s => item(s, 'started', command)],
  })
  const { host, run } = setup(server)
  await run()
  host.jobs[0].hooks.cancel('user')
  await settle()
  assert.deepEqual(server.requests.find(request => request.method.endsWith('/terminate')).params, { threadId: 'thr-1', processId: '77' })
  assert.equal(host.jobs[0].outcome.status, 'killed')
})

test('a command Codex no longer lists does not become a job', async () => {
  const server = makeServer({ responses: { 'thread/backgroundTerminals/list': { data: [] } }, turns: [s => item(s, 'started', command)] })
  const { adapter, session, host, run } = setup(server)
  await run()
  assert.equal(host.jobs.length, 0)
  assert.equal(resultText(session).isError, true)
  assert.equal(adapter.mirrors.size, 0)
})

test('a job is settled when the app-server dies', async () => {
  const server = makeServer({ responses: { 'thread/backgroundTerminals/list': listed }, turns: [s => item(s, 'started', command)] })
  const { host, run } = setup(server)
  await run()
  server.die()
  await settle()
  assert.equal(host.jobs[0].outcome.status, 'killed')
})

test('each request of the turn and its subagents is counted once', async () => {
  const server = makeServer({ turns: [(s) => {
    s.emit('thread/tokenUsage/updated', { turnId: 'old', tokenUsage: usage(999, 9, 999) })
    s.emit('thread/tokenUsage/updated', { tokenUsage: usage(1000, 10, 1010, 400) })
    s.emit('thread/tokenUsage/updated', { tokenUsage: usage(1000, 10, 1010, 400) })
    s.emit('thread/tokenUsage/updated', { tokenUsage: usage(300_000, 20, 301_030) })
    item(s, 'started', { id: 'a1', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child-1', agentPath: '/root/a', model: 'gpt-6-luna' })
    startChild(s)
    s.emit('thread/tokenUsage/updated', { ...CHILD, tokenUsage: usage(50, 5, 55) })
    endChild(s)
  }] })
  const { session, run } = setup(server)
  await run()
  await settle()
  const [record, ...rest] = session.events.filter(event => event.type === 'plugin:codex-app/usage')
  assert.equal(rest.length, 0)
  const ordered = record.data.models.toSorted((a, b) => (b.model === a.model ? a.long - b.long : b.model.localeCompare(a.model)))
  assert.deepEqual(ordered, [
    { model: 'gpt-6-sol', long: false, requests: 1, inputTokens: 600, cacheReadTokens: 400, cacheWriteTokens: 0, outputTokens: 10 },
    { model: 'gpt-6-sol', long: true, requests: 1, inputTokens: 300_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20 },
    { model: 'gpt-6-luna', long: false, requests: 1, inputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
  ])
})

test('a subagent session records its context window and how full it is, live', async () => {
  const tokens = (inputTokens, modelContextWindow) => ({ modelContextWindow, last: { inputTokens, outputTokens: 5, cachedInputTokens: 0, cacheWriteInputTokens: 0, totalTokens: inputTokens + 5 } })
  const server = makeServer({ turns: [(s) => {
    item(s, 'started', { id: 'a1', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child-1', agentPath: '/root/a', model: 'gpt-6-luna' })
    startChild(s)
    s.emit('thread/tokenUsage/updated', { ...CHILD, tokenUsage: tokens(100, 258400) })
    item(s, 'started', { ...command, id: 'k1' }, CHILD)
    item(s, 'completed', { ...command, id: 'k1', status: 'completed', exitCode: 0, aggregatedOutput: 'hi' }, CHILD)
    item(s, 'completed', { id: 'm1', type: 'agentMessage', text: 'done' }, CHILD)
    s.emit('thread/tokenUsage/updated', { ...CHILD, tokenUsage: tokens(200, 258400) })
    endChild(s)
  }] })
  const { host, session, run } = setup(server)
  await run()
  await settle()
  const [child] = host.children
  assert.deepEqual(child.events.filter(event => event.type === 'request/context').map(event => event.data), [{ provider: 'codex-app', model: 'gpt-6-luna', contextWindow: 258400 }])
  const messages = child.events.filter(event => event.type === 'assistant/message')
  assert.deepEqual(messages.map(event => event.data.usage?.totalTokens), [105, 205])
  assert.equal(messages.at(-1).data.message.content[0].text, 'done')
  assert.equal(session.events.some(event => event.type === 'request/context'), false)
})

test('loading the provider starts Codex, and a missing Codex is harmless', async () => {
  let started = 0
  const ctx = { effect: run => run(), llm: { registerAdapter: () => () => {} } }
  registerProvider(ctx, { displayName: 'Codex', adapter: { discoverModels: async () => { started += 1; throw new Error('codex not found') } } })
  await settle()
  assert.equal(started, 1)
})
