/**
 * `codex-app` LLM provider for DeepSeek Harness.
 *
 * Registers one `LlmAdapter` route backed by a single long-lived
 * `codex app-server` child process. A DSH session keeps one Codex thread for
 * its whole lifetime (and across DSH restarts, because the thread id is
 * committed to the session log); the transcript itself stays in Codex's own
 * `$CODEX_HOME/sessions` rollout files.
 *
 * ```yaml
 * - id: codex-app
 *   name: dsh-codex-app-provider
 *   config:
 *     command: codex            # or an absolute path to codex.exe / codex.cmd
 *     cwd: F:\work               # optional workspace override (default: session cwd)
 *     sandboxMode: inherit       # inherit | read-only | workspace-write | danger-full-access
 *     approvalPolicy: inherit    # inherit | ask | never
 * ```
 *
 * @module dsh-codex-app-provider
 */

import z from '@deepseek-ai/schemastery'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { z as zod } from 'zod'
import { CodexAppAdapter } from './adapter.js'
import { CodexAppServer } from './app-server.js'
import { createSessionLog } from './binding.js'
import { githubShellEnvironmentArgs, probeCodexVersion, resolveCodexCommand } from './codex-command.js'
import { createCommands } from './commands.js'
import { registerProvider } from './host.js'
import { createStatsProjection } from './stats.js'
import { CodexSupervisor } from './supervisor.js'
import { createUsageReader, registerUsageRoute } from './usage.js'

/** Cordis plugin name. */
export const name = 'codex-app-provider'

/** Host services this plugin cannot work without. */
export const inject = ['llm', 'sessions']

/** Runtime-validated plugin configuration. */
export const Config = z.object({
  /**
   * Models offered by the picker, edited from Settings → Models. Unset or empty
   * offers every model Codex reports; a list is an exact allowlist, in order.
   * Volatile, because settings forms only show and write volatile fields.
   */
  models: z.any().volatile().description('Codex models for the picker. Unset = every model Codex reports.'),
  /** Codex executable: a bare `codex` name or an absolute path. */
  command: z.string().default('codex'),
  /** Optional `CODEX_HOME` override; unset uses Codex's own default (`~/.codex`). */
  codexHome: z.string(),
  /** Workspace for the Codex thread; unset uses the DSH session cwd. */
  cwd: z.string(),
  /** Provider display name shown in model selectors. */
  displayName: z.string().default('Codex (App Server)'),
  /** Context window advertised before the app-server reports the real one. */
  defaultContextWindow: z.number().default(200000),
  /** Optional per-request output cap materialized into the DSH call config; 0 leaves it unset. */
  maxOutputTokens: z.number().default(0),
  /** Bound on the `initialize` handshake. */
  startupTimeoutMs: z.number().default(30000),
  /** Bound on one control request (`thread/*`, `turn/start`, `model/list`). */
  requestTimeoutMs: z.number().default(120000),
  /** Grace before SIGKILL when the shared process is disposed. */
  shutdownGraceMs: z.number().default(3000),
  /** Byte cap for one activity record's text payload. */
  recordLimitBytes: z.number().default(8192),
  /** Deployment override for the DSH sandbox mode; `inherit` reads the session. */
  sandboxMode: z.union(['inherit', 'read-only', 'workspace-write', 'danger-full-access']).default('inherit'),
  /** Deployment override for the DSH approval policy; `inherit` reads the session. */
  approvalPolicy: z.union(['inherit', 'ask', 'never']).default('inherit'),
  /** Allow network access in `workspace-write` sandbox mode (for `gh`, `git`, etc.). */
  networkAccess: z.boolean().default(true),
  /** Which DSH tools are exposed to Codex via `dynamicTools`: lazy (default) | plugins | all | none. */
  bridgeTools: z.union(['lazy', 'plugins', 'all', 'none']).default('lazy'),
  /** Core DSH tool names forced through even when `bridgeTools` is `plugins`. */
  bridgeToolNames: z.array(z.string()).default([]),
  /** Tool names or `prefix*` patterns excluded from `dynamicTools`. */
  denyBridgeTools: z.array(z.string()).default([]),
})

/**
 * Validate the numeric knobs once, so a bad configuration fails at load time
 * instead of on the first model call.
 * @param {ReturnType<typeof Config>} config resolved plugin configuration.
 */
function assertConfig(config) {
  const positive = (label, value) => {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`dsh-codex-app-provider: ${label} must be a positive finite number, got ${String(value)}`)
    }
  }
  positive('defaultContextWindow', config.defaultContextWindow)
  positive('startupTimeoutMs', config.startupTimeoutMs)
  positive('requestTimeoutMs', config.requestTimeoutMs)
  positive('shutdownGraceMs', config.shutdownGraceMs)
  positive('recordLimitBytes', config.recordLimitBytes)
  if (!Number.isFinite(config.maxOutputTokens) || config.maxOutputTokens < 0) {
    throw new Error('dsh-codex-app-provider: maxOutputTokens must be zero or a positive number')
  }
}

/**
 * Register the `codex-app` provider and its shared app-server process.
 * @param {import('@deepseek-ai/cordis').Context} ctx host context.
 * @param {ReturnType<typeof Config>} config plugin configuration.
 */
export function apply(ctx, config) {
  assertConfig(config)
  const logger = ctx.logger
  const invocation = resolveCodexCommand(config.command)
  logger.debug?.(
    `[codex-app] codex command resolved: ${invocation.command}`
    + `${invocation.prefixArgs.length > 0 ? ` ${invocation.prefixArgs.join(' ')}` : ''}`
    + ` (source=${invocation.source}, shell=${String(invocation.shell)})`,
  )
  const version = probeCodexVersion(config.command)
  if (version !== undefined) logger.debug?.(`[codex-app] ${version}`)

  const childEnv = { ...process.env }
  if (typeof config.codexHome === 'string' && config.codexHome.length > 0) childEnv.CODEX_HOME = config.codexHome
  const shellEnvironmentArgs = githubShellEnvironmentArgs(childEnv)

  const supervisor = new CodexSupervisor({
    logger,
    create: () => new CodexAppServer({
      command: invocation.command,
      prefixArgs: [...invocation.prefixArgs, ...shellEnvironmentArgs],
      shell: invocation.shell,
      env: childEnv,
      logger,
      startupTimeoutMs: config.startupTimeoutMs,
      requestTimeoutMs: config.requestTimeoutMs,
      // Needed for `dynamicTools` and for listing background commands.
      experimentalApi: true,
    }),
  })

  const sessionLog = createSessionLog({
    appendRecord: (session, type, data) => appendPluginRecord(session, type, data),
    readRecord: event => pluginRecordOf(event),
    logger,
  })

  /** Read the committed events of a live session, tolerating an unreadable log. */
  const eventsOf = (session) => {
    try {
      return typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
    } catch {
      return []
    }
  }

  const adapter = new CodexAppAdapter({
    config,
    supervisor,
    sessionLog,
    logger,
    resolveSession: sessionId => (sessionId === undefined ? undefined : ctx.sessions.get(sessionId)),
    resolveAgent: sessionId => (sessionId === undefined ? undefined : ctx.get('agents')?.get(sessionId)),
    describeSession: (session) => {
      if (session === undefined || session === null) return undefined
      let sandboxMode
      let approvalPolicy
      try {
        sandboxMode = ctx.get('sandboxPolicy')?.resolve({ session })?.mode
      } catch {
        sandboxMode = undefined
      }
      try {
        const approval = ctx.get('approval')
        approvalPolicy = approval?.overrideOf?.(session) ?? approval?.config?.policy
      } catch {
        approvalPolicy = undefined
      }
      return { events: eventsOf(session), sandboxMode, approvalPolicy }
    },
    requestApproval: async (request) => {
      const approval = ctx.get('approval')
      if (approval === undefined) return 'unavailable'
      return await approval.request(request)
    },
    executeTool: async ({ callId, name: toolName, argumentsJson, agent, signal }) => {
      const tools = ctx.get('tools')
      if (tools === undefined || typeof tools.execute !== 'function') {
        throw new Error('DSH tools service is unavailable')
      }
      const batch = await tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: argumentsJson }],
        agent,
        signal,
      })
      return batch.results[0].result
    },
    readImage: async (ref, signal) => {
      const attachments = ctx.get('attachments')
      if (attachments === undefined || typeof attachments.readImage !== 'function') return undefined
      return await attachments.readImage(ref, signal)
    },
    askQuestions: async (request) => {
      const questions = ctx.get('userQuestions')
      if (questions === undefined) throw new Error('DSH user-question service is unavailable')
      return await questions.ask(request)
    },
    describeFile: (ref) => {
      const name = JSON.stringify(ref?.name ?? 'attachment')
      const hostPath = ctx.get('attachments')?.fileHostPath?.(ref)
      const path = hostPath === undefined ? undefined : ctx.get('fs')?.processPathFromHostPath?.(hostPath)
      return path === undefined
        ? `[File ${name} was uploaded, but it cannot be read from here.]`
        : `[File ${name}: read-only copy saved at ${JSON.stringify(path)}.]`
    },
    onHostEvent: (event, handler, options) => ctx.on(event, handler, options),
    resolveCwd: () => config.cwd,
    host: ctx,
  })

  const usage = createUsageReader({ supervisor })
  registerUsageRoute(ctx, usage, CodexAppAdapter.provider)
  ctx.provide?.('codexUsage', usage)
  ctx.inject(['sessionProjections'], (statsCtx) => { statsCtx.get('sessionProjections').register(createStatsProjection(zod)) })
  ctx.inject(['commands'], (commandsCtx) => {
    for (const command of createCommands({ adapter, supervisor })) commandsCtx.get('commands').register(command)
  })

  registerProvider(ctx, {
    adapter,
    displayName: config.displayName,
    logger,
    dispose: () => {
      void supervisor.dispose().catch((error) => {
        logger.warn?.(`[codex-app] failed to dispose the app-server: ${String(error)}`)
      })
    },
  })
}

export { CodexAppAdapter } from './adapter.js'
export { CodexAppServer } from './app-server.js'
export { CodexSupervisor } from './supervisor.js'
export { createSessionLog, normalizeBinding, stripLongPathPrefix } from './binding.js'
export { resolveCodexCommand } from './codex-command.js'
export { mapTokenUsage } from './adapter.js'
export { buildTurnInput } from './input.js'
export {
  DSH_CORE_TOOLS,
  LAZY_CALL_TOOL,
  LAZY_META_TOOLS,
  LAZY_SEARCH_TOOL,
  buildLazyToolPool,
  handleLazyToolSearch,
  selectBridgeTools,
  normalizeToolArguments,
  toDynamicToolContent,
} from './tools.js'
