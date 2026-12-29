/**
 * Session price estimate. Codex reports tokens but no price, so each turn's
 * tokens are recorded in the DSH session log and priced here at OpenAI's
 * standard API rates. A ChatGPT plan is not billed this way: it is a yardstick.
 *
 * @module dsh-codex-app-provider/stats
 */

export const USAGE_RECORD = 'plugin:codex-app/usage'

/** Above this many input tokens, cached ones included, a request pays the long-context rate. */
const LONG_CONTEXT_TOKENS = 272_000
const FIELDS = ['requests', 'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens']

/**
 * USD per million tokens: [input, cached input, cache write, output], short then
 * long context. From https://developers.openai.com/api/docs/pricing (2026-12-28).
 * Codex does not report a cache write's lifetime, so writes use the 30m rate.
 */
const ASTRA = { short: [8, 0.4, 10, 40], long: [16, 0.8, 20, 60] }
const SOL = { short: [2, 0.1, 2.5, 10], long: [4, 0.2, 5, 15] }
const PRICES = {
  'gpt-6.3-astra': ASTRA,
  'gpt-6.2-astra': ASTRA,
  'gpt-6.2-sol': SOL,
  'gpt-6.1-sol': SOL,
  'gpt-6.1-terra': { short: [1, 0.05, 1.25, 5], long: [2, 0.1, 2.5, 7.5] },
  'gpt-6-astra': { short: [10, 1, 12.5, 50], long: [20, 2, 25, 75] },
  'gpt-6-sol': { short: [2, 0.2, 2.5, 10], long: [4, 0.4, 5, 15] },
  'gpt-6-luna': { short: [0.1, 0.01, 0.125, 0.5], long: [0.2, 0.02, 0.25, 0.75] },
  'gpt-5.6-luna': { short: [0.2, 0.02, 0.25, 1.2], long: [0.4, 0.04, 0.5, 1.8] },
}

const count = value => (Number.isFinite(value) && value > 0 ? value : 0)
const round = dollars => Math.round(dollars * 1e9) / 1e9

/** Dollars for one usage row, or null when the model has no known price. */
export function costOf(row) {
  const rates = PRICES[row.model]?.[row.long ? 'long' : 'short']
  if (rates === undefined) return null
  const [input, cached, write, output] = rates
  return round((row.inputTokens * input + row.cacheReadTokens * cached + row.cacheWriteTokens * write + row.outputTokens * output) / 1e6)
}

function addRow(rows, row) {
  const at = rows.findIndex(entry => entry.model === row.model && entry.long === row.long)
  if (at < 0) return [...rows, row]
  return rows.with(at, { ...rows[at], ...Object.fromEntries(FIELDS.map(field => [field, rows[at][field] + row[field]])) })
}

/** Collect the requests of one turn, its subagents' included. */
export function createUsageMeter() {
  const totals = new Map()
  let rows = []
  return {
    /** Add one `thread/tokenUsage/updated`; Codex replays the last one on resume. */
    add(threadId, model, tokenUsage) {
      const last = tokenUsage?.last
      const total = tokenUsage?.total?.totalTokens
      if (last === null || typeof last !== 'object' || (total !== undefined && totals.get(threadId) === total)) return
      totals.set(threadId, total)
      const input = count(last.inputTokens)
      const cacheReadTokens = count(last.cachedInputTokens)
      const cacheWriteTokens = count(last.cacheWriteInputTokens)
      rows = addRow(rows, {
        model,
        long: input > LONG_CONTEXT_TOKENS,
        requests: 1,
        inputTokens: Math.max(0, input - cacheReadTokens - cacheWriteTokens),
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens: count(last.outputTokens),
      })
    },
    /** The rows since the last call; undefined when there are none. */
    take() {
      if (rows.length === 0) return undefined
      const taken = rows
      rows = []
      return taken
    },
  }
}

function summarize({ rows }) {
  if (rows.length === 0) return null
  const models = []
  for (const row of rows) {
    const cost = costOf(row)
    const known = models.find(entry => entry.model === row.model)
    if (known === undefined) {
      models.push({ model: row.model, costUsd: cost, ...Object.fromEntries(FIELDS.map(field => [field, row[field]])) })
      continue
    }
    known.costUsd = cost === null ? null : round(known.costUsd + cost)
    for (const field of FIELDS) known[field] += row[field]
  }
  return {
    costUsd: models.some(entry => entry.costUsd === null) ? null : round(models.reduce((sum, entry) => sum + entry.costUsd, 0)),
    requests: models.reduce((sum, entry) => sum + entry.requests, 0),
    models,
  }
}

/** Session projection read by the composer pill. `z` is zod, passed in to keep this module dependency-free. */
export function createStatsProjection(z) {
  return {
    key: 'codexSessionStats',
    stateVersion: 1,
    stateSchema: z.object({
      rows: z.array(z.object({ model: z.string(), long: z.boolean(), ...Object.fromEntries(FIELDS.map(field => [field, z.number()])) })),
    }),
    init: () => ({ rows: [] }),
    apply: (state, event) => (event.type === USAGE_RECORD && Array.isArray(event.data?.models)
      ? { rows: event.data.models.reduce(addRow, state.rows) }
      : state),
    wire: { viewSchema: z.any(), view: summarize },
  }
}

/**
 * Map Codex `ThreadTokenUsage` onto DSH's disjoint token accounting.
 * @param {any} tokenUsage the `thread/tokenUsage/updated` payload.
 * @returns {{ usage: Record<string, number> | undefined, contextWindow: number | undefined }} mapped values.
 */
export function mapTokenUsage(tokenUsage) {
  if (tokenUsage === null || typeof tokenUsage !== 'object') return { usage: undefined, contextWindow: undefined }
  const contextWindow = Number.isSafeInteger(tokenUsage.modelContextWindow) && tokenUsage.modelContextWindow > 0
    ? tokenUsage.modelContextWindow
    : undefined
  const source = tokenUsage.last ?? tokenUsage.total
  if (source === null || typeof source !== 'object') return { usage: undefined, contextWindow }
  const number = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)
  const input = number(source.inputTokens)
  const cached = number(source.cachedInputTokens) ?? 0
  const cacheWrite = number(source.cacheWriteInputTokens) ?? 0
  const output = number(source.outputTokens)
  if (input === undefined || output === undefined) return { usage: undefined, contextWindow }
  const reasoning = number(source.reasoningOutputTokens)
  const total = number(source.totalTokens) ?? input + output + cacheWrite
  return {
    usage: {
      inputTokens: Math.max(0, input - cached - cacheWrite),
      outputTokens: output,
      totalTokens: total,
      ...cached > 0 ? { cacheReadTokens: cached } : {},
      ...cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {},
      ...reasoning === undefined ? {} : { reasoningTokens: reasoning },
    },
    contextWindow,
  }
}
