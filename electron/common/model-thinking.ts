import type { TaskExecutionEvent } from '../../src/shared/types'
import { redactModelTraceText } from './redact'

export const MODEL_THINKING_LANGUAGE_PROMPT =
  '如果模型会输出可展示的思考过程、推理摘要或进度说明，请用简体中文撰写。没有这些输出时正常执行任务并回复。'

/** Use the completed message so credentials split across stream chunks can be redacted together. */
export function projectModelThinking(event: TaskExecutionEvent): TaskExecutionEvent | null {
  if (event.type !== 'message_end' || !event.data || typeof event.data !== 'object' || !('message' in event.data)) return null
  const message = event.data.message
  if (!message || typeof message !== 'object' || !('role' in message) || message.role !== 'assistant' ||
      !('content' in message) || !Array.isArray(message.content)) return null

  const blocks = message.content as unknown[]
  const text = blocks.flatMap(block => {
    if (!block || typeof block !== 'object' || !('type' in block) || block.type !== 'thinking' ||
        ('redacted' in block && block.redacted === true) || !('thinking' in block) || typeof block.thinking !== 'string') return []
    return [redactModelTraceText(block.thinking).trim()]
  }).filter(Boolean).join('\n\n').slice(0, 8_192)
  return text ? { ...event, type: 'model_thinking', data: { text } } : null
}
