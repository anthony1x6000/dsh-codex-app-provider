/**
 * Follows what one Codex thread does beyond its reply: subagents, commands left
 * running, and token usage. It listens past the end of a turn, and retires once
 * nothing it follows is running.
 *
 * @module dsh-codex-app-provider/mirror
 */

import { createJobMirror } from './jobs.js'
import { createUsageMeter } from './stats.js'
import { createSubagentMirror } from './subagents.js'

/**
 * @param {object} options
 * @param {any} options.server app-server connection.
 * @param {string} options.threadId the DSH session's Codex thread.
 * @param {any} options.host DSH context (`get`, `effect`).
 * @param {(session: any, record: any) => void} options.recordUsage persists one usage record.
 * @param {() => void} options.onRetire
 * @param {any} [options.logger]
 */
export function createThreadMirror({ server, threadId, host, recordUsage, onRetire, logger }) {
  const meter = createUsageMeter()
  let session
  let model
  let active = false
  let retired = false

  const flushUsage = (turns) => {
    const models = meter.take()
    if (models !== undefined) recordUsage(session, { turns, models })
  }
  const retireIfIdle = () => {
    if (retired || active || !jobs.idle || !subagents.idle) return
    retired = true
    offNotification()
    offClose()
    onRetire()
  }
  const onSettled = () => {
    // While the turn runs, its own record will include this usage.
    if (!active) flushUsage(0)
    retireIfIdle()
  }

  const jobs = createJobMirror({ server, threadId, registry: () => host.get('jobs'), owner: () => session?.id, onSettled, logger })
  const subagents = createSubagentMirror({ host, threadId, session: () => session, model: () => model, onUsage: meter.add, onSettled, logger })
  const offNotification = server.onNotification(({ method, params }) => {
    if (typeof params?.threadId !== 'string') return
    subagents.note(method, params)
    jobs.note(method, params)
  })
  const offClose = server.onClose(() => {
    jobs.closeAll()
    subagents.closeAll()
  })

  return {
    server,
    owns: subagents.owns,
    begin(context) {
      ({ session, model } = context)
      active = true
    },
    ownTurn: subagents.ownTurn,
    addUsage: tokenUsage => meter.add(threadId, model, tokenUsage),
    /** The turn is over. @returns {Promise<Map<string, string>>} closing texts for commands still running. */
    async end() {
      const notes = await jobs.adopt()
      active = false
      flushUsage(1)
      retireIfIdle()
      return notes
    },
  }
}
