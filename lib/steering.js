/**
 * Mid-turn steering. One Codex turn is one DSH step, so DSH's own step boundary
 * (where it would deliver a queued message) only comes when the turn is over.
 * Messages queued for the next step are sent into the running turn instead.
 *
 * A message leaves the DSH inbox only after Codex accepted it, and is recorded
 * only while no tool card is open: a user message between a tool call and its
 * result would make the history invalid for other providers.
 *
 * @module dsh-codex-app-provider/steering
 */

function hasOpenToolCall(session) {
  let open = 0
  for (const event of session.snapshotEvents()) {
    if (event.type === 'turn/start') open = 0
    else if (event.type === 'tool/call') open += 1
    else if (event.type === 'tool/result') open -= 1
  }
  return open > 0
}

/**
 * @param {object} options
 * @param {((event: string, handler: Function, options?: object) => () => void) | undefined} options.on host event subscription.
 * @param {any} options.agent DSH agent running the turn.
 * @param {any} options.session its session.
 * @param {(message: any) => Promise<unknown>} options.steer sends one message into the turn; rejects when refused.
 * @param {any} [options.logger]
 * @returns {() => Promise<void>} detach; settles in-flight steers first.
 */
export function attachSteering({ on, agent, session, steer, logger }) {
  if (typeof on !== 'function' || typeof agent?.inbox?.remove !== 'function' || session === undefined) return async () => {}
  const seen = new Set()
  const inflight = new Set()
  let accepted = []

  const flush = () => {
    if (accepted.length === 0 || hasOpenToolCall(session)) return
    const ready = accepted
    accepted = []
    for (const id of ready) {
      // The queued row may have been edited or withdrawn since.
      const live = agent.inbox.nextStep.find(item => item.id === id)
      if (live === undefined || !agent.inbox.remove(id)) continue
      try {
        session.append('user/message', live, { surfaceOp: 'append' })
      } catch (error) {
        logger?.warn?.(`[codex-app] steering message not recorded: ${String(error)}`)
        agent.inbox.append?.('next-step', live)
      }
    }
  }

  const offInbox = on('agent/inbox/inserted', (payload) => {
    const message = payload?.message
    if (payload?.agent !== agent || message === undefined || seen.has(message.id)) return
    if (!agent.inbox.nextStep.some(item => item.id === message.id)) return
    seen.add(message.id)
    const sending = steer(message).then(() => {
      accepted.push(message.id)
      flush()
    }, (error) => {
      logger?.debug?.(`[codex-app] steer refused, left for the next step: ${String(error)}`)
    }).finally(() => { inflight.delete(sending) })
    inflight.add(sending)
  })
  // A session append cannot re-enter its own publication, hence the microtask.
  const offSession = on('session/event', (source) => {
    if (source === session && accepted.length > 0) queueMicrotask(flush)
  }, { global: true })

  return async () => {
    offInbox?.()
    await Promise.allSettled([...inflight])
    offSession?.()
    flush()
  }
}
