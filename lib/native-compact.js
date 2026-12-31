/**
 * DSH compaction on a Codex session = Codex's own compaction of the same thread.
 *
 * Codex keeps its condensed history encrypted, so it cannot be handed to DSH as
 * the summary. DSH's checkpoint is instead a short recap cut from the messages
 * being condensed. It is only read when another provider takes over or when the
 * Codex thread is lost; the thread itself never needs it.
 *
 * @module dsh-codex-app-provider/native-compact
 */

const RECAP_LIMIT = 12_000
const MESSAGE_LIMIT = 2_000

/** DSH's source kind for the message that replaces a condensed span. */
export const CHECKPOINT_KIND = 'compact-checkpoint'

const markerOf = threadId => `[condensed in Codex thread ${threadId}]`

const textOf = message => (message.content ?? []).flatMap(block => (block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('\n').trim()
const clip = text => (text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT)}… [truncated]` : text)

/** Whether a message is the checkpoint of a span this Codex thread already holds. */
export function isHeldCheckpoint(message, threadId) {
  return threadId !== undefined && message?.source?.kind === CHECKPOINT_KIND && textOf(message).includes(markerOf(threadId))
}

/**
 * Build DSH's checkpoint text without a model call: the newest user requests and
 * assistant replies, oldest dropped first.
 * @param {readonly any[]} conversation the messages being condensed, oldest first.
 * @param {{ threadId: string, rolloutPath?: string, complete: boolean }} options
 *   `complete` is false when the thread has not seen every message; the
 *   checkpoint is then sent to Codex on the next turn.
 */
export function recap(conversation, { threadId, rolloutPath, complete }) {
  const parts = []
  let size = 0
  for (const message of conversation.toReversed()) {
    const text = message.role === 'tool' ? '' : textOf(message).replaceAll(markerOf(threadId), '').trim()
    if (text.length === 0) continue
    const part = `[${message.role}]\n${clip(text)}`
    if (size + part.length > RECAP_LIMIT) break
    size += part.length
    parts.unshift(part)
  }
  return [
    ...complete ? [markerOf(threadId)] : [],
    'Codex condensed this conversation itself and continues in the same thread. The newest messages of the condensed part follow.',
    ...rolloutPath === undefined ? [] : [`Full transcript: ${rolloutPath}`],
    ...parts,
  ].join('\n\n')
}
