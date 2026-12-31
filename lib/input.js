/**
 * Project an assembled DSH request onto one Codex `turn/start` input.
 *
 * Codex keeps its own thread history, so a resumed thread only needs what
 * happened in DSH since Codex last answered: every unanswered user message,
 * plus any turns another provider served in between. A fresh thread (first
 * turn, after `/codex-fresh`) gets the whole conversation.
 *
 * @module dsh-codex-app-provider/input
 */

import { isHeldCheckpoint } from './native-compact.js'
import { resolveImageDataUrl } from './tools.js'

/** Host-injected context that is not a request to act on. */
const CONTEXT_KINDS = new Set(['runtime-context', 'time-context', 'skill-catalog', 'skill-invocation', 'agent-instructions', 'system-prompt'])
const INJECTION_BANNERS = ['<system-reminder>', 'A skill is a reusable set of task-specific instructions']
const TOOL_TEXT_LIMIT = 4_000
/** Codex rejects oversized inputs; keep the newest part of a long history. */
const HISTORY_LIMIT = 600_000

const textOf = message => (message.content ?? []).flatMap(block => (block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('\n')

function isInjected(message, keepUnsourced) {
  const kind = message.source?.kind
  if (kind !== undefined) return CONTEXT_KINDS.has(kind)
  return !keepUnsourced && INJECTION_BANNERS.some(banner => textOf(message).includes(banner))
}

const clip = value => (value.length > TOOL_TEXT_LIMIT ? `${value.slice(0, TOOL_TEXT_LIMIT)}… [truncated]` : value)

function renderHistory(messages) {
  const rendered = messages.flatMap((message) => {
    const parts = (message.content ?? []).flatMap((block) => {
      if (block?.type === 'text') return [message.role === 'tool' ? clip(block.text) : block.text]
      if (block?.type === 'tool-call') return [`[called ${block.name} ${clip(String(block.arguments ?? ''))}]`]
      if (block?.type === 'image' || block?.type === 'file') return [`[${block.type} attachment]`]
      return []
    })
    return parts.length === 0 ? [] : [`[${message.role === 'tool' ? 'tool result' : message.role}]\n${parts.join('\n')}`]
  }).join('\n\n')
  const kept = rendered.length > HISTORY_LIMIT ? `[earlier messages omitted]\n${rendered.slice(-HISTORY_LIMIT)}` : rendered
  return `<conversation_history>\nEarlier messages of this conversation, for context. Do not answer them again.\n\n${kept}\n</conversation_history>`
}

/** Convert user content blocks to Codex `UserInput` items. */
export async function toUserInput(messages, { readImage, describeFile, signal, logger } = {}, prefix = '') {
  const texts = []
  const images = []
  for (const message of messages) {
    const parts = []
    for (const block of message.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      else if (block?.type === 'image') {
        const url = await resolveImageDataUrl(block, { readImage, signal, logger })
        if (url === undefined) parts.push('[image attachment could not be read]')
        else images.push({ type: 'image', url })
      } else if (block?.type === 'file') {
        parts.push(describeFile?.(block.attachment) ?? `[file attachment ${JSON.stringify(block.attachment?.name ?? 'attachment')} could not be read]`)
      }
    }
    const text = parts.join('\n').trim()
    if (text.length > 0) texts.push(text)
  }
  const text = [prefix, ...texts].filter(Boolean).join('\n\n')
  return [...text.length > 0 ? [{ type: 'text', text, text_elements: [] }] : [], ...images]
}

/** The messages that belong to the conversation, without host-injected context. */
export function conversationOf(messages, keepUnsourced) {
  return messages.filter(message => message?.role === 'assistant' || message?.role === 'tool'
    || (message?.role === 'user' && !isInjected(message, keepUnsourced)))
}

/** Index of the first message Codex has not seen. A tool result belongs to the assistant message before it. */
function firstUnseen(conversation) {
  const lastCodex = conversation.findLastIndex(message => message.role === 'assistant' && message.source?.provider === 'codex-app')
  let start = lastCodex + 1
  while (lastCodex >= 0 && conversation[start]?.role === 'tool') start += 1
  return start
}

/** Whether the bound thread already holds the whole conversation. */
export function heldByThread(conversation, threadId) {
  return conversation.slice(firstUnseen(conversation)).every(message => isHeldCheckpoint(message, threadId))
}

/**
 * @param {readonly any[]} messages DSH request messages, oldest first.
 * @param {{ fresh: boolean, threadId?: string, keepUnsourced?: boolean, readImage?: Function, describeFile?: Function, signal?: AbortSignal, logger?: any }} options
 * @returns {Promise<any[]>} `turn/start` input items, never empty.
 */
export async function buildTurnInput(messages, options) {
  const conversation = conversationOf(messages, options.keepUnsourced)
  const unseen = options.fresh
    ? conversation
    : conversation.slice(firstUnseen(conversation)).filter(message => !isHeldCheckpoint(message, options.threadId))
  const split = unseen.findLastIndex(message => message.role !== 'user') + 1
  const history = unseen.slice(0, split)
  const items = await toUserInput(unseen.slice(split), options, history.length > 0 ? renderHistory(history) : '')
  if (split === unseen.length) items.push({ type: 'text', text: 'Continue.', text_elements: [] })
  return items
}

/** DSH's AGENTS.md text, passed to Codex as developer instructions. */
export function agentInstructions(messages) {
  const text = messages.filter(message => message?.source?.kind === 'agent-instructions').map(textOf).filter(Boolean).join('\n\n')
  return text.length > 0 ? text : undefined
}
