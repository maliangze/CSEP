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
type Slot = { itemId?: string, callId?: string }

export class ResponsesCallError extends Error {}

export interface ResponsesCallObservation {
  stage: 'added' | 'done' | 'terminal' | 'error'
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
  private readonly deferred: Array<() => string> = []
  private pending = 0
  private bytes = 0
  private readonly observations: ResponsesCallObservation[] = []

  constructor(private readonly limit: number) {}

  getObservations(): readonly ResponsesCallObservation[] {
    return this.observations
  }

  private observe(index: unknown, value: unknown, terminal = false, stage: 'added' | 'done' | 'terminal' = terminal ? 'terminal' : 'done'): Slot | undefined {
    const parsed = functionCall.safeParse(value)
    if (!parsed.success) {
      if (value && typeof value === 'object' && 'type' in value && value.type === 'function_call')
        throw new ResponsesCallError('模型返回的工具调用格式异常，无法核对 call_id。')
      return
    }
    const { id, call_id } = parsed.data
    const callIdState = callId.safeParse(call_id).success ? 'present' : call_id === undefined ? 'missing' : 'invalid'
    this.observations.push({ stage, outputIndex: typeof index === 'number' ? index : undefined,
      itemId: id ?? undefined, callId: typeof call_id === 'string' ? call_id : undefined, callIdState })
    const knownIndex = id ? this.itemIndexes.get(id) : undefined
    if (terminal && knownIndex !== undefined) index = knownIndex
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0)
      throw new ResponsesCallError('模型未返回有效的 output_index，无法核对 call_id。')
    let slot = this.slots.get(index)
    if (!slot) {
      slot = {}
      this.slots.set(index, slot)
      this.pending++
    }
    if ((id && slot.itemId && id !== slot.itemId) || (knownIndex !== undefined && knownIndex !== index))
      throw new ResponsesCallError(`模型回执 output[${index}] 的条目标识冲突，无法核对 call_id。`)
    if (id) {
      this.itemIndexes.set(id, index)
      slot.itemId = id
    }
    if (callId.safeParse(call_id).success && typeof call_id === 'string') {
      if (slot.callId && slot.callId !== call_id)
        throw new ResponsesCallError(`模型回执 output[${index}] 的 call_id 前后不一致。`)
      if (!slot.callId) {
        if (this.ids.has(call_id)) {
          this.observations[this.observations.length - 1].callIdState = 'duplicate'
          throw new ResponsesCallError(`模型回执 output[${index}] 的 call_id 重复。`)
        }
        this.ids.add(call_id)
        slot.callId = call_id
        this.pending--
      }
    }
    return slot
  }

  accept(type: string, event: Record<string, unknown>, data: string, terminal: boolean, output: unknown): string[] {
    const slot = type === 'response.output_item.added' || type === 'response.output_item.done'
      ? this.observe(event.output_index, event.item, false, type === 'response.output_item.added' ? 'added' : 'done') : undefined
    if (terminal) {
      if (Array.isArray(output)) output.forEach((item, index) => this.observe(index, item, true))
      if (this.pending) throw new ResponsesCallError('模型回执缺少有效的工具调用 call_id，已停止执行。')
    }
    const encode = () => slot && (event.item as Record<string, unknown>).call_id !== slot.callId
      ? JSON.stringify({ ...event, type, item: { ...event.item as object, call_id: slot.callId } }) : data
    if (this.pending) {
      this.bytes += Buffer.byteLength(data)
      if (this.bytes > this.limit) throw new ResponsesCallError('等待模型返回 call_id 时超出缓冲上限。')
      this.deferred.push(encode)
      return []
    }
    if (!this.deferred.length) return [encode()]
    this.bytes = 0
    return [...this.deferred.splice(0).map(frame => frame()), encode()]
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
    if (!id.success) throw new Error(`${label} 缺少有效的 call_id，请检查模型回执和会话历史。`)
    if (item.type === 'function_call') {
      if (calls.has(id.data)) throw new Error(`${label} 的 call_id 重复。`)
      calls.add(id.data)
      pending.set(id.data, index)
    } else if (!pending.delete(id.data)) {
      throw new Error(`${label} 的 call_id ${calls.has(id.data) ? '已返回过工具结果' : '找不到对应的原始工具调用'}。`)
    }
  }
  for (const index of pending.values()) throw new Error(`Responses input[${index}] 的 call_id 缺少对应的工具结果。`)
}
