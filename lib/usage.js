/**
 * Plan usage for the signed-in Codex account, read from the app-server's
 * `account/rateLimits/read`. Served to the composer dock pill over
 * `GET /codex-usage.json` and to other plugins as the `codexUsage` service.
 *
 * @module dsh-codex-app-provider/usage
 */

export const USAGE_ROUTE = '/codex-usage.json'
const MIN_INTERVAL_MS = 30_000
const TIMEOUT_MS = 15_000
const DAY_MINS = 24 * 60

function toWindow(raw, fallbackKey) {
  const percent = raw?.usedPercent
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return undefined
  const minutes = raw.windowDurationMins
  const key = typeof minutes !== 'number' ? fallbackKey : minutes <= DAY_MINS ? 'fiveHour' : 'weekly'
  return [key, {
    percent: Math.min(100, Math.max(0, percent)),
    // Codex reports unix seconds.
    resetsAt: typeof raw.resetsAt === 'number' && raw.resetsAt > 0 ? new Date(raw.resetsAt * 1000).toISOString() : null,
  }]
}

/** The usage panel lists each limit's windows as rows. */
const bucketsOf = windows => Object.entries(windows).map(([key, window]) => ({ id: key, window: key === 'fiveHour' ? '5h' : 'weekly', ...window }))

const windowsOf = limits => Object.fromEntries([toWindow(limits?.primary, 'fiveHour'), toWindow(limits?.secondary, 'weekly')].filter(Boolean))

/** Map a `GetAccountRateLimitsResponse` to the snapshot shape the DSH meters share. */
export function usageFromRateLimits(response, fetchedAtMs = Date.now()) {
  const main = response?.rateLimits
  const windows = windowsOf(main)
  if (Object.keys(windows).length === 0) {
    return { ok: false, code: 'unavailable', message: 'Codex reports no usage windows for this account.', fetchedAtMs, source: 'codex-app' }
  }
  const others = Object.entries(response.rateLimitsByLimitId ?? {})
    .filter(([id]) => id !== main.limitId)
    .map(([id, limits]) => ({ name: limits?.limitName ?? id, buckets: bucketsOf(windowsOf(limits)) }))
    .filter(group => group.buckets.length > 0)
  return { ok: true, plan: main.planType ?? null, windows, groups: [{ name: 'Codex', buckets: bucketsOf(windows) }, ...others], fetchedAtMs, source: 'codex-app' }
}

/** @param {{ supervisor: import('./supervisor.js').CodexSupervisor, now?: () => number }} options */
export function createUsageReader({ supervisor, now = () => Date.now() }) {
  let snapshot = { ok: false, code: 'pending', message: 'Codex usage has not been read yet.', fetchedAtMs: 0, source: 'codex-app' }
  let stale = true
  let inflight
  const watched = new WeakSet()

  const read = async () => {
    stale = false
    try {
      const server = await supervisor.acquire()
      if (!watched.has(server)) {
        watched.add(server)
        server.onNotification(({ method }) => {
          if (method === 'account/rateLimits/updated' || method === 'account/updated') stale = true
        })
      }
      snapshot = usageFromRateLimits(await server.request('account/rateLimits/read', undefined, { timeoutMs: TIMEOUT_MS }), now())
    } catch (error) {
      snapshot = { ok: false, code: 'fetch_error', message: error instanceof Error ? error.message : String(error), fetchedAtMs: now(), source: 'codex-app' }
    }
    return snapshot
  }

  return {
    get: () => snapshot,
    /** Return a recent snapshot, reading Codex again when it is old, stale, or forced. */
    async ensureFresh(force = false) {
      if (!force && !stale && now() - snapshot.fetchedAtMs < MIN_INTERVAL_MS) return snapshot
      inflight ??= read().finally(() => { inflight = undefined })
      return inflight
    },
  }
}

/** Mount `GET /codex-usage.json` once the web server is available. */
export function registerUsageRoute(ctx, reader, provider = 'codex-app') {
  ctx.inject?.(['webServer'], webCtx => webCtx.effect(() => webCtx.get('webServer').register({
    kind: 'exact',
    path: USAGE_ROUTE,
    handler: async (req, res) => {
      const method = req?.method ?? 'GET'
      if (method !== 'GET' && method !== 'HEAD') {
        res.statusCode = 405
        res.setHeader('allow', 'GET, HEAD')
        res.end()
        return
      }
      const snapshot = await reader.ensureFresh(/[?&]refresh=1(?:&|$)/.test(req?.url ?? ''))
      res.statusCode = 200
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(method === 'HEAD' ? undefined : JSON.stringify({ now: Date.now(), provider, snapshot }))
    },
  })))
}
