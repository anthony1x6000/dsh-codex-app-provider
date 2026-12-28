import assert from 'node:assert/strict'
import test from 'node:test'

import { createUsageReader, registerUsageRoute, usageFromRateLimits, USAGE_ROUTE } from '../lib/usage.js'
import { makeServer } from './helpers.mjs'

const limits = {
  rateLimits: {
    limitId: 'codex',
    primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1798516480 },
    secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1799103280 },
    planType: 'plus',
  },
}

test('rate limits map to the 5-hour and weekly windows the other meters use', () => {
  const snap = usageFromRateLimits(limits, 5)
  assert.equal(snap.ok, true)
  assert.equal(snap.plan, 'plus')
  assert.equal(snap.windows.fiveHour.percent, 12)
  assert.equal(snap.windows.fiveHour.resetsAt, new Date(1798516480 * 1000).toISOString())
  assert.equal(snap.windows.weekly.percent, 40)
  assert.deepEqual(snap.groups[0].buckets.map(({ window, percent }) => [window, percent]), [['5h', 12], ['weekly', 40]])
})

test('a plan with only a weekly window is not mislabelled as 5-hour', () => {
  const snap = usageFromRateLimits({ rateLimits: { primary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: null }, secondary: null } })
  assert.equal(snap.windows.fiveHour, undefined)
  assert.deepEqual(snap.windows.weekly.percent, 7)
  assert.equal(usageFromRateLimits({ rateLimits: { primary: null, secondary: null } }).ok, false)
})

test('the reader caches, refreshes on demand and after a rate-limit notification, and reports failures', async () => {
  let fail = false
  const server = makeServer({ responses: { 'account/rateLimits/read': () => { if (fail) throw new Error('not signed in'); return limits } } })
  const reader = createUsageReader({ supervisor: { acquire: async () => server }, now: () => 1000 })
  await reader.ensureFresh()
  await reader.ensureFresh()
  assert.equal(server.requests.length, 1)
  await reader.ensureFresh(true)
  assert.equal(server.requests.length, 2)
  server.emit('account/rateLimits/updated', {})
  await reader.ensureFresh()
  assert.equal(server.requests.length, 3)
  fail = true
  const failed = await reader.ensureFresh(true)
  assert.equal(failed.ok, false)
  assert.match(failed.message, /not signed in/)
})

test('GET /codex-usage.json serves the snapshot with its provider id', async () => {
  let route
  const webCtx = { get: () => ({ register: (value) => { route = value; return () => {} } }), effect: run => run() }
  registerUsageRoute({ inject: (_services, mount) => mount(webCtx) }, { ensureFresh: async force => ({ ok: true, force }) })
  assert.equal(route.path, USAGE_ROUTE)
  let body
  await route.handler({ method: 'GET', url: `${USAGE_ROUTE}?refresh=1` }, { setHeader() {}, end: (value) => { body = JSON.parse(value) } })
  assert.equal(body.provider, 'codex-app')
  assert.deepEqual(body.snapshot, { ok: true, force: true })
})
