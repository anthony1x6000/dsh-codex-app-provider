/**
 * Codex tool items → DSH tool cards.
 *
 * DSH draws a card from a `tool/call` + `tool/result` event pair keyed by tool
 * name, so each Codex tool is recorded under its DSH twin's name and argument
 * shape. Codex has already run the tool: these events only record it.
 *
 * @module dsh-codex-app-provider/cards
 */

import { LAZY_CALL_TOOL } from './tools.js'

const PLAN_STATUS = { pending: 'pending', inProgress: 'in_progress', completed: 'completed' }

function patchText(changes) {
  const files = (Array.isArray(changes) ? changes : []).map(({ path, kind, diff }) => {
    const body = String(diff ?? '').replace(/\n$/, '')
    if (kind?.type === 'delete') return `*** Delete File: ${path}`
    // An added file's `diff` is its plain content.
    if (kind?.type === 'add') return [`*** Add File: ${path}`, ...body.split('\n').map(line => `+${line}`)].join('\n')
    return [`*** Update File: ${path}`, ...kind?.move_path ? [`*** Move to: ${kind.move_path}`] : [], body].join('\n')
  })
  return ['*** Begin Patch', ...files, '*** End Patch'].join('\n')
}

/** The DSH tool name and arguments for one Codex item; undefined when it is not a tool. */
function cardFor(item) {
  switch (item?.type) {
    case 'commandExecution': {
      // `command` is wrapped in `bash -lc '…'`; a single action holds the original.
      const [action, ...rest] = item.commandActions ?? []
      const command = String((rest.length === 0 && action?.command) || item.command || '')
      return { name: 'bash', args: { command, description: command.split('\n')[0].slice(0, 120) } }
    }
    case 'fileChange': return { name: 'apply_patch', args: { input: patchText(item.changes) } }
    case 'mcpToolCall': return { name: `mcp__${item.server}__${item.tool}`, args: item.arguments ?? {} }
    case 'dynamicToolCall': {
      const lazy = item.tool === LAZY_CALL_TOOL && typeof item.arguments?.name === 'string'
      return lazy ? { name: item.arguments.name, args: item.arguments.arguments ?? {} } : { name: String(item.tool), args: item.arguments ?? {} }
    }
    case 'webSearch': {
      if (item.action?.url) return { name: 'web_fetch', args: { url: item.action.url } }
      const queries = item.action?.queries?.length > 0 ? item.action.queries : [item.action?.query || item.query || '']
      return { name: 'web_search', args: { queries } }
    }
    case 'collabAgentToolCall': return { name: `codex_${item.tool}`, args: { ...item.prompt ? { prompt: item.prompt } : {}, ...item.model ? { model: item.model } : {} } }
    // Newer models announce a subagent this way instead of as a tool call.
    case 'subAgentActivity': return item.kind === 'started' ? { name: 'codex_spawnAgent', args: { agent: item.agentPath, ...item.model ? { model: item.model } : {} } } : undefined
    case 'imageView': return { name: 'view_image', args: { path: item.path } }
    default: return undefined
  }
}

function resultFor(item) {
  const failed = item.status === 'failed' || item.status === 'declined' || item.success === false
  const text = (value) => (typeof value === 'string' ? value : JSON.stringify(value))
  switch (item.type) {
    case 'commandExecution': {
      const exitCode = typeof item.exitCode === 'number' ? item.exitCode : failed ? 1 : 0
      return { isError: failed || exitCode !== 0, text: `${item.aggregatedOutput ?? ''}\n[exit code: ${exitCode}]` }
    }
    case 'mcpToolCall': return { isError: failed, text: item.error?.message ?? (item.result?.content ?? []).map(part => part?.text ?? text(part)).join('\n') }
    case 'dynamicToolCall': return { isError: failed, text: (item.contentItems ?? []).map(part => part?.text ?? `[${part?.type}]`).join('\n') }
    case 'collabAgentToolCall': return { isError: failed, text: Object.values(item.agentsStates ?? {}).map(state => state?.message ?? state?.status ?? '').filter(Boolean).join('\n') }
    case 'webSearch': return { isError: false, text: item.results?.length > 0 ? text(item.results) : 'Done.' }
    default: return { isError: failed, text: failed ? `${item.status ?? 'failed'}` : 'Done.' }
  }
}

/** The open turn/step; an append outside one would violate DSH's log invariant. */
export function openStepPosition(session) {
  let events
  try {
    events = session?.snapshotEvents?.() ?? []
  } catch {
    return undefined
  }
  const event = events.findLast(({ type }) => type === 'step/start' || type === 'step/end' || type === 'turn/end')
  return event?.type === 'step/start' ? { turn: event.data.turn, step: event.data.step } : undefined
}

/** Record the tool cards of one Codex turn. */
export function createTurnCards({ session, model, logger }) {
  const open = new Map()
  let sequence = 0
  let latestUsage

  const append = (item, card) => {
    const position = openStepPosition(session)
    if (position === undefined || typeof session.append !== 'function') return
    // Codex item ids are only unique within a thread.
    const callId = `codex-${globalThis.crypto.randomUUID()}`
    const rawArguments = JSON.stringify(card.args)
    try {
      // The log rejects a tool/call that no earlier assistant message announced.
      session.append('assistant/message', {
        ...position,
        message: {
          id: `${callId}-call`,
          role: 'assistant',
          source: { kind: 'model', provider: 'codex-app', model },
          content: [{ type: 'tool-call', id: callId, name: card.name, arguments: rawArguments }],
        },
        stream: [],
        ...latestUsage === undefined ? {} : { usage: latestUsage },
      }, { surfaceOp: 'append' })
      const event = session.append('tool/call', { ...position, callId, name: card.name, arguments: rawArguments })
      open.set(item.id, { ...position, callId, seq: event.seq })
    } catch (error) {
      logger?.warn?.(`[codex-app] ${card.name} card not recorded: ${String(error)}`)
    }
  }

  const settle = (id, { text, isError }) => {
    const card = open.get(id)
    if (card === undefined) return
    open.delete(id)
    const position = openStepPosition(session)
    if (position?.turn !== card.turn || position?.step !== card.step) return
    try {
      session.append('tool/result', {
        ...position,
        message: {
          id: `${card.callId}-result`,
          role: 'tool',
          source: { kind: 'tool', callId: card.callId },
          toolCallId: card.callId,
          content: [{ type: 'text', text }],
          isError,
        },
      }, { surfaceOp: 'append', sourceEventSeqs: [card.seq] })
    } catch (error) {
      logger?.warn?.(`[codex-app] tool result card not recorded: ${String(error)}`)
    }
  }

  return {
    setUsage(usage) {
      if (usage !== undefined) latestUsage = usage
    },
    started(item) {
      // A web search only names its query once it completes.
      if (item?.type === 'webSearch') return
      const card = cardFor(item)
      if (card !== undefined) append(item, card)
    },
    completed(item) {
      const card = cardFor(item)
      if (card === undefined) return
      if (!open.has(item.id)) append(item, card)
      settle(item.id, resultFor(item))
    },
    plan(plan) {
      const todos = (Array.isArray(plan) ? plan : []).map(({ step, status }) => ({ content: String(step), status: PLAN_STATUS[status] ?? 'pending' }))
      if (todos.length === 0) return
      const id = `plan-${sequence++}`
      append({ id }, { name: 'todo_write', args: { todos } })
      settle(id, { text: 'Plan updated.', isError: false })
    },
    /**
     * Close whatever the turn left running, so no card spins forever.
     * @param {Map<string, string>} [notes] item id → text for work that goes on.
     */
    closeAll(notes) {
      for (const id of [...open.keys()]) {
        settle(id, { text: notes?.get(id) ?? 'The Codex turn ended before this finished.', isError: notes?.has(id) !== true })
      }
    },
  }
}
