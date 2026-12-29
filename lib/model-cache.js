/**
 * Context windows from the model list Codex keeps on disk. `model/list` does not
 * report them, and a turn reports one only after its first model response.
 *
 * @module dsh-codex-app-provider/model-cache
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const positive = value => (Number.isFinite(value) && value > 0 ? value : undefined)

/**
 * The usable window of one model, the same number Codex reports during a turn.
 * @param {string | undefined} codexHome configured `CODEX_HOME`, if any.
 * @param {string} model exact model id.
 * @returns {Promise<number | undefined>} tokens, or undefined when Codex has not stored one.
 */
export async function cachedContextWindow(codexHome, model) {
  try {
    const home = codexHome || process.env.CODEX_HOME || join(homedir(), '.codex')
    const { models } = JSON.parse(await readFile(join(home, 'models_cache.json'), 'utf8'))
    const entry = models.find(({ slug }) => slug === model)
    const window = positive(entry?.context_window)
    if (window === undefined) return undefined
    return Math.floor(window * (positive(entry.effective_context_window_percent) ?? 100) / 100)
  } catch {
    return undefined
  }
}
