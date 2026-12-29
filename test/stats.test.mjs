import assert from 'node:assert/strict'
import test from 'node:test'

import { USAGE_RECORD, costOf, createStatsProjection } from '../lib/stats.js'

const row = (model, extra) => ({ model, long: false, requests: 1, inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, ...extra })
const any = () => ({})
const projection = createStatsProjection({ object: any, array: any, string: any, number: any, boolean: any, any })
const fold = records => projection.wire.view(records.reduce((state, data) => projection.apply(state, { type: USAGE_RECORD, data }), projection.init()))

test('prices follow OpenAI\'s list, with the long-context rate', () => {
  assert.equal(costOf(row('gpt-6-sol')), 2)
  assert.equal(costOf(row('gpt-6-sol', { long: true })), 4)
  assert.equal(costOf(row('gpt-6-sol', { inputTokens: 0, cacheReadTokens: 1_000_000 })), 0.2)
  assert.equal(costOf(row('gpt-5.6-luna', { inputTokens: 0, outputTokens: 1_000_000 })), 1.2)
  assert.equal(costOf(row('gpt-9')), null)
})

test('session totals add up across turns and models', () => {
  const view = fold([{ turns: 1, models: [row('gpt-6-sol')] }, { turns: 0, models: [row('gpt-6-sol'), row('gpt-6-luna')] }])
  assert.equal(view.costUsd, 4.1)
  assert.equal(view.requests, 3)
  assert.deepEqual(view.models.map(entry => [entry.model, entry.costUsd]), [['gpt-6-sol', 4], ['gpt-6-luna', 0.1]])
})

test('an unpriced model makes the total unknown, not wrong', () => {
  assert.equal(fold([{ turns: 1, models: [row('gpt-6-sol'), row('gpt-9')] }]).costUsd, null)
})

test('unrelated events keep the state reference, and no usage means no price', () => {
  const state = projection.init()
  assert.equal(projection.apply(state, { type: 'turn/end', data: {} }), state)
  assert.equal(projection.wire.view(state), null)
})
