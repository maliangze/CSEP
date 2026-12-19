import type { createAgentSession } from '@earendil-works/pi-coding-agent'
import { READ_ONLY_TOOLS } from '../../../pi-extension/guard'
import { CURRENT_TIME_TOOL_NAME } from './pi-current-time'
import type { McpRuntime } from './pi-mcp-client'
import { callIdTrace } from './responses-call-id'

type Tool = Awaited<ReturnType<typeof createAgentSession>>['session']['agent']['state']['tools'][number]

// Give the next waiter the released slot directly, including when other sessions are active.
class ReadSlots {
  private readonly waiting = new Set<() => void>()
  constructor(private free: number) {}

  async run<T>(signal: AbortSignal | undefined, execute: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    if (this.free > 0) this.free--
    else await new Promise<void>((resolve, reject) => {
      const resume = () => {
        signal?.removeEventListener('abort', cancel)
        resolve()
      }
      const cancel = () => {
        this.waiting.delete(resume)
        reject(signal?.reason)
      }
      this.waiting.add(resume)
      signal?.addEventListener('abort', cancel, { once: true })
    })
    try {
      signal?.throwIfAborted()
      return await execute()
    } finally {
      const next = this.waiting.values().next().value
      if (next) {
        this.waiting.delete(next)
        next()
      } else this.free++
    }
  }
}

const clientReads = new ReadSlots(8)
const connectorReads = new ReadSlots(3)

export class ToolBatch {
  private readonly sessionReads = new ReadSlots(4)
  private readonly serial = new Set<string>()
  private readonly timings = new Map<string, { queueMs: number; executionMs: number }>()
  private active = 0
  private peak = 0
  private startedAt = 0

  wrap(tools: Tool[], mcp: McpRuntime, assertCurrent?: () => void): Tool[] {
    return tools.map(tool => {
      const connector = mcp.parallelReadTools?.has(tool.name) && mcp.permissions.get(tool.name) === 'auto-approve'
      const parallel = connector || (tool.executionMode !== 'sequential' && !mcp.permissions.has(tool.name) &&
        (READ_ONLY_TOOLS.has(tool.name) || tool.name === CURRENT_TIME_TOOL_NAME))
      // Pi prepares every call before parallel dispatch. A mixed batch must instead
      // authorize and execute in order so later checks see earlier writes.
      if (!parallel) this.serial.add(tool.name)
      return { ...tool, executionMode: parallel ? 'parallel' : 'sequential',
        execute: (id, input, signal, update) => {
          const queued = Date.now()
          const invoke = async () => {
            if (parallel) {
              try { assertCurrent?.() } catch { throw new Error('当前会话授权已失效，工具未执行。') }
            }
            const started = Date.now()
            this.peak = Math.max(this.peak, ++this.active)
            try { return await tool.execute(id, input, signal, update) }
            finally {
              this.active--
              this.timings.set(id, { queueMs: started - queued, executionMs: Date.now() - started })
            }
          }
          if (!parallel) return invoke()
          const read = () => clientReads.run(signal, invoke)
          return this.sessionReads.run(signal, () => connector ? connectorReads.run(signal, read) : read())
        },
      }
    })
  }

  start(): void {
    this.startedAt = Date.now()
    this.peak = 0
    this.timings.clear()
  }

  summary(calls: readonly { id: string; name: string }[], results: readonly { toolCallId: string; isError: boolean }[]) {
    const ids = new Set(results.map(result => result.toolCallId))
    const serialTool = calls.find(call => this.serial.has(call.name))?.name
    return {
      toolCount: calls.length, executedCount: this.timings.size, resultCount: results.length,
      failedCount: results.filter(result => result.isError).length,
      missingResults: calls.filter(call => !ids.has(call.id)).length,
      mode: calls.length === 1 ? 'single' : serialTool ? 'sequential' : 'parallel',
      serialTool, peakConcurrency: this.peak, elapsedMs: this.startedAt ? Date.now() - this.startedAt : 0,
      calls: calls.slice(0, 32).map(call => ({
        callIdTrace: callIdTrace(call.id.split('|')[0]), executed: this.timings.has(call.id), ...this.timings.get(call.id),
      })),
    }
  }
}
