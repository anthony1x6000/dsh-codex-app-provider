/**
 * DSH `LlmAdapter` backed by one shared, long-lived `codex app-server`.
 *
 * A DSH session owns exactly one Codex thread. The thread id is committed to
 * the DSH session log as a plugin record (see `./binding.js`), so a restarted
 * DSH process resumes the same Codex thread instead of starting a new one —
 * and the transcript itself stays in Codex's own rollout file, never here.
 *
 * Wiring:
 *   - `thread/start` for a session's first turn,
 *   - `thread/resume` for every later turn (including after a DSH restart),
 *   - `turn/start` with what Codex has not seen yet (see `./input.js`),
 *   - `turn/steer` for messages queued while the turn runs,
 *   - `turn/interrupt` when the DSH abort signal fires,
 *   - `thread/compact/start` on the same thread when DSH compacts.
 *
 * Notifications are projected onto DSH's `StreamChunk` vocabulary; Codex tool
 * items are recorded as DSH tool cards (`./cards.js`) and as session plugin
 * records. Codex runs them itself, so they never re-enter DSH's tool executor.
 *
 * @module dsh-codex-app-provider/adapter
 */

import { appendFileSync } from 'node:fs'
import { ITEM_RECORD_TYPE, TURN_RECORD_TYPE, stripLongPathPrefix } from './binding.js'
import { createTurnCards } from './cards.js'
import { createModelCatalog } from './catalog.js'
import { failureOf } from './errors.js'
import { agentInstructions, buildTurnInput, conversationOf, heldByThread, toUserInput } from './input.js'
import { createThreadMirror } from './mirror.js'
import { recap } from './native-compact.js'
import {
  askForApprovalFor,
  decisionFromOutcome,
  effectiveApprovalPolicy,
  effectiveSandboxMode,
  sandboxPolicyFor,
} from './policy.js'
import { cachedContextWindow } from './model-cache.js'
import { mapTokenUsage, USAGE_RECORD } from './stats.js'
import { attachSteering } from './steering.js'
import {
  LAZY_CALL_TOOL,
  LAZY_SEARCH_TOOL,
  buildLazyToolPool,
  formatDynamicToolError,
  handleLazyToolSearch,
  normalizeToolArguments,
  selectBridgeTools,
  toDynamicToolContent,
} from './tools.js'

/** Stable provider-neutral failure codes this adapter raises. */
const CODES = Object.freeze({
  TRANSPORT: 'TRANSPORT',
  STREAM_CLOSED: 'STREAM_CLOSED',
  CODEX_PROTOCOL: 'CODEX_PROTOCOL',
  ABORTED: 'ABORTED',
  COMPACTION: 'NATIVE_COMPACTION',
})

/**
 * Error carrying a serializable DSH `LlmFailure` so the runtime keeps the
 * provider-neutral code instead of classifying everything as `UNKNOWN`.
 */
export class CodexLlmError extends Error {
  /**
   * @param {string} message human-readable failure.
   * @param {string} code provider-neutral failure code.
   * @param {Record<string, unknown>} [extra] additional failure facts.
   */
  constructor(message, code, extra = {}) {
    super(message)
    this.name = 'CodexLlmError'
    this.code = code
    this.failure = Object.freeze({ message, code, ...extra })
  }
}

/** A pull-based queue over the notifications of one thread. */
function createThreadChannel(server, threadId) {
  const queue = []
  let wake
  let closed = false
  let closeError
  const push = (value) => {
    queue.push(value)
    const resume = wake
    wake = undefined
    resume?.()
  }
  const offNotification = server.onNotification((notification) => {
    const params = notification.params
    if (params === null || typeof params !== 'object') return
    if (params.threadId !== undefined && params.threadId !== threadId) return
    push({ kind: 'notification', ...notification })
  })
  const offClose = server.onClose((error) => {
    closed = true
    closeError = error
    const resume = wake
    wake = undefined
    resume?.()
  })
  return {
    /** @returns {Promise<any>} the next queued notification, or `{ kind: 'closed' }`. */
    async next() {
      while (true) {
        if (queue.length > 0) return queue.shift()
        if (closed) return { kind: 'closed', error: closeError }
        await new Promise((resolve) => { wake = resolve })
      }
    },
    close() {
      closed = true
      offNotification()
      offClose()
      const resume = wake
      wake = undefined
      resume?.()
    },
  }
}

/** Race one promise against an abort signal without leaking the listener. */
function withAbort(promise, signal) {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.resolve({ kind: 'abort' })
  let onAbort
  const abort = new Promise((resolve) => {
    onAbort = () => resolve({ kind: 'abort' })
    signal.addEventListener('abort', onAbort, { once: true })
  })
  return Promise.race([promise, abort]).finally(() => {
    signal.removeEventListener('abort', onAbort)
  })
}

/** DSH `LlmAdapter` implementation over the Codex app-server protocol. */
export class CodexAppAdapter {
  /** Provider route key this adapter serves. */
  static provider = 'codex-app'

  /**
   * @param {object} options adapter options.
   * @param {object} options.config resolved plugin configuration.
   * @param {import('./supervisor.js').CodexSupervisor} options.supervisor shared process owner.
   * @param {ReturnType<import('./binding.js').createSessionLog>} options.sessionLog durable session-log adapter.
   * @param {(sessionId: string | undefined) => any} [options.resolveSession] DSH session lookup.
   * @param {(sessionId: string | undefined) => any} [options.resolveAgent] DSH agent lookup (approval routing).
   * @param {(request: any) => Promise<string>} [options.requestApproval] DSH approval seam.
   * @param {(sessionId: string | undefined) => string | undefined} [options.resolveCwd] workspace lookup.
   * @param {(request: any) => Promise<any>} [options.askQuestions] DSH user-question seam.
   * @param {(event: string, handler: Function, options?: object) => () => void} [options.onHostEvent] host event subscription (steering).
   * @param {(ref: any) => string} [options.describeFile] text handle for an uploaded file.
   * @param {{ get: Function, effect?: Function }} [options.host] DSH context, for subagent sessions and background jobs.
   * @param {object} [options.logger] optional logger.
   */
  constructor(options) {
    this.config = options.config
    this.supervisor = options.supervisor
    this.sessionLog = options.sessionLog
    this.resolveSession = options.resolveSession ?? (() => undefined)
    this.resolveAgent = options.resolveAgent ?? (() => undefined)
    this.describeSession = options.describeSession ?? (() => undefined)
    this.requestApproval = options.requestApproval
    this.executeTool = options.executeTool
    this.readImage = options.readImage
    this.userCwd = options.resolveCwd ?? (() => undefined)
    this.logger = options.logger
    this.askQuestions = options.askQuestions
    this.onHostEvent = options.onHostEvent
    this.describeFile = options.describeFile
    this.host = options.host ?? { get: () => undefined }
    /** @type {Map<string, ReturnType<typeof createThreadMirror>>} thread id → its follower */
    this.mirrors = new Map()
    this.catalog = createModelCatalog({
      curated: () => this.config.models,
      now: this.config.now,
      fetchPage: async params => (await this.supervisor.acquire()).request('model/list', params, { timeoutMs: this.config.requestTimeoutMs }),
    })
    /** @type {Set<string>} sessions whose next turn must not resume their thread */
    this.freshSessions = new Set()
    /** @type {Map<string, number>} */
    this.contextWindows = new Map()
    /** @type {Map<string, string>} threadId → rollout path */
    this.rolloutPaths = new Map()
    /** @type {Set<string>} threads condensed since their last turn */
    this.compactedThreads = new Set()
  }

  // ---------------------------------------------------------------- catalog

  /**
   * Describe the single provider route.
   * @param {string} provider registered route key.
   * @returns {{ id: string, name: string }} display metadata.
   */
  providerInfo(provider) {
    return { id: provider, name: this.config.displayName ?? 'Codex (App Server)' }
  }

  /**
   * A single Codex turn is not idempotent, so the adapter never asks for a retry.
   * @returns {Record<string, unknown>} the resolved retry policy.
   */
  providerRetryPolicy() {
    return Object.freeze({
      mode: 'normal',
      maxRetries: 0,
      retryableCodes: Object.freeze([]),
      initialDelayMs: 500,
      maxDelayMs: 10_000,
      jitterRatio: 0.1,
    })
  }

  /**
   * DSH's token meter calls this on every measurement, so it must exist: without
   * it no Codex session can be measured, and none is ever compacted.
   * @returns {undefined} Codex publishes no image prices; DSH uses its own estimate.
   */
  imageRequestPricing() {
    return undefined
  }

  /**
   * Codex takes images as they are, so the target is the image's own size.
   * @param {string} _provider registered route key.
   * @param {string} _model exact model id.
   * @param {{ width: number, height: number, bytes: number }} image normalized image reference.
   */
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
  }

  /**
   * List the models the picker offers.
   * @param {string} provider registered route key.
   * @returns {Promise<any[]>} DSH catalog entries.
   */
  async listModels(provider) {
    return (await this.catalog.offered()).map(({ id, name, description, inputModalities }) => ({
      provider,
      id,
      name,
      ...description === undefined ? {} : { description },
      inputModalities,
    }))
  }

  /** Every model Codex reports, including those curated out of the picker. */
  async discoverModels() {
    return (await this.catalog.candidates()).map(({ id, name }) => {
      const contextWindow = this.contextWindows.get(id)
      return { id, name, ...contextWindow === undefined ? {} : { contextWindow } }
    })
  }

  /**
   * Resolve exact metadata for one model id.
   * @param {string} provider registered route key.
   * @param {string} model exact model id.
   * @returns {Promise<Record<string, unknown>>} DSH model metadata.
   */
  async resolveModel(provider, model) {
    const entry = await this.catalog.find(model)
    const contextWindow = this.contextWindows.get(model) ?? entry?.contextWindow
      ?? await cachedContextWindow(this.config.codexHome, model) ?? this.config.defaultContextWindow
    return {
      provider,
      id: model,
      name: entry?.name ?? model,
      ...entry?.description === undefined ? {} : { description: entry.description },
      inputModalities: entry?.inputModalities ?? ['text'],
      context: { contextWindow },
      ...this.config.maxOutputTokens > 0 ? { defaultMaxTokens: this.config.maxOutputTokens } : {},
      ...entry?.efforts?.length > 0 ? {
        reasoning: { efforts: entry.efforts, ...entry.defaultEffort === undefined ? {} : { defaultEffort: entry.defaultEffort } },
      } : {},
    }
  }

  /** Make the session's next turn start a new thread seeded with its history. */
  startFresh(sessionId) {
    this.freshSessions.add(sessionId)
  }

  /**
   * Bind model metadata and the eventual stream to one adapter generation.
   * @param {string} provider registered route key.
   * @param {string} model exact model id.
   * @returns {Promise<{ model: Record<string, unknown>, stream: (options: any) => AsyncIterable<any> }>} prepared call.
   */
  async prepareCall(provider, model) {
    return {
      model: await this.resolveModel(provider, model),
      stream: options => this.stream(options),
    }
  }

  /** The follower of a thread's subagents and background commands. */
  mirrorFor(server, threadId) {
    const existing = this.mirrors.get(threadId)
    if (existing?.server === server) return existing
    const mirror = createThreadMirror({
      server,
      threadId,
      host: this.host,
      logger: this.logger,
      recordUsage: (session, record) => this.sessionLog.append(session, USAGE_RECORD, record),
      onRetire: () => { if (this.mirrors.get(threadId) === mirror) this.mirrors.delete(threadId) },
    })
    this.mirrors.set(threadId, mirror)
    return mirror
  }

  // ----------------------------------------------------------------- stream

  /**
   * Stream one Codex turn as DSH chunks.
   * @param {any} options fully assembled DSH request.
   * @returns {AsyncGenerator<any>} the chunk stream.
   */
  async * stream(options) {
    const signal = options.signal
    const model = options.model
    const session = this.resolveSession(options.sessionId)

    if (options.purpose === 'compaction' && this.boundThread(session) !== undefined) {
      yield* this.streamCompaction(options, { session, model, signal })
      return
    }

    // Auxiliary calls (session-title generation, …) must
    // not touch the conversation's Codex thread. They run on a throwaway
    // ephemeral thread that Codex never persists.
    if (options.purpose !== undefined || options.sessionId === undefined) {
      yield* this.streamEphemeral(options, { model, signal })
      return
    }

    const cwd = this.workspaceFor(session)
    const server = await this.supervisor.acquire(signal)

    const descriptor = this.describeSession(session) ?? undefined
    const sandboxMode = effectiveSandboxMode(descriptor, this.config.sandboxMode)
    const approvalPolicy = effectiveApprovalPolicy(descriptor, this.config.approvalPolicy)

    if (process.env.DSH_CODEX_APP_DEBUG === '1') {
      const line = `[codex-app] request projection: ${describeMessages(options.messages ?? [])}`
      this.logger?.warn?.(line)
      if (process.env.DSH_CODEX_APP_DEBUG_FILE !== undefined) {
        try {
          appendFileSync(process.env.DSH_CODEX_APP_DEBUG_FILE, `${line}\n`)
        } catch {
          // Diagnostics only: never fail a model call over a log file.
        }
      }
    }
    const sandbox = sandboxPolicyFor(sandboxMode, cwd, { networkAccess: this.config.networkAccess !== false })
    const askForApproval = askForApprovalFor(approvalPolicy)
    const dynamicTools = typeof this.executeTool === 'function'
      ? selectBridgeTools(options.tools, this.config)
      : []
    const allowedTools = new Set(dynamicTools.map(tool => tool.name))
    const lazyToolPool = typeof this.executeTool === 'function' && this.config.bridgeTools === 'lazy'
      ? buildLazyToolPool(options.tools, this.config)
      : undefined

    const resolved = await this.ensureThread(server, {
      session,
      cwd,
      model,
      sandboxMode,
      askForApproval,
      dynamicTools,
      developerInstructions: agentInstructions(options.messages ?? []),
      signal,
    })
    const { threadId, rolloutPath } = resolved
    this.compactedThreads.delete(threadId)

    this.sessionLog.writeThread(session, {
      sessionId: String(session?.id ?? options.sessionId ?? ''),
      threadId,
      cwd,
      model,
      ...rolloutPath === undefined ? {} : { rolloutPath },
      ...resolved.lastTurnId === undefined ? {} : { lastTurnId: resolved.lastTurnId },
      createdAt: Date.now(),
    })

    const agent = this.resolveAgent(options.sessionId)
    const offRequest = server.onServerRequest(request => this.handleServerRequest(request, {
      session,
      agent,
      approvalPolicy,
      threadId,
      allowedTools,
      lazyToolPool,
      signal,
    }))

    try {
      yield* this.runTurn(server, {
        threadId,
        cwd,
        model,
        sandbox,
        askForApproval,
        input: await this.turnInput(options.messages, { fresh: resolved.fresh, threadId, signal }),
        session,
        agent,
        signal,
        reasoningEffort: options.reasoningEffort,
      })
    } finally {
      offRequest()
    }
  }

  /**
   * Run one auxiliary one-shot call on a throwaway Codex thread.
   *
   * Session-title generation and similar calls must never append to the
   * conversation's thread (they would show up as user turns in the desktop app)
   * and must never write a binding. Codex's `ephemeral: true` thread is exactly
   * that: a thread that is not persisted under `$CODEX_HOME/sessions`.
   * @param {any} options fully assembled DSH request.
   * @param {{ model: string, signal: AbortSignal | undefined }} context model and cancellation.
   * @returns {AsyncGenerator<any>} chunk stream.
   */
  async * streamEphemeral(options, context) {
    const { model, signal } = context
    const server = await this.supervisor.acquire(signal)
    const cwd = this.config.cwd ?? this.userCwd() ?? process.cwd()
    const started = await server.request('thread/start', {
      cwd,
      model,
      ephemeral: true,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      ...typeof options.system === 'string' && options.system.length > 0 ? { developerInstructions: options.system } : {},
    }, { signal, timeoutMs: this.config.requestTimeoutMs })
    const threadId = started?.thread?.id
    if (typeof threadId !== 'string' || threadId.length === 0) {
      throw new CodexLlmError('codex app-server returned no ephemeral thread id', CODES.CODEX_PROTOCOL)
    }
    const offRequest = server.onServerRequest(request => this.handleServerRequest(request, {
      session: undefined,
      agent: undefined,
      approvalPolicy: 'never',
      threadId,
      signal,
    }))
    try {
      yield* this.runTurn(server, {
        threadId,
        cwd,
        model,
        sandbox: sandboxPolicyFor('read-only', cwd),
        askForApproval: 'never',
        input: await this.turnInput(options.messages, { fresh: true, keepUnsourced: true, signal }),
        session: undefined,
        agent: undefined,
        signal,
        reasoningEffort: options.reasoningEffort,
      })
    } finally {
      offRequest()
      try {
        await server.request('thread/delete', { threadId }, { timeoutMs: 10_000 })
      } catch {
        // Best effort: an ephemeral thread leaves no persisted rollout anyway.
      }
    }
  }

  /** Build this turn's input with the host's attachment readers. */
  turnInput(messages, options) {
    return buildTurnInput(messages ?? [], { ...options, readImage: this.readImage, describeFile: this.describeFile, logger: this.logger })
  }

  /** The thread this session continues on, unless `/codex-fresh` asked for a new one. */
  boundThread(session) {
    return this.freshSessions.has(session?.id) ? undefined : this.sessionLog.readThread(session)
  }

  /**
   * Condense the session's own Codex thread and answer DSH with a recap.
   * DSH may ask again before the next turn; the thread is condensed only once.
   * @returns {AsyncGenerator<any>} chunk stream.
   */
  async * streamCompaction(options, { session, model, signal }) {
    const binding = this.boundThread(session)
    const { threadId } = binding
    let usage
    if (!this.compactedThreads.has(threadId)) {
      const server = await this.supervisor.acquire(signal)
      const descriptor = this.describeSession(session) ?? undefined
      const developerInstructions = agentInstructions(options.messages ?? [])
      await server.request('thread/resume', {
        threadId,
        cwd: this.workspaceFor(session),
        model,
        approvalPolicy: askForApprovalFor(effectiveApprovalPolicy(descriptor, this.config.approvalPolicy)),
        sandbox: effectiveSandboxMode(descriptor, this.config.sandboxMode),
        excludeTurns: true,
        ...developerInstructions === undefined ? {} : { developerInstructions },
      }, { signal, timeoutMs: this.config.requestTimeoutMs })
      usage = await this.compactThread(server, threadId, signal)
      this.compactedThreads.add(threadId)
      this.logger?.info?.(`[codex-app] thread ${threadId} condensed by Codex`)
    }
    // DSH appends its summarization directive as the last message; it is not part of the conversation.
    const conversation = conversationOf(options.messages ?? [], false).filter(message => message.source !== undefined)
    const text = recap(conversation, { threadId, rolloutPath: binding.rolloutPath, complete: heldByThread(conversation, threadId) })
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    if (usage !== undefined) yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  /** Run Codex's own compaction on a loaded thread and wait for it to finish. */
  async compactThread(server, threadId, signal) {
    const channel = createThreadChannel(server, threadId)
    let turnId
    let usage
    let compacted = false
    try {
      await server.request('thread/compact/start', { threadId }, { signal, timeoutMs: this.config.requestTimeoutMs })
      while (true) {
        const next = await withAbort(channel.next(), signal)
        if (next?.kind === 'abort') {
          if (turnId !== undefined) await server.request('turn/interrupt', { threadId, turnId }, { timeoutMs: 5000 }).catch(() => {})
          throw new CodexLlmError('codex compaction aborted', CODES.ABORTED)
        }
        if (next?.kind === 'closed') throw new CodexLlmError('codex app-server closed during compaction', CODES.STREAM_CLOSED, { cause: next.error })
        const params = next.params ?? {}
        if (next.method === 'turn/started') turnId = params.turn?.id
        else if (next.method === 'thread/tokenUsage/updated') usage = mapTokenUsage(params.tokenUsage).usage ?? usage
        else if (next.method === 'item/completed' && params.item?.type === 'contextCompaction') compacted = true
        else if (next.method === 'turn/completed') {
          if (params.turn?.status === 'completed' && compacted) return usage
          throw new CodexLlmError(`codex did not condense thread ${threadId}: ${params.turn?.error?.message ?? params.turn?.status}`, CODES.COMPACTION)
        }
      }
    } finally {
      channel.close()
    }
  }

  /** Resolve the absolute workspace a Codex thread runs in. */
  workspaceFor(session) {
    const headerCwd = session?.header?.cwd
    if (typeof headerCwd === 'string' && headerCwd.length > 0) return headerCwd
    const configured = this.config.cwd
    if (typeof configured === 'string' && configured.length > 0) return configured
    const userCwd = this.userCwd()
    if (typeof userCwd === 'string' && userCwd.length > 0) return userCwd
    return process.cwd()
  }

  /**
   * Return this session's Codex thread, resuming the bound one when possible.
   * @returns {Promise<{ threadId: string, rolloutPath: string | undefined, lastTurnId: string | undefined, fresh: boolean }>}
   */
  async ensureThread(server, context) {
    const { session, cwd, model, sandboxMode, askForApproval, dynamicTools, developerInstructions, signal } = context
    const instructions = developerInstructions === undefined ? {} : { developerInstructions }
    const binding = this.boundThread(session)
    if (binding !== undefined) {
      try {
        const resumed = await server.request('thread/resume', {
          threadId: binding.threadId,
          cwd,
          model,
          approvalPolicy: askForApproval,
          sandbox: sandboxMode,
          // Loading a long history into the reply is slow and nothing reads it.
          excludeTurns: true,
          ...instructions,
        }, { signal, timeoutMs: this.config.requestTimeoutMs })
        const threadId = typeof resumed?.thread?.id === 'string' && resumed.thread.id.length > 0
          ? resumed.thread.id
          : binding.threadId
        const rolloutPath = stripLongPathPrefix(resumed?.thread?.path) ?? binding.rolloutPath
        if (rolloutPath !== undefined) this.rolloutPaths.set(threadId, rolloutPath)
        this.logger?.debug?.(`[codex-app] resumed thread ${threadId}`)
        return { threadId, rolloutPath, lastTurnId: binding.lastTurnId, fresh: false }
      } catch (error) {
        // Only a thread Codex no longer has is replaced. Any other failure keeps
        // the binding, so a retry returns to the same thread and its warm cache.
        if (signal?.aborted || !/no rollout found|thread not found/i.test(errorMessage(error))) throw error
        this.logger?.warn?.(`[codex-app] thread/resume failed for ${binding.threadId}: ${errorMessage(error)}; starting a new thread`)
      }
    }
    const started = await server.request('thread/start', {
      cwd,
      model,
      approvalPolicy: askForApproval,
      sandbox: sandboxMode,
      ...Array.isArray(dynamicTools) && dynamicTools.length > 0 ? { dynamicTools } : {},
      ...instructions,
    }, { signal, timeoutMs: this.config.requestTimeoutMs })
    const threadId = started?.thread?.id
    if (typeof threadId !== 'string' || threadId.length === 0) {
      throw new CodexLlmError('codex app-server returned no thread id', CODES.CODEX_PROTOCOL)
    }
    const rolloutPath = stripLongPathPrefix(started?.thread?.path)
    if (rolloutPath !== undefined) this.rolloutPaths.set(threadId, rolloutPath)
    this.logger?.debug?.(`[codex-app] started thread ${threadId} (${rolloutPath ?? 'no rollout path'})`)
    this.freshSessions.delete(session?.id)
    return { threadId, rolloutPath, lastTurnId: undefined, fresh: true }
  }

  /**
   * Drive one Codex turn and project its notifications onto DSH chunks.
   * @returns {AsyncGenerator<any>} chunk stream.
   */
  async * runTurn(server, context) {
    const { threadId, cwd, model, sandbox, askForApproval, input, session, agent, signal, reasoningEffort } = context
    const channel = createThreadChannel(server, threadId)
    /** @type {Map<string, { index: number, type: 'text' | 'reasoning', text: string, itemId: string }>} */
    const openBlocks = new Map()
    let nextIndex = 0
    let turnId
    let usage
    let terminal
    let aborted = false
    /** @type {Map<string, string>} itemId → phase of an agent message */
    const agentMessagePhases = new Map()
    /** @type {Set<string>} itemIds that produced at least one delta */
    const streamedItems = new Set()
    const cards = createTurnCards({ session, model, logger: this.logger })
    let lastContextWindow = lastRequestContextWindow(session)
    let detachSteering = async () => {}
    const mirror = session === undefined ? undefined : this.mirrorFor(server, threadId)
    mirror?.begin({ session, model })

    try {
      let startResponse
      try {
        startResponse = await server.request('turn/start', {
          threadId,
          input,
          cwd,
          model,
          approvalPolicy: askForApproval,
          sandboxPolicy: sandbox,
          ...reasoningEffort === undefined ? {} : { effort: reasoningEffort },
        }, { signal, timeoutMs: this.config.requestTimeoutMs })
      } catch (error) {
        if (signal?.aborted) throw new CodexLlmError('codex turn aborted before start', CODES.ABORTED, { cause: error })
        throw new CodexLlmError(`codex turn/start failed: ${errorMessage(error)}`, CODES.TRANSPORT, { cause: error })
      }
      if (typeof startResponse?.turn?.id === 'string') turnId = startResponse.turn.id
      if (turnId !== undefined) mirror?.ownTurn(turnId)
      this.sessionLog.append(session, TURN_RECORD_TYPE, {
        threadId,
        turnId: turnId ?? 'unknown',
        phase: 'started',
        status: 'inProgress',
        model,
        ...reasoningEffort === undefined ? {} : { effort: String(reasoningEffort) },
      })

      detachSteering = attachSteering({
        on: this.onHostEvent,
        agent,
        session,
        logger: this.logger,
        steer: async message => server.request('turn/steer', {
          threadId,
          expectedTurnId: turnId,
          input: await toUserInput([message], { readImage: this.readImage, describeFile: this.describeFile, signal, logger: this.logger }),
        }, { signal, timeoutMs: 10_000 }),
      })

      while (true) {
        const next = await withAbort(channel.next(), signal)
        if (next?.kind === 'abort') { aborted = true; break }
        if (next?.kind === 'closed') {
          throw new CodexLlmError(
            `codex app-server closed during the turn: ${errorMessage(next.error)}`,
            CODES.STREAM_CLOSED,
            { cause: next.error },
          )
        }
        const params = next.params ?? {}
        if (params.threadId !== undefined && params.threadId !== threadId) continue
        const notificationTurnId = typeof params.turnId === 'string' ? params.turnId : undefined
        if (turnId === undefined) {
          if (next.method === 'turn/started' && typeof params.turn?.id === 'string') turnId = params.turn.id
          else if (notificationTurnId !== undefined) turnId = notificationTurnId
        }
        if (notificationTurnId !== undefined && turnId !== undefined && notificationTurnId !== turnId) continue

        switch (next.method) {
          case 'item/started': {
            const item = params.item
            if (item?.type === 'agentMessage' && typeof item.id === 'string') {
              agentMessagePhases.set(item.id, typeof item.phase === 'string' ? item.phase : '')
            }
            this.recordItem(session, threadId, params.turnId ?? turnId, 'started', item)
            cards.started(item)
            break
          }
          case 'item/agentMessage/delta': {
            const itemId = String(params.itemId ?? '')
            streamedItems.add(itemId)
            const phase = agentMessagePhases.get(itemId) ?? ''
            const block = ensureBlock(openBlocks, () => nextIndex++, itemId, phase === 'commentary' ? 'reasoning' : 'text')
            block.text += String(params.delta ?? '')
            yield block.type === 'text'
              ? { type: 'text-delta', index: block.index, text: String(params.delta ?? '') }
              : { type: 'reasoning-delta', index: block.index, text: String(params.delta ?? '') }
            break
          }
          case 'item/reasoning/textDelta':
          case 'item/reasoning/summaryTextDelta': {
            const itemId = String(params.itemId ?? 'reasoning')
            streamedItems.add(itemId)
            const block = ensureBlock(openBlocks, () => nextIndex++, itemId, 'reasoning')
            block.text += String(params.delta ?? '')
            yield { type: 'reasoning-delta', index: block.index, text: String(params.delta ?? '') }
            break
          }
          case 'item/completed': {
            const item = params.item
            if (item?.type === 'agentMessage' && typeof item.id === 'string') {
              if (!streamedItems.has(item.id) && typeof item.text === 'string' && item.text.length > 0) {
                const phase = typeof item.phase === 'string' ? item.phase : agentMessagePhases.get(item.id) ?? ''
                const block = ensureBlock(openBlocks, () => nextIndex++, item.id, phase === 'commentary' ? 'reasoning' : 'text')
                block.text += item.text
                yield block.type === 'text'
                  ? { type: 'text-delta', index: block.index, text: item.text }
                  : { type: 'reasoning-delta', index: block.index, text: item.text }
              }
              const block = openBlocks.get(item.id)
              if (block !== undefined) {
                yield { type: 'block-end', index: block.index, block: { type: block.type, text: block.text } }
                openBlocks.delete(item.id)
              }
            }
            this.recordItem(session, threadId, params.turnId ?? turnId, 'completed', item)
            cards.completed(item)
            break
          }
          case 'thread/tokenUsage/updated': {
            const mapped = mapTokenUsage(params.tokenUsage)
            mirror?.addUsage(params.tokenUsage)
            if (mapped.usage !== undefined) {
              usage = mapped.usage
              cards.setUsage(usage)
            }
            if (mapped.contextWindow !== undefined) {
              this.contextWindows.set(model, mapped.contextWindow)
              if (mapped.contextWindow !== lastContextWindow && typeof session?.append === 'function') {
                lastContextWindow = mapped.contextWindow
                try {
                  session.append('request/context', {
                    provider: CodexAppAdapter.provider,
                    model,
                    contextWindow: mapped.contextWindow,
                  })
                } catch (error) {
                  this.logger?.debug?.(`[codex-app] context window not recorded: ${errorMessage(error)}`)
                }
              }
            }
            break
          }
          case 'turn/diff/updated': {
            this.sessionLog.append(session, ITEM_RECORD_TYPE, {
              threadId,
              turnId: params.turnId ?? turnId ?? 'unknown',
              itemId: `diff:${params.turnId ?? turnId ?? 'unknown'}`,
              phase: 'completed',
              kind: 'turnDiff',
              title: 'Cumulative file diff',
              detail: typeof params.diff === 'string' ? params.diff.slice(0, this.config.recordLimitBytes) : '',
            })
            break
          }
          case 'turn/plan/updated': {
            cards.plan(params.plan)
            this.sessionLog.append(session, ITEM_RECORD_TYPE, {
              threadId,
              turnId: params.turnId ?? turnId ?? 'unknown',
              itemId: `plan:${params.turnId ?? turnId ?? 'unknown'}`,
              phase: 'completed',
              kind: 'plan',
              title: 'Execution plan',
              detail: safeJson(params.plan, this.config.recordLimitBytes),
            })
            break
          }
          case 'turn/completed': {
            terminal = params.turn
            break
          }
          default:
            break
        }
        if (terminal !== undefined) break
      }
    } finally {
      channel.close()
      cards.closeAll(await mirror?.end())
      await detachSteering()
    }

    for (const block of openBlocks.values()) {
      yield { type: 'block-end', index: block.index, block: { type: block.type, text: block.text } }
    }
    openBlocks.clear()
    if (usage !== undefined) yield { type: 'usage', usage }

    if (aborted || signal?.aborted) {
      if (turnId !== undefined) {
        try {
          await server.request('turn/interrupt', { threadId, turnId }, { timeoutMs: 5000 })
        } catch (error) {
          this.logger?.debug?.(`[codex-app] turn/interrupt failed: ${errorMessage(error)}`)
        }
      }
      this.sessionLog.append(session, TURN_RECORD_TYPE, {
        threadId,
        turnId: turnId ?? 'unknown',
        phase: 'completed',
        status: 'interrupted',
        model,
      })
      yield {
        type: 'finish',
        reason: { kind: 'aborted', failure: { code: CODES.ABORTED, message: 'Codex turn interrupted by the caller' } },
        ...turnId === undefined ? {} : { replayState: { response: { turnId, status: 'interrupted' } } },
      }
      return
    }

    if (terminal === undefined) {
      throw new CodexLlmError('codex stream ended without turn/completed', CODES.CODEX_PROTOCOL)
    }
    const status = typeof terminal.status === 'string' ? terminal.status : 'failed'
    const errorText = terminal.error === null || terminal.error === undefined ? undefined : safeJson(terminal.error, 2048)
    this.sessionLog.append(session, TURN_RECORD_TYPE, {
      threadId,
      turnId: turnId ?? terminal.id ?? 'unknown',
      phase: 'completed',
      status,
      model,
      ...terminal.durationMs === null || terminal.durationMs === undefined ? {} : { durationMs: terminal.durationMs },
      ...errorText === undefined ? {} : { error: errorText },
    })

    if (status === 'completed') {
      yield {
        type: 'finish',
        reason: { kind: 'stop' },
        replayState: { response: { turnId: turnId ?? terminal.id, status } },
      }
      return
    }
    if (status === 'interrupted') {
      yield {
        type: 'finish',
        reason: { kind: 'aborted', failure: { code: CODES.ABORTED, message: 'Codex turn interrupted' } },
        replayState: { response: { turnId: turnId ?? terminal.id, status } },
      }
      return
    }
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: failureOf(terminal.error, status),
      },
      replayState: { response: { turnId: turnId ?? terminal.id, status } },
    }
  }

  /**
   * Record one non-message Codex activity item as a session plugin record.
   * @param {any} session live DSH session.
   * @param {string} threadId Codex thread id.
   * @param {string | undefined} turnId Codex turn id.
   * @param {'started' | 'completed'} phase item lifecycle phase.
   * @param {any} item raw `ThreadItem`.
   */
  recordItem(session, threadId, turnId, phase, item) {
    if (item === null || typeof item !== 'object') return
    const type = item.type
    if (type !== 'commandExecution' && type !== 'fileChange' && type !== 'mcpToolCall' && type !== 'dynamicToolCall' && type !== 'plan' && type !== 'reasoning' && type !== 'contextCompaction') return
    const detail = type === 'commandExecution'
      ? [typeof item.command === 'string' ? item.command : '', typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : ''].filter(Boolean).join('\n')
      : type === 'fileChange'
        ? safeJson(item.changes, this.config.recordLimitBytes)
        : type === 'reasoning'
          ? [...(item.summary ?? []), ...(item.content ?? [])].join('\n')
          : type === 'contextCompaction'
            ? 'Codex compacted the thread context.'
            : safeJson(item, this.config.recordLimitBytes)
    this.sessionLog.append(session, ITEM_RECORD_TYPE, {
      threadId,
      turnId: turnId ?? 'unknown',
      itemId: typeof item.id === 'string' ? item.id : `${type}:${phase}`,
      phase,
      kind: type,
      ...typeof item.status === 'string' ? { status: item.status } : {},
      title: itemTitle(type, item),
      detail: detail.slice(0, this.config.recordLimitBytes),
    })
  }

  // -------------------------------------------------------------- approvals

  /**
   * Answer one server-initiated request.
   *
   * Approval requests follow the session's DSH permission mode: `read-only`
   * declines every escalation, `never` never asks a human, and `ask` forwards
   * the question to DSH's approval seam and maps its outcome back.
   * @param {{ id: number | string, method: string, params: any }} request server request.
   * @param {object} context turn context.
   * @returns {Promise<unknown>} the response payload.
   */
  async handleServerRequest(request, context) {
    const { method, params } = request
    if (typeof params?.threadId === 'string' && typeof context?.threadId === 'string' && params.threadId !== context.threadId
      && this.mirrors.get(context.threadId)?.owns(params.threadId) !== true) {
      return undefined
    }
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        return { decision: await this.decideApproval(method, params, context) }
      case 'item/permissions/requestApproval':
        return { permissions: { fileSystem: null, network: null }, scope: 'turn' }
      case 'item/tool/requestUserInput':
        return { answers: await this.answerQuestions(params, context) }
      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null, _meta: null }
      case 'item/tool/call':
        return await this.runDynamicToolCall(params, context)
      case 'currentTime/read':
        return { currentTimeAt: Math.floor(Date.now() / 1000) }
      case 'account/chatgptAuthTokens/refresh':
      case 'attestation/generate':
        return { __rpcError: `dsh-codex-app-provider does not implement "${method}"`, code: -32601 }
      default:
        return { __rpcError: `dsh-codex-app-provider does not handle server request "${method}"`, code: -32601 }
    }
  }

  /** Ask the user Codex's questions through DSH; unanswered ones are left out. */
  async answerQuestions(params, { agent, signal }) {
    // DSH stores answers in the session log, so secrets must not go through it.
    const questions = (params?.questions ?? []).filter(question => question.isSecret !== true)
    if (questions.length === 0 || agent === undefined || this.askQuestions === undefined) return {}
    try {
      const reply = await this.askQuestions({
        agent,
        signal,
        questions: questions.map(({ id, header, question, options }) => ({
          id,
          header: header || 'Question',
          question,
          options: (options ?? []).map(({ label, description }) => ({ label, description: description || label })),
          multiSelect: false,
        })),
      })
      return Object.fromEntries((reply?.answers ?? []).map(({ id, selected, custom }) => [id, { answers: [...selected ?? [], ...custom ? [custom] : []] }]))
    } catch (error) {
      this.logger?.warn?.(`[codex-app] question not answered: ${errorMessage(error)}`)
      return {}
    }
  }

  /**
   * Decide one approval request under the session's permission mode.
   * @param {string} method approval method name.
   * @param {any} params approval payload.
   * @param {object} context turn context.
   * @returns {Promise<'accept' | 'decline' | 'cancel'>} the Codex decision.
   */
  async decideApproval(method, params, context) {
    const { session, agent, approvalPolicy, threadId, signal } = context
    const sandboxMode = effectiveSandboxMode(this.describeSession(session), this.config.sandboxMode)
    const reason = typeof params?.reason === 'string' ? params.reason : undefined
    const toolName = method === 'item/fileChange/requestApproval' ? 'codex:fileChange' : 'codex:commandExecution'
    const base = {
      threadId,
      ...typeof params?.turnId === 'string' ? { turnId: params.turnId } : {},
      requestId: String(params?.itemId ?? params?.callId ?? ''),
      kind: method,
      summary: summarizeApproval(method, params, this.config.recordLimitBytes),
    }
    this.sessionLog.append(session, 'plugin:codex-app/approval', { ...base, phase: 'requested', summary: base.summary })

    if (sandboxMode === 'read-only') {
      this.sessionLog.append(session, 'plugin:codex-app/approval', { ...base, phase: 'resolved', decision: 'decline' })
      return 'decline'
    }
    if (approvalPolicy === 'never' || this.requestApproval === undefined || agent === undefined) {
      const decision = approvalPolicy === 'never' ? 'accept' : 'decline'
      this.sessionLog.append(session, 'plugin:codex-app/approval', { ...base, phase: 'resolved', decision })
      return decision
    }
    try {
      const outcome = await this.requestApproval({ agent, toolName, reason, signal })
      const decision = decisionFromOutcome(outcome)
      this.sessionLog.append(session, 'plugin:codex-app/approval', { ...base, phase: 'resolved', decision })
      return decision
    } catch (error) {
      this.logger?.warn?.(`[codex-app] approval routing failed: ${errorMessage(error)}`)
      this.sessionLog.append(session, 'plugin:codex-app/approval', { ...base, phase: 'resolved', decision: 'decline' })
      return 'decline'
    }
  }

  /**
   * Execute one Codex `item/tool/call` callback inside DSH's tool runtime.
   * Always returns a `DynamicToolCallResponse` rather than throwing over RPC.
   * @param {any} params `DynamicToolCallParams` payload.
   * @param {object} context turn context.
   */
  async runDynamicToolCall(params, context) {
    const name = typeof params?.tool === 'string' ? params.tool : ''
    if (!name) return formatDynamicToolError('Missing tool name')
    if (typeof this.executeTool !== 'function') {
      return formatDynamicToolError(`DSH tool bridge is unavailable for "${name}"`)
    }
    const callId = typeof params?.callId === 'string' && params.callId.length > 0
      ? params.callId
      : `codex-${Date.now()}`

    if (context?.lazyToolPool instanceof Map) {
      if (name === LAZY_SEARCH_TOOL) {
        return handleLazyToolSearch(context.lazyToolPool, params?.arguments)
      }
      if (name === LAZY_CALL_TOOL) {
        const outer = normalizeToolArguments(params?.arguments)
        if (!outer.ok) return formatDynamicToolError(outer.error)
        const payload = outer.value && typeof outer.value === 'object' ? outer.value : {}
        const target = typeof payload.name === 'string' ? payload.name : ''
        if (!target || !context.lazyToolPool.has(target)) {
          return formatDynamicToolError(`Tool "${target || '(missing)'}" is not bridged for this session`)
        }
        return await this.executeBridgedTool(callId, target, payload.arguments, context)
      }
    }

    if (!(context?.allowedTools instanceof Set) || !context.allowedTools.has(name)) {
      return formatDynamicToolError(`Tool "${name}" is not bridged for this session`)
    }
    return await this.executeBridgedTool(callId, name, params?.arguments, context)
  }

  /**
   * Invoke one allowlisted DSH tool and convert its result to Codex content.
   * @param {string} callId tool call identifier.
   * @param {string} name exact DSH tool name.
   * @param {unknown} rawArgs arguments payload.
   * @param {object} context turn context.
   */
  async executeBridgedTool(callId, name, rawArgs, context) {
    if (context?.agent === undefined) {
      return formatDynamicToolError(`No DSH agent bound to execute "${name}"`)
    }
    const parsed = normalizeToolArguments(rawArgs)
    if (!parsed.ok) return formatDynamicToolError(parsed.error)
    try {
      const result = await this.executeTool({
        callId,
        name,
        argumentsJson: parsed.json,
        agent: context.agent,
        signal: context.signal,
      })
      return await toDynamicToolContent(result, {
        readImage: this.readImage,
        signal: context.signal,
        logger: this.logger,
      })
    } catch (error) {
      return formatDynamicToolError(errorMessage(error))
    }
  }
}

/** Ensure one open text/reasoning block keyed by Codex item id. */
function ensureBlock(openBlocks, nextIndex, itemId, type) {
  let block = openBlocks.get(itemId)
  if (block === undefined) {
    block = { index: nextIndex(), type, text: '', itemId }
    openBlocks.set(itemId, block)
  }
  return block
}

/** Render a human-readable title for one Codex item kind. */
function itemTitle(type, item) {
  switch (type) {
    case 'commandExecution': return typeof item.command === 'string' ? item.command.slice(0, 160) : 'Command execution'
    case 'fileChange': return 'File change'
    case 'mcpToolCall': return typeof item.name === 'string' ? `MCP ${item.name}` : 'MCP tool call'
    case 'dynamicToolCall': return typeof item.tool === 'string' ? `Tool ${item.tool}` : 'DSH tool call'
    case 'plan': return 'Plan'
    case 'reasoning': return 'Reasoning'
    case 'contextCompaction': return 'Context compaction'
    default: return type
  }
}

/** Read the newest `request/context` denominator recorded in a session. */
function lastRequestContextWindow(session) {
  try {
    const event = session?.snapshotEvents?.()?.findLast(entry => entry?.type === 'request/context')
    return typeof event?.data?.contextWindow === 'number' ? event.data.contextWindow : undefined
  } catch {
    return undefined
  }
}

/** Compact one approval payload for the durable record. */
function summarizeApproval(method, params, limit) {
  if (method === 'item/commandExecution/requestApproval') {
    const command = typeof params?.command === 'string' ? params.command : undefined
    return command ?? safeJson(params, limit)
  }
  if (method === 'item/fileChange/requestApproval') {
    const paths = params?.fileChanges !== null && typeof params?.fileChanges === 'object'
      ? Object.keys(params.fileChanges)
      : []
    return paths.length > 0 ? paths.join(', ') : safeJson(params, limit)
  }
  return safeJson(params, limit)
}

/** Serialize to bounded JSON without throwing on cycles. */
function safeJson(value, limit) {
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? text.slice(0, limit) : ''
  } catch {
    return ''
  }
}

/** Render an error's message without letting hostile coercion escape. */
function errorMessage(error) {
  if (error === undefined || error === null) return 'unknown error'
  try {
    return error instanceof Error ? error.message : String(error)
  } catch {
    return 'unrenderable error'
  }
}

/** Compact one-line description of a request's message projection, for diagnostics. */
function describeMessages(messages) {
  return messages.map((message, index) => {
    const source = message.source ?? {}
    const text = (message.content ?? [])
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join(' ')
      .replace(/\s+/gu, ' ')
      .slice(0, 60)
    return `${index}:${message.role}/${source.kind ?? '-'}${source.form === undefined ? '' : `/${source.form}`}="${text}"`
  }).join(' | ')
}
