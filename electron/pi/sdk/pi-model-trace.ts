import type { PiAssistantMessage as AssistantMessage, PiAssistantMessageEvent as AssistantMessageEvent } from './pi-coding-agent-adapter'
import type { ModelTraceRecorder } from '../../domain/model-trace'
import { isSensitiveModelTraceKey, redactModelTraceText } from '../../common/redact'
import { logger } from '../../common/logger'
import { RUN_PYTHON_TOOL } from '../../../src/shared/python-tool'

const roles: Record<string, string> = { system: '系统消息', developer: '开发者消息', user: '用户消息', assistant: '助手消息', tool: '工具返回' }
export function readableTraceValue(value: unknown): string {
  if (typeof value === 'string') return redactModelTraceText(value)
  return JSON.stringify(value, function (this: Record<string, unknown>, key, item: unknown) {
    if (isSensitiveModelTraceKey(key) || key === 'encrypted_content' || key === 'thinkingSignature' ||
        (key === 'signature' && this.type === 'thinking')) return '[redacted]'
    if ((key === 'image_url' || key === 'url') && typeof item === 'string' && /^data:/i.test(item.trimStart())) return '[image data omitted]'
    if ((key === 'arguments' || key === 'input') && this.name === RUN_PYTHON_TOOL) return '[Python source omitted]'
    if (key === 'data' && typeof item === 'string' && (['image', 'base64', 'redacted_thinking', 'reasoning.encrypted'].includes(String(this.type)) ||
        typeof this.mimeType === 'string')) return `[binary data omitted: ${item.length} characters]`
    return typeof item === 'string' ? redactModelTraceText(item) : item
  }, 2) ?? String(value)
}

export function modelPayloadText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return readableTraceValue(payload)
  const { messages: legacyMessages, input, tools, ...settings } = payload as Record<string, unknown>
  const messages = input ?? legacyMessages
  const sections = [`请求配置\n${readableTraceValue(settings)}`]
  const pythonCalls = new Set<string>()
  const knownTools = new Map<string, string>()
  if (Array.isArray(messages)) for (const [index, item] of messages.entries()) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'function_call') {
      if (typeof item.call_id === 'string' && typeof item.name === 'string') knownTools.set(item.call_id, item.name)
      sections.push(`工具调用 · ${index + 1}\n${readableTraceValue(item)}`)
      continue
    }
    if (item.type === 'function_call_output') {
      const name = knownTools.get(item.call_id)
      const output = name === undefined ? '[Unattributed tool output omitted]'
        : name === RUN_PYTHON_TOOL ? '[Python output omitted]' : readableTraceValue(item.output)
      sections.push(`工具返回 · ${index + 1}\n${readableTraceValue(item.call_id)}\n${output}`)
      continue
    }
    if (item.type === 'reasoning') {
      sections.push(`推理记录 · ${index + 1}\n${readableTraceValue(item.summary ?? [])}`)
      continue
    }
    const { content, role, ...metadata } = item as Record<string, unknown>
    if (Array.isArray(metadata.tool_calls)) for (const call of metadata.tool_calls) {
      if (call?.function?.name === RUN_PYTHON_TOOL && typeof call.id === 'string') pythonCalls.add(call.id)
    }
    const body = role === 'tool' && typeof metadata.tool_call_id === 'string' && pythonCalls.has(metadata.tool_call_id)
      ? '[Python output omitted]'
      : Array.isArray(content) ? content.map(part => {
        if (part?.type === 'tool_use' && typeof part.id === 'string' && typeof part.name === 'string') knownTools.set(part.id, part.name)
        if (part?.type === 'tool_result') {
          const name = knownTools.get(part.tool_use_id)
          if (name === undefined) return '[Unattributed tool output omitted]'
          if (name === RUN_PYTHON_TOOL) return '[Python output omitted]'
        }
        return ['text', 'input_text', 'output_text'].includes(part?.type) ? readableTraceValue(part.text) : readableTraceValue(part)
      }).join('\n\n') : readableTraceValue(content)
    sections.push(`消息 ${index + 1} · ${roles[String(role)] ?? String(role)}\n${readableTraceValue(metadata)}\n\n${body}`)
  }
  if (Array.isArray(tools)) sections.push(`工具定义（${tools.length} 项）\n${readableTraceValue(tools)}`)
  return sections.join('\n\n')
}

export interface StreamTimings {
  firstEventMs?: number
  firstThinkingMs?: number
  firstTextMs?: number
}

/** Disk writes are observational: they never block, throw into, or consume the provider stream. */
export async function* traceModelStream(
  source: AsyncIterable<AssistantMessageEvent>,
  record: ModelTraceRecorder,
  onComplete: (message: AssistantMessage, timings: StreamTimings) => Promise<void>,
  startedAt: number | (() => number) = Date.now(),
  onProgress?: (timings: StreamTimings) => void,
): AsyncGenerator<AssistantMessageEvent> {
  const parts = new Map<number, { kind: 'thinking' | 'output' | 'tool'; text: string; writtenAt: number }>()
  const timings: StreamTimings = {}
  let settled = false
  let failed = false
  const reportError = (): void => {
    if (failed) return
    failed = true
    logger.child('model-trace').warn('model trace write failed', { reason: '响应明细记录失败；业务请求继续运行' })
  }
  const save = (entry: Parameters<ModelTraceRecorder>[0]): void => {
    try { void record(entry).catch(reportError) } catch { reportError() }
  }
  const flush = (index: number): void => {
    const part = parts.get(index)!
    save({ phase: '', kind: part.kind, streamId: String(index), replace: true, text: part.text })
    part.writtenAt = Date.now()
  }
  try {
    for await (const event of source) {
      let changed = false
      const elapsed = Date.now() - (typeof startedAt === 'function' ? startedAt() : startedAt)
      if (timings.firstEventMs === undefined) { timings.firstEventMs = elapsed; changed = true }
      if (event.type === 'text_delta' || event.type === 'thinking_delta' || event.type === 'toolcall_delta') {
        if (event.type === 'text_delta' && timings.firstTextMs === undefined) { timings.firstTextMs = elapsed; changed = true }
        if (event.type === 'thinking_delta' && timings.firstThinkingMs === undefined) { timings.firstThinkingMs = elapsed; changed = true }
        const part = parts.get(event.contentIndex) ?? { kind: event.type === 'text_delta' ? 'output' : event.type === 'thinking_delta' ? 'thinking' : 'tool', text: '', writtenAt: 0 }
        const call = event.type === 'toolcall_delta' ? event.partial.content[event.contentIndex] : undefined
        part.text += event.type !== 'toolcall_delta' || (call?.type === 'toolCall' && call.name && call.name !== RUN_PYTHON_TOOL) ? event.delta : ''
        parts.set(event.contentIndex, part)
        if (Date.now() - part.writtenAt >= 1000) flush(event.contentIndex)
      } else if (event.type === 'text_end' || event.type === 'thinking_end') {
        if (parts.has(event.contentIndex)) flush(event.contentIndex)
      } else if (event.type === 'toolcall_end') {
        parts.set(event.contentIndex, { kind: 'tool', text: readableTraceValue(event.toolCall), writtenAt: Date.now() })
        flush(event.contentIndex)
      } else if (event.type === 'done' || event.type === 'error') {
        if (changed) { onProgress?.({ ...timings }); changed = false }
        const message = event.type === 'done' ? event.message : event.error
        for (const [index, part] of message.content.entries()) {
          const text = part.type === 'text' ? part.text : part.type === 'thinking' ? part.thinking : readableTraceValue(part)
          const received = parts.get(index)
          const completeText = received && part.type !== 'toolCall' && received.text.startsWith(text) ? received.text : text
          parts.set(index, { kind: part.type === 'text' ? 'output' : part.type === 'thinking' ? 'thinking' : 'tool', text: completeText, writtenAt: Date.now() })
        }
        for (const index of parts.keys()) flush(index)
        try { void onComplete(message, timings).catch(reportError) } catch { reportError() }
        settled = true
      }
      if (changed) onProgress?.({ ...timings })
      yield event
    }
  } finally {
    if (!settled) {
      for (const index of parts.keys()) flush(index)
      save({ phase: '', kind: 'status', text: '流式响应未正常结束；以上仅为已接收内容。', completed: true })
    }
  }
}
