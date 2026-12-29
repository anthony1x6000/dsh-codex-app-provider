export function makeSession(id = 's1', cwd = '/work') {
  const events = [{ seq: 0, type: 'turn/start', data: { turn: 1 } }, { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } }]
  return {
    id,
    header: { cwd },
    events,
    snapshotEvents: () => events.slice(),
    append(type, data, options) {
      const event = { seq: events.length, type, data, ...options }
      events.push(event)
      return event
    },
  }
}

/** App-server double. `turns` holds one notification script per turn/start. */
export function makeServer({ turns = [], responses = {} } = {}) {
  const requests = []
  const notify = new Set()
  const handlers = new Set()
  const closers = new Set()
  const server = {
    alive: true,
    requests,
    emit(method, params) {
      for (const listener of [...notify]) listener({ method, params: { threadId: 'thr-1', turnId: 'turn-1', ...params } })
    },
    /** Send a server request; undefined when no handler claims it. */
    async ask(method, params) {
      for (const handler of [...handlers]) {
        const answer = await handler({ id: 1, method, params })
        if (answer !== undefined) return answer
      }
      return undefined
    },
    die() { for (const closer of [...closers]) closer(new Error('exited')) },
    async request(method, params) {
      requests.push({ method, params })
      const response = responses[method]
      if (response !== undefined) return typeof response === 'function' ? response(params) : response
      if (method === 'thread/start') return { thread: { id: 'thr-1' } }
      if (method === 'thread/resume') return { thread: { id: params.threadId, turns: [] } }
      if (method === 'turn/start') {
        const script = turns.shift() ?? (() => {})
        // After the caller has seen the turn/start response, as over a real pipe.
        setImmediate(async () => {
          await script(server)
          server.emit('turn/completed', { turn: { id: 'turn-1', status: 'completed', ...server.terminal } })
        })
        return { turn: { id: 'turn-1' } }
      }
      return {}
    },
    onNotification(listener) { notify.add(listener); return () => notify.delete(listener) },
    onServerRequest(handler) { handlers.add(handler); return () => handlers.delete(handler) },
    onClose(closer) { closers.add(closer); return () => closers.delete(closer) },
  }
  return server
}

export const baseConfig = {
  bridgeTools: 'none',
  defaultContextWindow: 200_000,
  maxOutputTokens: 0,
  requestTimeoutMs: 10_000,
  recordLimitBytes: 8192,
  sandboxMode: 'inherit',
  approvalPolicy: 'inherit',
}

export const user = (text, kind = 'user') => ({ role: 'user', content: [{ type: 'text', text }], source: { kind } })
export const assistant = (text, provider = 'codex-app') => ({ role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider, model: 'm' } })

export async function drain(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}
