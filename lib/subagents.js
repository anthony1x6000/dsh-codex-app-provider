/**
 * Codex subagents → DSH child sessions.
 *
 * Codex runs a subagent as another thread on the same connection. Each turn of
 * such a thread becomes one stored DSH session under its parent: the task, the
 * conversation, and its tool cards. Mirroring never fails the turn it follows.
 *
 * @module dsh-codex-app-provider/subagents
 */

import { randomUUID } from 'node:crypto'
import { createTurnCards } from './cards.js'
import { mapTokenUsage } from './stats.js'

const PROVIDER = 'codex-app'
const AT = Object.freeze({ turn: 1, step: 1 })
const LABEL_CHARS = 80

const firstLine = text => text?.split('\n').find(line => line.trim() !== '')?.trim().slice(0, LABEL_CHARS)

/**
 * @param {object} options
 * @param {any} options.host DSH context (`get`, `effect`).
 * @param {string} options.threadId the DSH session's own Codex thread.
 * @param {() => any} options.session the DSH session.
 * @param {() => string} options.model its model, used when Codex names none.
 * @param {(threadId: string, model: string, tokenUsage: any) => void} options.onUsage
 * @param {() => void} options.onSettled called when a subagent's session is closed.
 * @param {any} [options.logger]
 */
export function createSubagentMirror({ host, threadId, session, model, onUsage, onSettled, logger }) {
  /** @type {Map<string, any>} thread id → what is known about the agent */
  const agents = new Map()
  /** @type {Map<string, any>} thread id → its running turn */
  const runs = new Map()
  const ownTurns = new Set()
  let closing = 0

  const write = (target, type, data, options) => {
    try {
      target.append(type, data, options)
    } catch (error) {
      logger?.warn?.(`[codex-app] subagent ${type} not recorded: ${String(error)}`)
    }
  }

  const say = (run, content) => write(run.child, 'assistant/message', {
    ...AT,
    message: { id: randomUUID(), role: 'assistant', source: { kind: 'model', provider: PROVIDER, model: run.model }, content },
    stream: [],
    ...run.usage === undefined ? {} : { usage: run.usage },
  }, { surfaceOp: 'append' })

  /** Codex reports a request's tokens just after its message: hold the message until then. */
  const flush = (run) => {
    const content = run.held
    run.held = undefined
    if (content !== undefined) say(run, content)
  }

  /** Feed the context meter of the subagent's own session. */
  const measure = (run, tokenUsage) => {
    if (run.child === undefined) return
    const { usage, contextWindow } = mapTokenUsage(tokenUsage)
    if (contextWindow !== undefined && contextWindow !== run.contextWindow) {
      run.contextWindow = contextWindow
      write(run.child, 'request/context', { provider: PROVIDER, model: run.model, contextWindow })
    }
    if (usage !== undefined) {
      run.usage = usage
      run.cards.setUsage(usage)
    }
    flush(run)
  }

  /** Create the stored child session; undefined when DSH has no session store. */
  const openChild = async (parent) => {
    const store = host.get('sessions')
    const sessionData = host.get('sessionData')
    if (typeof store?.prepare !== 'function' || typeof sessionData?.create !== 'function') return undefined
    const cwd = parent.header?.cwd
    const data = await sessionData.create(randomUUID(), { parentSession: parent.id, origin: 'subagent', ...cwd === undefined ? {} : { cwd } })
    try {
      const child = store.prepare(data, { mode: 'create' })
      await data.flush()
      const detach = host.effect(function* () {
        yield store.enter(child)
        yield () => data.close()
        store.announce(child)
      }, 'codex-app: subagent session')
      // Without a persistence backend the live session is the only copy: keep it.
      return { child, detach: typeof host.get('sessionPersistence')?.create === 'function' ? detach : undefined }
    } catch (error) {
      await data.close()
      throw error
    }
  }

  const open = async (run, agent, parentRun) => {
    await parentRun?.queue
    const parent = parentRun?.child ?? session()
    const opened = await openChild(parent)
    if (opened === undefined) return
    const { child } = opened
    const label = agent.label ?? firstLine(agent.prompt) ?? 'Codex subagent'
    write(child, 'subagent/descriptor', { version: 3, mode: 'one-shot', provider: PROVIDER, label })
    write(child, 'turn/start', { turn: AT.turn })
    write(child, 'step/start', { ...AT })
    write(child, 'user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: agent.prompt ?? label }], source: { kind: 'user' } }, { surfaceOp: 'append' })
    write(parent, 'subagent/catalog', { version: 1, childId: child.id, childCreatedAt: child.header?.createdAt ?? Date.now(), mode: 'one-shot', label })
    Object.assign(run, opened, { cards: createTurnCards({ session: child, model: run.model, logger }) })
  }

  const record = (run, phase, item) => {
    if (run.child === undefined) return
    flush(run)
    if (item?.type === 'agentMessage' || item?.type === 'reasoning') {
      if (phase !== 'completed') return
      const spoken = item.type === 'agentMessage'
      const text = spoken ? item.text : [...item.summary ?? [], ...item.content ?? []].join('\n')
      if (text) run.held = [{ type: spoken && item.phase !== 'commentary' ? 'text' : 'reasoning', text }]
    } else if (phase === 'started') run.cards.started(item)
    else run.cards.completed(item)
  }

  const close = (run, turn) => {
    if (run.child === undefined) return
    flush(run)
    run.cards.closeAll()
    if (turn?.error?.message) say(run, [{ type: 'text', text: turn.error.message }])
    write(run.child, 'step/end', { ...AT })
    write(run.child, 'turn/end', { turn: AT.turn, reason: { kind: turn?.status === 'completed' ? 'completed' : 'interrupted' } })
    run.detach?.()
  }

  /** Creating a session is async; the queue keeps a run's events in order. */
  const enqueue = (run, task) => {
    run.queue = run.queue.then(task).catch((error) => {
      logger?.warn?.(`[codex-app] subagent not mirrored: ${String(error)}`)
    })
  }

  const learn = (id, facts) => {
    if (typeof id !== 'string' || id === threadId) return
    agents.set(id, { ...agents.get(id), ...Object.fromEntries(Object.entries(facts).filter(([, value]) => value)) })
  }

  const begin = (id, turn) => {
    if (runs.has(id)) end(id, undefined)
    const agent = agents.get(id)
    const run = { turnId: turn.id, model: agent.model ?? model(), queue: Promise.resolve() }
    // Looked up now: the parent may be over by the time its queue gets here.
    const parentRun = runs.get(agent.parent)
    runs.set(id, run)
    enqueue(run, () => open(run, agent, parentRun))
  }

  const end = (id, turn) => {
    const run = runs.get(id)
    if (run === undefined) return
    runs.delete(id)
    closing += 1
    enqueue(run, () => close(run, turn))
    void run.queue.then(() => {
      closing -= 1
      onSettled()
    })
  }

  return {
    get idle() { return runs.size === 0 && closing === 0 },
    /** Whether a thread is one of this session's subagents. */
    owns: id => agents.has(id),
    note(method, params) {
      const id = params.threadId
      if (method === 'turn/started') {
        if (id === threadId) ownTurns.add(params.turn?.id)
        else if (agents.has(id) || ownTurns.has(params.turn?.rootTurnId)) {
          learn(id, {})
          begin(id, params.turn)
        }
        return
      }
      if (id !== threadId && !agents.has(id)) return
      const { item } = params
      if (item?.type === 'collabAgentToolCall') {
        for (const receiver of item.receiverThreadIds ?? []) learn(receiver, { prompt: item.prompt, model: item.model, parent: agents.get(receiver)?.parent ?? id })
      } else if (item?.type === 'subAgentActivity') {
        learn(item.agentThreadId, { label: item.agentPath?.split('/').at(-1), model: item.model, parent: agents.get(item.agentThreadId)?.parent ?? id })
      }
      const run = runs.get(id)
      if (run === undefined) return
      if (method === 'item/started') enqueue(run, () => record(run, 'started', item))
      else if (method === 'item/completed') enqueue(run, () => record(run, 'completed', item))
      else if (method === 'thread/tokenUsage/updated' && params.turnId === run.turnId) {
        onUsage(id, run.model, params.tokenUsage)
        enqueue(run, () => measure(run, params.tokenUsage))
      }
      else if (method === 'turn/completed') end(id, params.turn)
    },
    /** Turn ids the session itself started; subagent turns name them as their root. */
    ownTurn(id) { ownTurns.add(id) },
    closeAll() {
      for (const id of [...runs.keys()]) end(id, undefined)
    },
  }
}
