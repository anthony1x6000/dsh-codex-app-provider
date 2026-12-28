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
 * Subagent / cross-agent tools stay bridged so Codex can delegate to other
 * DSH routes.
 */
export const DSH_CORE_TOOLS = Object.freeze([
  'ask_user_question',
  'bash', 'read', 'write', 'edit', 'glob', 'grep', 'read_image',
  'present', 'skill', 'todo_write', 'web_search', 'web_fetch',
  'working_directory', 'workflow', 'plugin_manager',
  'job_list', 'job_output', 'job_kill',
  'create_goal', 'get_goal', 'update_goal',
  'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
])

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
 * @param {{ bridgeTools?: 'plugins' | 'all' | 'none', bridgeToolNames?: readonly string[], denyBridgeTools?: readonly string[] }} [config]
 * @returns {Array<{ name: string, description: string, inputSchema: Record<string, unknown> }>}
 */
export function selectBridgeTools(tools, config = {}) {
  const mode = config.bridgeTools ?? 'plugins'
  if (mode === 'none' || !Array.isArray(tools) || tools.length === 0) return []
  const forceInclude = new Set(Array.isArray(config.bridgeToolNames) ? config.bridgeToolNames : [])
  const deny = Array.isArray(config.denyBridgeTools) ? config.denyBridgeTools : []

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

async function resolveImageDataUrl(block, { readImage, signal, logger } = {}) {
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
