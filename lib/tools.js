/**
 * Bridge helpers mapping DSH tool definitions and results onto Codex
 * App Server's `dynamicTools` / `item/tool/call` protocol.
 *
 * Pure module (zero host imports) so it can be unit-tested standalone.
 *
 * @module dsh-codex-app-provider/tools
 */

/**
 * DSH core tools omitted in `bridgeTools: 'plugins'` mode because Codex
 * already provides native equivalents or DSH owns them internally.
 * Subagent tools stay bridged so Codex can delegate to other DSH routes, and
 * goal tools so it can finish a DSH goal; Codex has no twin for either.
 */
export const DSH_CORE_TOOLS = Object.freeze([
  'ask_user_question',
  'bash', 'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'read_image',
  'present', 'skill', 'todo_write', 'web_search', 'web_fetch',
  'working_directory', 'workflow', 'plugin_manager',
  'job_list', 'job_output', 'job_kill',
  'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
])

/** Core tools without a Codex twin; listing them lazily costs no prompt tokens. */
const LAZY_CORE_TOOLS = ['skill', 'present', 'job_list', 'job_output', 'job_kill', 'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view']

/** Meta-tool names exposed when `bridgeTools` is `'lazy'`. */
export const LAZY_SEARCH_TOOL = 'dsh_tool_search'
export const LAZY_CALL_TOOL = 'dsh_tool_call'

/** Compact meta-tools (~155 tokens total) replacing full plugin/MCP schemas. */
export const LAZY_META_TOOLS = Object.freeze([
  Object.freeze({
    name: LAZY_SEARCH_TOOL,
    description: 'List DSH plugin/MCP tools (compact) or pass exact name for full schema.',
    inputSchema: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        query: Object.freeze({ type: 'string', description: 'Substring filter on name or description.' }),
        prefix: Object.freeze({ type: 'string', description: 'Tool name prefix filter.' }),
        name: Object.freeze({ type: 'string', description: 'Exact tool name to return full schema.' }),
        limit: Object.freeze({ type: 'integer', description: 'Max matches (default 25, max 100).' }),
      }),
    }),
  }),
  Object.freeze({
    name: LAZY_CALL_TOOL,
    description: 'Call a DSH plugin/MCP tool found via dsh_tool_search.',
    inputSchema: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        name: Object.freeze({ type: 'string', description: 'Exact DSH tool name.' }),
        arguments: Object.freeze({ type: 'object', description: 'Tool arguments object.' }),
      }),
      required: Object.freeze(['name']),
    }),
  }),
])

const LAZY_META_SET = new Set([LAZY_SEARCH_TOOL, LAZY_CALL_TOOL])

const CORE_SET = new Set(DSH_CORE_TOOLS)
const DATA_URL_PATTERN = /^data:([^;,]+);base64,(.+)$/isu

function matchesPattern(name, pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) return false
  return pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern
}

/** Codex's serde deserializer requires `inputSchema` to be a JSON Schema object. */
function normalizeInputSchema(parameters) {
  if (parameters !== null && typeof parameters === 'object' && !Array.isArray(parameters)) {
    return parameters
  }
  return { type: 'object', properties: {} }
}

/**
 * Filter DSH tool definitions and convert them to Codex `DynamicToolSpec` items.
 * @param {readonly any[] | undefined} tools tool schemas passed in `stream(options)`.
 * @param {{ bridgeTools?: 'plugins' | 'all' | 'none' | 'lazy', bridgeToolNames?: readonly string[], denyBridgeTools?: readonly string[] }} [config]
 * @returns {Array<{ name: string, description: string, inputSchema: Record<string, unknown> }>}
 */
export function selectBridgeTools(tools, config = {}) {
  const mode = config.bridgeTools ?? 'lazy'
  if (mode === 'none' || !Array.isArray(tools) || tools.length === 0) return []
  const forceInclude = new Set(Array.isArray(config.bridgeToolNames) ? config.bridgeToolNames : [])
  const deny = Array.isArray(config.denyBridgeTools) ? config.denyBridgeTools : []

  if (mode === 'lazy') {
    const eager = []
    for (const tool of tools) {
      const name = tool?.name
      if (typeof name !== 'string' || name.length === 0 || LAZY_META_SET.has(name)) continue
      if (!forceInclude.has(name)) continue
      if (deny.some(pattern => matchesPattern(name, pattern))) continue
      eager.push({
        name,
        description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema: normalizeInputSchema(tool.parameters),
      })
    }
    return [...LAZY_META_TOOLS, ...eager]
  }

  const specs = []
  for (const tool of tools) {
    const name = tool?.name
    if (typeof name !== 'string' || name.length === 0) continue
    if (deny.some(pattern => matchesPattern(name, pattern))) continue
    if (mode === 'plugins' && CORE_SET.has(name) && !forceInclude.has(name)) continue
    specs.push({
      name,
      description: typeof tool.description === 'string' ? tool.description : '',
      inputSchema: normalizeInputSchema(tool.parameters),
    })
  }
  return specs
}

/**
 * Build the lookup map of tools callable through `dsh_tool_search` / `dsh_tool_call`.
 * @param {readonly any[] | undefined} tools tool schemas passed in `stream(options)`.
 * @param {{ bridgeToolNames?: readonly string[], denyBridgeTools?: readonly string[] }} [config]
 * @returns {Map<string, { name: string, description: string, inputSchema: Record<string, unknown> }>}
 */
export function buildLazyToolPool(tools, config = {}) {
  const pool = new Map()
  const specs = selectBridgeTools(tools, {
    ...config,
    bridgeTools: 'plugins',
    bridgeToolNames: [...LAZY_CORE_TOOLS, ...config.bridgeToolNames ?? []],
  })
  for (const spec of specs) {
    if (LAZY_META_SET.has(spec.name)) continue
    pool.set(spec.name, spec)
  }
  return pool
}

function summarizeDescription(text, limit = 100) {
  const line = String(text ?? '').replace(/\s+/gu, ' ').trim()
  if (line.length <= limit) return line
  return `${line.slice(0, limit - 1)}…`
}

/**
 * Execute `dsh_tool_search` against the current turn's lazy tool pool.
 * @param {Map<string, { name: string, description: string, inputSchema: Record<string, unknown> }>} pool
 * @param {unknown} rawArgs
 * @returns {{ success: boolean, contentItems: Array<{ type: 'inputText', text: string }> }}
 */
export function handleLazyToolSearch(pool, rawArgs) {
  const parsed = normalizeToolArguments(rawArgs)
  if (!parsed.ok) return formatDynamicToolError(parsed.error)
  const args = parsed.value && typeof parsed.value === 'object' ? parsed.value : {}

  if (typeof args.name === 'string' && args.name.length > 0) {
    const exact = pool.get(args.name)
    if (exact === undefined) {
      return formatDynamicToolError(`Tool "${args.name}" is not available`)
    }
    return {
      success: true,
      contentItems: [{ type: 'inputText', text: JSON.stringify(exact) }],
    }
  }

  const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
  const prefix = typeof args.prefix === 'string' ? args.prefix.trim() : ''
  const rawLimit = Number.isInteger(args.limit) ? args.limit : 25
  const limit = Math.max(1, Math.min(100, rawLimit))

  const matches = []
  for (const spec of pool.values()) {
    if (prefix.length > 0 && !spec.name.startsWith(prefix)) continue
    if (query.length > 0) {
      const haystack = `${spec.name}\n${spec.description}`.toLowerCase()
      if (!haystack.includes(query)) continue
    }
    matches.push(spec)
  }

  if (matches.length === 0) {
    return { success: true, contentItems: [{ type: 'inputText', text: 'No matching DSH tools.' }] }
  }

  const shown = matches.slice(0, limit)
  const lines = shown.map(spec => {
    const summary = summarizeDescription(spec.description)
    return summary.length > 0 ? `${spec.name} — ${summary}` : spec.name
  })
  if (matches.length > shown.length) {
    lines.push(`...and ${matches.length - shown.length} more; narrow with query or prefix.`)
  }
  return { success: true, contentItems: [{ type: 'inputText', text: lines.join('\n') }] }
}

/**
 * Normalize `item/tool/call` arguments into a JSON string for `tools.execute()`.
 * @param {unknown} raw raw arguments payload from Codex.
 * @returns {{ ok: true, json: string, value: unknown } | { ok: false, error: string }}
 */
export function normalizeToolArguments(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, json: '{}', value: {} }
  }
  if (typeof raw === 'string') {
    try {
      const value = JSON.parse(raw)
      return { ok: true, json: raw, value }
    } catch (error) {
      return { ok: false, error: `Invalid JSON tool arguments: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
  try {
    return { ok: true, json: JSON.stringify(raw), value: raw }
  } catch (error) {
    return { ok: false, error: `Unserializable tool arguments: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** Build a standardized error `DynamicToolCallResponse`. */
export function formatDynamicToolError(message) {
  const text = String(message ?? 'Tool execution failed')
  return {
    success: false,
    contentItems: [{ type: 'inputText', text: text.startsWith('Error: ') ? text : `Error: ${text}` }],
  }
}

function imagePlaceholder(block) {
  const id = block?.attachment?.id ?? block?.id ?? 'unknown'
  return `[image attachment omitted: ${String(id)}]`
}

/** Read one DSH image block as a `data:` URL, or undefined when it is unreadable. */
export async function resolveImageDataUrl(block, { readImage, signal, logger } = {}) {
  const direct = typeof block?.dataUrl === 'string'
    ? block.dataUrl
    : typeof block?.attachment?.dataUrl === 'string'
      ? block.attachment.dataUrl
      : undefined
  if (direct && DATA_URL_PATTERN.test(direct.trim())) return direct.trim()

  const ref = block?.attachment
  if (ref && typeof readImage === 'function') {
    try {
      const stored = await readImage(ref, signal)
      const bytes = stored?.data
      if (bytes !== undefined && bytes !== null) {
        const base64 = Buffer.from(bytes).toString('base64')
        const mediaType = stored?.ref?.mediaType ?? ref?.mediaType ?? 'image/png'
        if (base64.length > 0) return `data:${mediaType};base64,${base64}`
      }
    } catch (error) {
      logger?.warn?.(`[codex-app] failed to read image attachment: ${String(error)}`)
    }
  }
  return undefined
}

/**
 * Convert a DSH tool execution result into Codex's `DynamicToolCallResponse`.
 * @param {any} result DSH `tools.execute()` result entry.
 * @param {{ readImage?: (ref: any, signal?: AbortSignal) => Promise<any>, signal?: AbortSignal, logger?: any }} [options]
 * @returns {Promise<{ success: boolean, contentItems: Array<{ type: 'inputText', text: string } | { type: 'inputImage', imageUrl: string }> }>}
 */
export async function toDynamicToolContent(result, options = {}) {
  const contentItems = []
  const blocks = result?.content
  if (!Array.isArray(blocks)) {
    const text = typeof blocks === 'string' ? blocks : JSON.stringify(blocks ?? '')
    if (text.length > 0) contentItems.push({ type: 'inputText', text })
  } else {
    for (const block of blocks) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        if (block.text.length > 0) contentItems.push({ type: 'inputText', text: block.text })
        continue
      }
      if (block?.type === 'image') {
        const imageUrl = await resolveImageDataUrl(block, options)
        if (imageUrl !== undefined) {
          contentItems.push({ type: 'inputImage', imageUrl })
        } else {
          contentItems.push({ type: 'inputText', text: imagePlaceholder(block) })
        }
        continue
      }
      contentItems.push({ type: 'inputText', text: JSON.stringify(block) })
    }
  }

  if (contentItems.length === 0) {
    contentItems.push({ type: 'inputText', text: '(no output)' })
  }

  const isError = result?.isError === true
  if (isError) {
    const firstText = contentItems.find(item => item.type === 'inputText')
    if (firstText && !firstText.text.startsWith('Error: ')) {
      firstText.text = `Error: ${firstText.text}`
    } else if (!firstText) {
      contentItems.unshift({ type: 'inputText', text: 'Error: tool failed' })
    }
  }

  return { success: !isError, contentItems }
}
