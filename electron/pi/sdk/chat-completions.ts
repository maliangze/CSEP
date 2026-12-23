import type { PiMessage } from './pi-coding-agent-adapter'

const MAX_TOOL_CALL_ID_LENGTH = 64
const SAFE_TOOL_CALL_ID = /^[A-Za-z0-9_-]{1,64}$/
const ALLOWED_ROLES = new Set(['system', 'user', 'assistant', 'tool'])

function normalizeToolCallId(rawId: string, usedIds: Set<string>, nextCounter: () => number): string {
  const base = rawId.includes('|') ? rawId.slice(0, rawId.indexOf('|')) : rawId
  if (SAFE_TOOL_CALL_ID.test(base) && !usedIds.has(base)) {
    usedIds.add(base)
    return base
  }
  let candidate: string
  do { candidate = `csep_chat_${nextCounter()}` } while (usedIds.has(candidate))
  usedIds.add(candidate)
  return candidate
}

/**
 * Prepare a request copy of conversation history for OpenAI Chat Completions:
 * - Preserves native openai-completions reasoning_content blocks for the same model.
 * - Strips foreign thinking/reasoning signatures and thoughtSignature metadata so SEP's
 *   strict ChatCompletionMessageSchema never rejects unknown keys.
 * - Normalizes foreign Responses pipe IDs (`call_x|fc_x`) or oversized tool call IDs and
 *   keeps assistant toolCall / toolResult IDs strictly paired.
 */
export function prepareChatCompletionsHistory(
  messages: readonly PiMessage[],
  model: { id: string; provider: string },
): PiMessage[] {
  const usedIds = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const native = message.api === 'openai-completions' && message.provider === model.provider && message.model === model.id
    if (!native) continue
    for (const part of message.content) {
      if (part.type === 'toolCall' && part.id.length <= MAX_TOOL_CALL_ID_LENGTH && !part.id.includes('|')) {
        usedIds.add(part.id)
      }
    }
  }

  const mappedIds = new Map<string, string>()
  let nextId = 0
  const nextCounter = () => ++nextId

  return messages.map(message => {
    if (message.role === 'toolResult') {
      const id = mappedIds.get(message.toolCallId)
      return id ? { ...message, toolCallId: id } : message
    }
    if (message.role !== 'assistant') return message

    const native = message.api === 'openai-completions' && message.provider === model.provider && message.model === model.id
    const nextContent: typeof message.content = []
    for (const part of message.content) {
      if (part.type === 'thinking') {
        // SEP ChatCompletionMessageSchema only permits `reasoning_content`; Pi writes assistantMsg[thinkingSignature].
        if (!native) continue
        const sig = part.thinkingSignature
        if (sig && sig !== 'reasoning_content') continue
        nextContent.push(sig ? part : { ...part, thinkingSignature: 'reasoning_content' })
        continue
      }
      if (part.type !== 'toolCall') {
        nextContent.push(part)
        continue
      }

      const sanitizedPart = 'thoughtSignature' in part && part.thoughtSignature !== undefined
        ? { ...part, thoughtSignature: undefined }
        : part

      if (native && !part.id.includes('|') && part.id.length <= MAX_TOOL_CALL_ID_LENGTH) {
        mappedIds.delete(part.id)
        nextContent.push(sanitizedPart)
        continue
      }
      const id = normalizeToolCallId(part.id, usedIds, nextCounter)
      mappedIds.set(part.id, id)
      nextContent.push({ ...sanitizedPart, id })
    }

    return {
      ...message,
      api: 'openai-completions' as const,
      model: model.id,
      content: nextContent,
    }
  })
}

function flattenTextContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') {
      if (item) parts.push(item)
    } else if (item && typeof item === 'object' && 'text' in item && typeof item.text === 'string') {
      if (item.text) parts.push(item.text)
    }
  }
  return parts.join('\n')
}

function sanitizeUserContentParts(content: unknown[]): unknown[] {
  const parts: unknown[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const part = item as Record<string, unknown>
    if (part.type === 'text' && typeof part.text === 'string') {
      parts.push({ type: 'text', text: part.text })
    } else if (part.type === 'image_url' && part.image_url && typeof part.image_url === 'object') {
      const img = part.image_url as Record<string, unknown>
      if (typeof img.url === 'string' && img.url) {
        parts.push({
          type: 'image_url',
          image_url: {
            url: img.url,
            ...(typeof img.detail === 'string' && ['auto', 'low', 'high'].includes(img.detail) ? { detail: img.detail } : {}),
          },
        })
      }
    }
  }
  return parts
}

function sanitizeToolDefinition(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const item = raw as Record<string, unknown>
  const fn = item.type === 'function' && item.function && typeof item.function === 'object'
    ? item.function as Record<string, unknown>
    : typeof item.name === 'string'
      ? item
      : undefined
  if (!fn || typeof fn.name !== 'string' || !fn.name.trim()) return undefined
  return {
    type: 'function',
    function: {
      name: fn.name,
      ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
      ...(fn.parameters && typeof fn.parameters === 'object' ? { parameters: fn.parameters } : {}),
      ...(typeof fn.strict === 'boolean' ? { strict: fn.strict } : {}),
    },
  }
}

export function chatCompletionsSubmissionTool(tool: {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: false,
    },
  }
}

/**
 * Normalize a Chat Completions request body into the strict schema accepted by SEP's
 * `POST /api/gateway/v1/chat/completions` (`ChatCompletionRequestSchema.strict()`).
 */
export function normalizeChatCompletionsPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || !('messages' in payload) || !Array.isArray(payload.messages)) {
    throw new Error('Invalid Chat Completions request')
  }
  const source = payload as Record<string, unknown>
  const normalizedMessages: Record<string, unknown>[] = []
  const pendingCalls = new Set<string>()
  let hasToolMessages = false

  for (const raw of source.messages as unknown[]) {
    if (!raw || typeof raw !== 'object') continue
    const msg = raw as Record<string, unknown>
    const rawRole = typeof msg.role === 'string' ? msg.role : ''
    const role = rawRole === 'developer' ? 'system' : rawRole
    if (!ALLOWED_ROLES.has(role)) continue

    if (role === 'assistant') {
      pendingCalls.clear()
      const seenInTurn = new Set<string>()
      const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
      const toolCalls: Record<string, unknown>[] = []
      for (const call of rawCalls) {
        if (!call || typeof call !== 'object') continue
        const c = call as Record<string, unknown>
        const fn = c.function && typeof c.function === 'object' ? c.function as Record<string, unknown> : undefined
        if (typeof c.id !== 'string' || !c.id || !fn || typeof fn.name !== 'string' || !fn.name) continue
        if (seenInTurn.has(c.id)) continue
        seenInTurn.add(c.id)
        pendingCalls.add(c.id)
        toolCalls.push({
          id: c.id,
          type: 'function',
          function: {
            name: fn.name,
            arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
          },
        })
      }

      const contentText = typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? flattenTextContent(msg.content)
          : null

      if (contentText == null && toolCalls.length === 0) continue

      const out: Record<string, unknown> = { role: 'assistant' }
      if (contentText !== null && (contentText.length > 0 || toolCalls.length === 0)) {
        out.content = contentText
      }
      if (toolCalls.length > 0) {
        out.tool_calls = toolCalls
        hasToolMessages = true
      }
      if (typeof msg.reasoning_content === 'string') {
        out.reasoning_content = msg.reasoning_content
      }
      normalizedMessages.push(out)
      continue
    }

    if (role === 'tool') {
      const toolCallId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : ''
      if (!toolCallId || !pendingCalls.delete(toolCallId)) continue
      hasToolMessages = true
      const text = typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? flattenTextContent(msg.content)
          : ''
      normalizedMessages.push({
        role: 'tool',
        tool_call_id: toolCallId,
        content: text || '(no tool output)',
        ...(typeof msg.name === 'string' && msg.name.trim() ? { name: msg.name.trim() } : {}),
      })
      continue
    }

    // system or user
    pendingCalls.clear()
    if (role === 'system') {
      const text = typeof msg.content === 'string' ? msg.content : flattenTextContent(msg.content)
      if (!text) continue
      normalizedMessages.push({ role: 'system', content: text })
      continue
    }

    // user
    if (Array.isArray(msg.content)) {
      const parts = sanitizeUserContentParts(msg.content)
      if (parts.length === 0) continue
      normalizedMessages.push({ role: 'user', content: parts })
    } else {
      const text = typeof msg.content === 'string' ? msg.content : ''
      if (!text) continue
      normalizedMessages.push({ role: 'user', content: text })
    }
  }

  const out: Record<string, unknown> = {
    model: source.model,
    messages: normalizedMessages,
    ...(typeof source.stream === 'boolean' ? { stream: source.stream } : {}),
    ...(typeof source.temperature === 'number' ? { temperature: source.temperature } : {}),
  }

  if (source.stream_options && typeof source.stream_options === 'object') {
    const so = source.stream_options as Record<string, unknown>
    if (typeof so.include_usage === 'boolean') {
      out.stream_options = { include_usage: so.include_usage }
    }
  }

  if (Array.isArray(source.tools)) {
    const tools = source.tools
      .map(sanitizeToolDefinition)
      .filter((item): item is Record<string, unknown> => item !== undefined)
    if (tools.length > 0 || hasToolMessages) {
      out.tools = tools
    }
  }

  if (typeof source.tool_choice === 'string' && ['none', 'auto', 'required'].includes(source.tool_choice)) {
    out.tool_choice = source.tool_choice
  } else if (source.tool_choice && typeof source.tool_choice === 'object') {
    const tc = source.tool_choice as Record<string, unknown>
    const fn = tc.function && typeof tc.function === 'object' ? tc.function as Record<string, unknown> : undefined
    if (tc.type === 'function' && fn && typeof fn.name === 'string' && fn.name.trim()) {
      out.tool_choice = { type: 'function', function: { name: fn.name } }
    }
  }

  if (typeof source.parallel_tool_calls === 'boolean') {
    out.parallel_tool_calls = source.parallel_tool_calls
  }

  if (source.thinking && typeof source.thinking === 'object') {
    const t = source.thinking as Record<string, unknown>
    if (t.type === 'enabled' || t.type === 'disabled') {
      out.thinking = { type: t.type }
    }
  }

  if (typeof source.reasoning_effort === 'string' && source.reasoning_effort.trim()) {
    out.reasoning_effort = source.reasoning_effort.trim().slice(0, 64)
  }

  return out
}
