/**
 * Host registrations that put the provider in the model picker and on
 * Settings → Models. Free of host imports so it can be unit-tested.
 *
 * @module dsh-codex-app-provider/host
 */

import { CodexAppAdapter } from './adapter.js'

/**
 * Settings namespace. DSH names a namespace after the config ROW id
 * (`id: codex-app` in cordis.patch.yml), not after the plugin; the Models page
 * silently hides a provider whose `settingsNs` is not a mounted namespace.
 */
export const SETTINGS_NS = 'codex-app'

/**
 * @param {any} ctx plugin context.
 * @param {{ adapter: CodexAppAdapter, displayName: string, logger?: any, dispose?: () => void }} options
 */
export function registerProvider(ctx, { adapter, displayName, logger, dispose }) {
  const provider = CodexAppAdapter.provider
  ctx.effect(() => {
    const { llm } = ctx
    const disposers = [llm.registerAdapter([provider], adapter)]
    const attempt = (label, register) => {
      try {
        disposers.push(register())
      } catch (error) {
        logger?.warn?.(`[codex-app] ${label} not registered: ${String(error)}`)
      }
    }
    if (typeof llm.registerModelDiscovery === 'function') {
      attempt('model discovery', () => llm.registerModelDiscovery(SETTINGS_NS, () => adapter.discoverModels()))
    }
    if (typeof llm.registerConfigurableProviders === 'function') {
      attempt('Models page entry', () => llm.registerConfigurableProviders([{ provider, displayName, settingsNs: SETTINGS_NS, settingsPath: [] }]))
    }
    return () => {
      for (const stop of disposers.reverse()) stop?.()
      dispose?.()
    }
  }, 'codex-app: provider')
  // Start Codex now, so the first message does not wait for it.
  void adapter.discoverModels().catch((error) => { logger?.debug?.(`[codex-app] not warmed up: ${String(error)}`) })
  // A saved Models card changes `models` in place; tell open pickers to re-read.
  ctx.on?.('loader/volatile-update', () => { ctx.emit?.('llm/models-updated', provider) })
}
