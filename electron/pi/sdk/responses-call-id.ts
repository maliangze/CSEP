import { createHash } from 'node:crypto'
import { z } from 'zod'

// Pi joins call_id and item.id with a pipe, then splits them when replaying history.
const callId = z.string().min(1).refine(id => id === id.trim() && !/^(undefined|null)$/i.test(id) && !id.includes('|'))

export function callIdTrace(id: string): string {
  return createHash('sha256').update(id).digest('hex').slice(0, 12)
}

export function summarizeResponsesInput(input: unknown): Record<string, unknown> {
  if (!Array.isArray(input)) return { inputKind: typeof input }
  const calls = input.filter(item => item?.type === 'function_call')
  const outputs = input.filter(item => item?.type === 'function_call_output')
  const callIds = calls.map(item => typeof item.call_id === 'string' ? callIdTrace(item.call_id) : 'invalid')
  const outputIds = outputs.map(item => typeof item.call_id === 'string' ? callIdTrace(item.call_id) : 'invalid')
  const callSet = new Set(callIds.filter(id => id !== 'invalid'))
  const outputSet = new Set(outputIds.filter(id => id !== 'invalid'))
  return {
    inputItems: input.length, functionCalls: calls.length, functionCallOutputs: outputs.length,
    callIdTraces: callIds, outputCallIdTraces: outputIds,
    unmatchedCallTraces: callIds.filter(id => !outputSet.has(id)),
    orphanOutputTraces: outputIds.filter(id => !callSet.has(id)),
  }
}

const functionCall = z.object({ type: z.literal('function_call'), id: z.string().nullish(), call_id: z.unknown().optional() })
type Slot = { itemId?: string; callId?: string; streamed?: boolean; recovered?: boolean }

export class ResponsesCallError extends Error {
  constructor(message: string, readonly state: ResponsesCallObservation['callIdState'] = 'invalid',
    readonly outputIndex?: number, readonly itemId?: string, readonly callId?: string) { super(message) }
}

export interface ResponsesCallObservation {
  stage: 'added' | 'done' | 'terminal' | 'skipped' | 'error'
  recovered?: true
  outputIndex?: number
  itemId?: string
  callId?: string
  callIdState: 'present' | 'missing' | 'invalid' | 'conflict' | 'duplicate'
}

/** Pi fixes a tool's ID at its first frame. Delay only from a missing ID until
 * the matching item or terminal response supplies it, keeping event order. */
export class ResponsesCallStream {
  private readonly slots = new Map<number, Slot>()
  private readonly itemIndexes = new Map<string, number>()
  private readonly ids = new Set<string>()
  private readonly deferred: Array<() => string | undefined> = []
  private readonly messages = new Map<number, boolean>()
  private pending = 0
  private bytes = 0
  constructor(private readonly limit: number, private readonly report?: (observation: ResponsesCallObservation) => void) {}

  private observe(index: unknown, value: unknown, stage: 'added' | 'done' | 'terminal'): Slot | undefined {
    const parsed = functionCall.safeParse(value)
    if (!parsed.success) {
      if (value && typeof value === 'object' && 'type' in value && value.type === 'function_call')
        throw new ResponsesCallError('模型返回的工具调用格式异常，无法核对 call_id。')
      return
    }
    const { id, call_id } = parsed.data
    const callIdState = callId.safeParse(call_id).success ? 'present' : call_id === undefined ? 'missing' : 'invalid'
    const knownIndex = id ? this.itemIndexes.get(id) : undefined
    if (stage === 'terminal' && knownIndex !== undefined) index = knownIndex
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0)
      throw new ResponsesCallError('模型未返回有效的 output_index，无法核对 call_id。')
    let slot = this.slots.get(index)
    const wasPending = slot !== undefined && !slot.callId
    if (!slot) {
      slot = {}
      this.slots.set(index, slot)
      this.pending++
    }
    if ((id && slot.itemId && id !== slot.itemId) || (knownIndex !== undefined && knownIndex !== index))
      throw new ResponsesCallError(`模型回执 output[${index}] 的条目标识冲突，无法核对 call_id。`, 'conflict', index, id ?? undefined)
    if (stage !== 'terminal') slot.streamed = true
    if (id) {
      this.itemIndexes.set(id, index)
      slot.itemId = id
    }
    if (callIdState === 'present' && typeof call_id === 'string') {
      if (slot.callId && slot.callId !== call_id)
        throw new ResponsesCallError(`模型回执 output[${index}] 的 call_id 前后不一致。`, 'conflict', index, slot.itemId, call_id)
      if (!slot.callId) {
        if (this.ids.has(call_id)) {
          throw new ResponsesCallError(`模型回执 output[${index}] 的 call_id 重复。`, 'duplicate', index, slot.itemId, call_id)
        }
        this.ids.add(call_id)
        slot.callId = call_id
        this.pending--
      }
    }
    const recovered = !!slot.callId && !slot.recovered && (wasPending || callIdState !== 'present')
    if (recovered) slot.recovered = true
    this.report?.({ stage, outputIndex: index, itemId: slot.itemId, callIdState,
      callId: recovered ? slot.callId : typeof call_id === 'string' ? call_id : undefined,
      ...(recovered ? { recovered: true } : {}) })
    return slot
  }

  private finish(event: Record<string, unknown>, output: unknown, data: string): string {
    const kept: unknown[] = []
    let changed = false
    if (Array.isArray(output)) {
      for (const [index, item] of output.entries()) {
        const slot = this.observe(index, item, 'terminal')
        if (!slot || (slot.callId && slot.callId === item.call_id)) kept.push(item)
        else {
          changed = true
          if (slot.callId) kept.push({ ...item, call_id: slot.callId })
        }
      }
    }
    if (this.pending) {
      let usable = false
      for (const [outputIndex, slot] of this.slots) {
        if (!slot.callId) this.report?.({ stage: 'skipped', outputIndex, itemId: slot.itemId, callIdState: 'missing' })
        else if (slot.streamed) usable = true
      }
      // Pi builds its output from streamed items, not from the terminal array.
      if (!usable && ![...this.messages.values()].some(Boolean)) {
        throw new ResponsesCallError('模型回执缺少有效的 call_id，工具未执行且没有可用正文。', 'missing')
      }
      this.pending = 0
    }
    return changed ? JSON.stringify({ ...event, response: { ...event.response as object, output: kept } }) : data
  }

  accept(type: string, event: Record<string, unknown>, data: string, terminal: boolean, output: unknown): string[] {
    const index = event.output_index
    const itemEvent = type === 'response.output_item.added' || type === 'response.output_item.done'
    const slot = itemEvent ? this.observe(index, event.item, type === 'response.output_item.added' ? 'added' : 'done') : undefined
    const item = event.item as Record<string, unknown> | undefined
    if (typeof index === 'number') {
      if (itemEvent && item?.type === 'message') {
        const visible = type === 'response.output_item.done' && Array.isArray(item.content) && item.content.some(part =>
          (part?.type === 'output_text' && typeof part.text === 'string' && part.text.trim()) ||
          (part?.type === 'refusal' && typeof part.refusal === 'string' && part.refusal.trim()))
        this.messages.set(index, visible)
      } else if ((type === 'response.output_text.delta' || type === 'response.refusal.delta') &&
        this.messages.has(index) && typeof event.delta === 'string' && event.delta.trim()) this.messages.set(index, true)
    }
    if (terminal) data = this.finish(event, output, data)
    const args = type === 'response.function_call_arguments.delta' || type === 'response.function_call_arguments.done'
    const encode = () => {
      if (slot) {
        if (!slot.callId) return undefined
        if (item?.call_id !== slot.callId) return JSON.stringify({ ...event, type, item: { ...item, call_id: slot.callId } })
      }
      if (args) {
        const known = typeof event.item_id === 'string' ? this.itemIndexes.get(event.item_id) : undefined
        if (known !== undefined && index !== undefined && known !== index)
          throw new ResponsesCallError('模型工具参数的条目标识冲突，无法核对 call_id。', 'conflict', known)
        const owner = this.slots.get(typeof index === 'number' ? index : known ?? -1)
        if (!owner?.callId) return undefined
        if (owner.itemId && event.item_id && event.item_id !== owner.itemId)
          throw new ResponsesCallError('模型工具参数的条目标识冲突，无法核对 call_id。', 'conflict', known, owner.itemId)
      }
      return data
    }
    if (this.pending) {
      this.bytes += Buffer.byteLength(data)
      if (this.bytes > this.limit) throw new ResponsesCallError('等待模型返回 call_id 时超出缓冲上限。')
      this.deferred.push(encode)
      return []
    }
    const frame = encode()
    if (!this.deferred.length) return frame === undefined ? [] : [frame]
    this.bytes = 0
    const frames = this.deferred.splice(0).map(read => read())
    frames.push(frame)
    return frames.filter(value => value !== undefined)
  }
}

export class ResponsesInputError extends Error {
  constructor(message: string, readonly code: 'call_id_invalid' | 'call_id_duplicate' | 'call_id_output_unmatched') {
    super(message)
  }
}

export function validateResponsesInput(input: unknown): void {
  if (typeof input === 'string') return
  if (!Array.isArray(input)) throw new Error('Invalid Responses input')
  const calls = new Set<string>()
  const pending = new Map<string, number>()
  for (const [index, item] of input.entries()) {
    if (item?.type !== 'function_call' && item?.type !== 'function_call_output') continue
    const id = callId.safeParse(item.call_id)
    const label = `Responses input[${index}] ${item.type}`
    if (!id.success) throw new ResponsesInputError(`${label} 缺少有效的 call_id，请检查模型回执和会话历史。`, 'call_id_invalid')
    if (item.type === 'function_call') {
      if (calls.has(id.data)) throw new ResponsesInputError(`${label} 的 call_id 重复。`, 'call_id_duplicate')
      calls.add(id.data)
      pending.set(id.data, index)
    } else if (!pending.delete(id.data)) {
      throw new ResponsesInputError(`${label} 的 call_id ${calls.has(id.data) ? '已返回过工具结果' : '找不到对应的原始工具调用'}。`, 'call_id_output_unmatched')
    }
  }
  for (const index of pending.values()) throw new ResponsesInputError(`Responses input[${index}] 的 call_id 缺少对应的工具结果。`, 'call_id_output_unmatched')
}
