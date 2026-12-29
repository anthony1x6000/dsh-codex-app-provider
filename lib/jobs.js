/**
 * Codex commands that outlive their turn → DSH background jobs.
 *
 * Codex lets a command keep running after it stops waiting for it. Such a
 * command is registered as a DSH job when the turn ends, so it shows in the
 * jobs panel, streams its output, can be killed, and wakes the session when it
 * finishes. Codex itself never tells the model that a command finished.
 *
 * @module dsh-codex-app-provider/jobs
 */

export const JOB_KIND = 'codex-task'
const REQUEST_TIMEOUT_MS = 5_000
const EARLY_OUTPUT_CHARS = 64 * 1024

/**
 * @param {object} options
 * @param {any} options.server app-server connection.
 * @param {string} options.threadId thread whose commands are followed.
 * @param {() => any} options.registry the DSH `jobs` service, when composed.
 * @param {() => string | undefined} options.owner owning DSH session id.
 * @param {() => void} options.onSettled called when a job ends.
 * @param {any} [options.logger]
 */
export function createJobMirror({ server, threadId, registry, owner, onSettled, logger }) {
  /** @type {Map<string, any>} Codex item id → running command */
  const running = new Map()

  const finish = (id, outcome) => {
    const entry = running.get(id)
    if (entry === undefined) return
    running.delete(id)
    entry.resolve?.(outcome)
    if (entry.resolve !== undefined) onSettled()
  }

  const stop = (id, entry) => {
    if (entry.stopping) return
    entry.stopping = true
    server.request('thread/backgroundTerminals/terminate', { threadId, processId: entry.processId }, { timeoutMs: REQUEST_TIMEOUT_MS }).then((reply) => {
      // When it was terminated, `item/completed` settles the job.
      if (reply?.terminated === false) finish(id, { status: 'killed', detail: 'the command had already ended' })
    }, (error) => {
      logger?.warn?.(`[codex-app] background command not stopped: ${String(error)}`)
      finish(id, { status: 'failed', detail: 'Codex could not stop the command' })
    })
  }

  const adoptOne = (id, entry, terminal, jobs) => {
    entry.processId = terminal.processId
    const done = new Promise((resolve) => { entry.resolve = resolve })
    try {
      return jobs.start({
        kind: JOB_KIND,
        label: String(terminal.command || entry.command).split('\n')[0],
        owner: owner(),
        run(handle) {
          entry.handle = handle
          handle.append(entry.early, { channel: 'stdout' })
          return { cancel: () => stop(id, entry), done }
        },
      })
    } catch (error) {
      logger?.warn?.(`[codex-app] background command not listed as a job: ${String(error)}`)
      running.delete(id)
      return undefined
    }
  }

  return {
    get idle() { return running.size === 0 },
    note(method, params) {
      if (params.threadId !== threadId) return
      if (method === 'item/started' && params.item?.type === 'commandExecution') {
        running.set(params.item.id, { command: params.item.command, early: '' })
      } else if (method === 'item/commandExecution/outputDelta') {
        const entry = running.get(params.itemId)
        const text = String(params.delta ?? '')
        if (entry?.handle !== undefined) entry.handle.append(text, { channel: 'stdout' })
        else if (entry !== undefined) entry.early = (entry.early + text).slice(-EARLY_OUTPUT_CHARS)
      } else if (method === 'item/completed' && running.has(params.item?.id)) {
        const { exitCode } = params.item
        const ended = typeof exitCode === 'number' ? { exitCode, detail: `exit code: ${exitCode}` } : {}
        const status = running.get(params.item.id).stopping ? 'killed' : exitCode === 0 ? 'completed' : 'failed'
        finish(params.item.id, { status, ...ended })
      }
    },
    /**
     * The turn is over: turn every command Codex still runs into a DSH job.
     * @returns {Promise<Map<string, string>>} item id → closing text for its tool card.
     */
    async adopt() {
      const notes = new Map()
      const fresh = () => [...running].filter(([, entry]) => entry.resolve === undefined)
      if (fresh().length === 0) return notes
      const listed = await server.request('thread/backgroundTerminals/list', { threadId }, { timeoutMs: REQUEST_TIMEOUT_MS }).catch((error) => {
        logger?.debug?.(`[codex-app] background commands not listed: ${String(error)}`)
        return undefined
      })
      const jobs = registry()
      for (const [id, entry] of fresh()) {
        const terminal = listed?.data?.find(({ itemId }) => itemId === id)
        if (terminal === undefined) {
          running.delete(id)
          continue
        }
        const jobId = jobs === undefined ? undefined : adoptOne(id, entry, terminal, jobs)
        if (jobId === undefined) running.delete(id)
        notes.set(id, jobId === undefined ? 'Still running in the background.' : `Still running in the background as job ${jobId}.`)
      }
      return notes
    },
    /** The app-server is gone, and its commands with it. */
    closeAll() {
      for (const id of [...running.keys()]) finish(id, { status: 'killed', detail: 'the Codex app-server exited' })
    },
  }
}
