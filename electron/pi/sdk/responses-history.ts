import type { PiAssistantMessageEvent as AssistantMessageEvent } from './pi-coding-agent-adapter'
import type { ApiDiagnostic } from '../../../src/shared/api-diagnostic'
import { validateResponsesInput } from './responses-call-id'

export function rejectedHistory(diagnostic: ApiDiagnostic): boolean {
  if (diagnostic.retryable === false || diagnostic.headers?.['x-should-retry'] === 'false') return false
  if (![200, 400, 404, 422, 502, 503].includes(diagnostic.httpStatus ?? 0)) return false
  if (diagnostic.computeStatus && ![400, 404, 422].includes(diagnostic.computeStatus)) return false
  const reason = String(diagnostic.code ?? '') + ' ' + (diagnostic.message ?? '')
  return /会话上下文引用已失效|\b(?:invalid_encrypted_content|previous_response_not_found)\b|supplied input item IDs require persisted-item lookup|encrypted content .{0,120}could not be verified|\bitem ['"](?:rs|msg|fc)_[^'"]+['"] not found/i.test(reason)
}

function replayable(item: Record<string, unknown>): boolean {
  return item.type === 'message' || item.type === 'function_call' || item.type === 'function_call_output'
}

/** Opaque provider IDs are legal. Only discard unusable optional IDs on self-contained items. */
export function normalizeHistoryIds(input: unknown): unknown {
  if (!Array.isArray(input)) return input
  return input.map(item => {
    if (!item || typeof item !== 'object' || !('id' in item) || !replayable(item)) return item
    if (typeof item.id === 'string' && item.id.trim() && !/^(?:undefined|null|fc_|msg_)$/.test(item.id)) return item
    const copy = { ...item }
    delete copy.id
    return copy
  })
}

interface HistoryRecovery {
  payload: Record<string, unknown>
  originalRequestId: string
  removedReasoning: number
  removedIds: number
}

/** Only rewrite a rejected request copy. An opaque reference cannot be replayed without its content. */
export function rebuildHistory(wire: unknown, originalRequestId: string): HistoryRecovery | undefined {
  if (!wire || typeof wire !== 'object' || !('input' in wire) || !Array.isArray(wire.input)) return
  const input: Record<string, unknown>[] = []
  let removedReasoning = 0
  let removedIds = 0
  for (const value of wire.input) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    const item = value as Record<string, unknown>
    if (item.type === 'item_reference') return
    if (item.type === 'reasoning') {
      removedReasoning++
      continue
    }
    if ('id' in item && replayable(item)) {
      const copy = { ...item }
      delete copy.id
      input.push(copy)
      removedIds++
    } else input.push(item)
  }
  if (!input.length || !(removedIds || removedReasoning)) return
  validateResponsesInput(input)
  return { payload: { ...wire, input }, originalRequestId, removedReasoning, removedIds }
}

interface Attempt {
  recovery?: HistoryRecovery
  onResponseEvent: () => void
  recover: (wire: unknown, requestId: string) => boolean
}

/** Pi emits start before parsing SSE. Expose just one start and one terminal event to the agent. */
export async function* withHistoryRecovery(
  open: (attempt: Attempt) => Promise<AsyncIterable<AssistantMessageEvent>>,
  signal?: AbortSignal,
): AsyncGenerator<AssistantMessageEvent> {
  let started = false
  let received = false
  let recovery: HistoryRecovery | undefined
  const source = await open({
    onResponseEvent: () => { received = true },
    recover: (wire, requestId) => {
      if (received || signal?.aborted) return false
      recovery = rebuildHistory(wire, requestId)
      return !!recovery
    },
  })
  for await (const event of source) {
    if (event.type === 'error' && event.reason === 'error' && recovery && !received && !signal?.aborted) {
      const retry = await open({ recovery, onResponseEvent: () => {}, recover: () => false })
      for await (const next of retry) {
        if (!started || next.type !== 'start') yield next
      }
      return
    }
    if (event.type === 'start') started = true
    else received = true
    yield event
  }
}
