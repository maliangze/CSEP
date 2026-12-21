import type { TaskExecutionEvent } from './types'

type ResponseChunk = { text: string; blockId?: string }

/** Keep unclassified text visible until the next assistant response starts. */
export class RunResponseBuffer {
  private readonly text = new Map<string, ResponseChunk[]>()
  private readonly fallback = new Map<string, ResponseChunk[]>()
  private readonly boundaries = new Set<string>()

  append(runId: string, delta: string, blockId?: string): void {
    if (!delta) return
    const chunks = (this.boundaries.delete(runId) ? undefined : this.text.get(runId)) ?? []
    const last = chunks.at(-1)
    if (last && last.blockId === blockId) last.text += delta
    else chunks.push({ text: delta, blockId })
    this.text.set(runId, chunks)
  }

  /** A Responses block can be marked as commentary only after its deltas arrived. */
  removeCommentary(runId: string, blockId: string): void {
    for (const runs of [this.text, this.fallback]) {
      const chunks = runs.get(runId)
      if (!chunks) continue
      const remaining = chunks.filter(chunk => chunk.blockId !== blockId)
      if (remaining.length) runs.set(runId, remaining)
      else runs.delete(runId)
    }
  }

  applyTextEvent(runId: string, event: Pick<TaskExecutionEvent, 'type' | 'data'>): void {
    const data = event.data as { text?: unknown; blockId?: unknown } | null
    const blockId = typeof data?.blockId === 'string' ? data.blockId : undefined
    if (event.type === 'text_delta' && typeof data?.text === 'string') this.append(runId, data.text, blockId)
    else if (event.type === 'model_commentary' && blockId !== undefined) this.removeCommentary(runId, blockId)
  }

  markToolBoundary(runId: string): void {
    const current = this.text.get(runId)
    if (current?.length) this.fallback.set(runId, current)
    this.boundaries.add(runId)
  }
  get(runId: string): string | undefined { return (this.text.get(runId) ?? this.fallback.get(runId))?.map(chunk => chunk.text).join('') }
  keys(): IterableIterator<string> { return new Set([...this.text.keys(), ...this.boundaries]).keys() }
  delete(runId: string): void { this.text.delete(runId); this.fallback.delete(runId); this.boundaries.delete(runId) }
  clear(): void { this.text.clear(); this.fallback.clear(); this.boundaries.clear() }
}

export function finalResponseFromEvents(events: readonly TaskExecutionEvent[]): string {
  const buffer = new RunResponseBuffer()
  for (const event of events) {
    if (event.type === 'tool_execution_start') buffer.markToolBoundary('response')
    buffer.applyTextEvent('response', event)
  }
  return buffer.get('response') ?? ''
}
