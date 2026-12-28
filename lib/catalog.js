/**
 * The Codex model catalog: every model `model/list` reports, narrowed for the
 * picker by the curated `models` list from Settings → Models.
 *
 * @module dsh-codex-app-provider/catalog
 */

import { unwrapVolatile } from './volatile.js'

/** Modalities DSH's model metadata knows; Codex also reports `audio`. */
const DSH_MODALITIES = ['text', 'image']
const REFRESH_MS = 10 * 60_000
const RETRY_MS = 30_000
const MAX_PAGES = 20

const text = value => (typeof value === 'string' && value.length > 0 ? value : undefined)

/** Convert one raw `Model`, or return undefined when it has no usable id. */
function toModel(entry) {
  const id = text(entry?.id) ?? text(entry?.model)
  if (id === undefined || entry.hidden === true) return undefined
  const efforts = []
  for (const option of Array.isArray(entry.supportedReasoningEfforts) ? entry.supportedReasoningEfforts : []) {
    const effort = text(option) ?? text(option?.reasoningEffort) ?? text(option?.id)
    if (effort === undefined || efforts.some(known => known.id === effort)) continue
    efforts.push({ id: effort, name: effort, ...text(option?.description) === undefined ? {} : { description: option.description } })
  }
  const modalities = (Array.isArray(entry.inputModalities) ? entry.inputModalities : []).filter(value => DSH_MODALITIES.includes(value))
  return {
    id,
    name: text(entry.displayName) ?? id,
    ...text(entry.description) === undefined ? {} : { description: entry.description },
    inputModalities: modalities.length > 0 ? modalities : ['text'],
    efforts,
    ...efforts.some(effort => effort.id === entry.defaultReasoningEffort) ? { defaultEffort: entry.defaultReasoningEffort } : {},
  }
}

/** The curated list as `{ id, ...overrides }` entries; empty means "every model". */
function curatedModels(value) {
  const entries = (Array.isArray(value) ? value : [])
    .map(entry => (typeof entry === 'string' ? { id: entry } : entry))
    .filter(entry => text(entry?.id) !== undefined)
  return [...new Map(entries.map(entry => [entry.id, entry])).values()]
}

/**
 * @param {object} options
 * @param {(params: { cursor?: string }) => Promise<any>} options.fetchPage one `model/list` request.
 * @param {() => unknown} options.curated reads the live `models` config value.
 * @param {() => number} [options.now] clock.
 */
export function createModelCatalog({ fetchPage, curated, now = () => Date.now() }) {
  let models
  let nextRefresh = 0
  let inflight

  const load = async () => {
    const found = new Map()
    let cursor
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const response = await fetchPage(cursor === undefined ? {} : { cursor })
      for (const entry of Array.isArray(response?.data) ? response.data : []) {
        const model = toModel(entry)
        if (model !== undefined && !found.has(model.id)) found.set(model.id, model)
      }
      cursor = text(response?.nextCursor)
      if (cursor === undefined) break
    }
    return [...found.values()]
  }

  /** Every model Codex reports. A failed refresh keeps the last good list. */
  const candidates = async () => {
    if (models !== undefined && now() < nextRefresh) return models
    inflight ??= load().then((list) => {
      models = list
      nextRefresh = now() + REFRESH_MS
      return list
    }, (error) => {
      if (models === undefined) throw error
      nextRefresh = now() + RETRY_MS
      return models
    }).finally(() => { inflight = undefined })
    return inflight
  }

  return {
    candidates,
    /** The models the picker offers, in curated order. */
    async offered() {
      const chosen = curatedModels(unwrapVolatile(curated()))
      const all = await candidates()
      if (chosen.length === 0) return all
      return chosen.map(entry => ({ inputModalities: ['text'], efforts: [], name: entry.id, ...all.find(model => model.id === entry.id), ...entry }))
    },
    /** Metadata for one id, including models curated out of the picker. */
    async find(id) {
      const own = curatedModels(unwrapVolatile(curated())).find(entry => entry.id === id)
      const known = (await candidates()).find(model => model.id === id)
      return own === undefined && known === undefined ? undefined : { ...known, ...own }
    },
  }
}
