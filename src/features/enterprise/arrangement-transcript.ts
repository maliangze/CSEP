import type { TaskExecutionEvent } from '../../shared/types'
import { formatRuntimeRetryMessage, RUNTIME_FAILURE_MESSAGES, selectRuntimeRetryData } from '../../shared/runtime-feedback'
import { LOCAL_MEDIA_TOOL, localMediaProgressSchema } from '../../shared/local-media-progress'
import type { WorkStep } from './types'

export interface TranscriptEntry {
  id: string
  kind: 'thinking' | 'text' | 'tool' | 'status'
  text: string
  toolName?: string
  state?: 'running' | 'completed' | 'failed' | 'waiting-user' | 'unconfirmed'
  at: number
  endedAt?: number
}

export interface NodeTranscript {
  step: WorkStep
  entries: TranscriptEntry[]
  diagnosticRunId?: string
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Hold protocol-looking suffixes back even before the final JSON is complete. */
export function visibleModelText(text: string): string {
  let fence: string | undefined
  let offset = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trimStart()
    if (!fence) {
      const protocol = /^(?:`{1,3}(?:j(?:s(?:o(?:n)?)?)?)?\s*$|`{3}json\b|\{|\[(?=\s|"|\{|\[|\]|$))|\{\s*"(?:nodeId|finalDeliverables|summary)"\s*:/i.exec(trimmed)
      if (protocol) return text.slice(0, offset + line.length - trimmed.length + protocol.index).trim()
    }
    const marker = /^(`{3,}|~{3,})/.exec(trimmed)?.[1]
    if (marker) {
      if (!fence) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined
    }
    offset += line.length + 1
  }
  return text.trim()
}

export function mergeTranscriptEvents(current: readonly TaskExecutionEvent[], incoming: readonly TaskExecutionEvent[]): TaskExecutionEvent[] {
  const events = new Map(current.map(event => [`${event.runId}:${event.sequence}`, event]))
  for (const event of incoming) events.set(`${event.runId}:${event.sequence}`, event)
  return [...events.values()].sort((a, b) => a.occurredAt - b.occurredAt || a.runId.localeCompare(b.runId) || a.sequence - b.sequence)
}

const PROGRESS_TYPES = new Set(['turn_start', 'turn_end', 'text_delta', 'thinking_delta', 'tool_execution_start', 'tool_execution_end',
  'approval_requested', 'approval_resolved', 'auto_retry_start', 'auto_retry_end', 'retry_budget_exhausted'])

function snapshotThinking(data: Record<string, unknown>): string {
  if (typeof data.thinking === 'string') return data.thinking
  const message = record(data.message)
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return ''
  return message.content.flatMap(value => {
    const block = record(value)
    return block.type === 'thinking' && typeof block.thinking === 'string' ? [block.thinking] : []
  }).join('\n').trim()
}

/** Excludes prompts, tool arguments/results and session internals from UI state. */
export function selectTranscriptEvent(event: TaskExecutionEvent): TaskExecutionEvent | null {
  if (event.type === CONVERSATION_SCHEDULE_EVENT) {
    const receipt = conversationScheduleReceiptSchema.safeParse(event.data)
    return receipt.success ? { ...event, data: receipt.data } : null
  }
  const data = record(event.data)
  if (event.type === 'tool_execution_update') {
    const progress = localMediaProgressSchema.safeParse(data.progress)
    return data.toolName === LOCAL_MEDIA_TOOL && typeof data.toolId === 'string' && progress.success
      ? { ...event, data: { toolId: data.toolId, toolName: LOCAL_MEDIA_TOOL, progress: progress.data } } : null
  }
  if (event.type === 'run_failed') {
    const diagnosticAvailable = data.diagnosticAvailable === true
    const knownError = [RUNTIME_FAILURE_MESSAGES.MODEL_REQUEST_TOO_LARGE, RUNTIME_FAILURE_MESSAGES.TOOL_LOOP_STOPPED,
      RUNTIME_FAILURE_MESSAGES.SIDE_EFFECT_UNCONFIRMED].find(message => message === data.error)
    return diagnosticAvailable || knownError ? { ...event, data: {
      ...(diagnosticAvailable ? { diagnosticAvailable: true } : {}),
      ...(knownError ? { error: knownError } : {}),
    } } : null
  }
  const type = event.type === 'arrangement_node_progress' ? data.eventType : event.type
  if (typeof type !== 'string' || (!PROGRESS_TYPES.has(type) && !['message_end', 'arrangement_node_started', 'arrangement_node_completed', 'arrangement_node_failed'].includes(type))) return null
  const safe: Record<string, unknown> = {}
  if (type === 'auto_retry_start') Object.assign(safe, selectRuntimeRetryData(data))
  if (type === 'tool_execution_end' && data.failureReason === 'execution-uncertain') safe.failureReason = data.failureReason
  for (const key of ['nodeId', 'nodeRunId', 'eventType', 'text', 'toolId', 'toolName', 'requestId', 'success', 'approved', 'stopReason']) {
    const value = data[key]
    if (typeof value === 'string' || typeof value === 'boolean') safe[key] = value
  }
  if (event.type === 'arrangement_node_completed' && typeof data.resultSummary === 'string' && data.resultSummary.trim()) {
    safe.resultSummary = data.resultSummary.slice(0, 4_000)
  }
  if (event.type === 'arrangement_node_failed' && data.diagnosticAvailable === true) safe.diagnosticAvailable = true
  if (type === 'message_end' || type === 'turn_end') {
    const thinking = snapshotThinking(data)
    if (thinking) safe.thinking = thinking
    else if (type === 'message_end') return null
  }
  return { ...event, data: safe }
}

export function buildArrangementTranscript(steps: readonly WorkStep[], source: readonly TaskExecutionEvent[], activeRunId?: string | null): NodeTranscript[] {
  const events = mergeTranscriptEvents([], source)
  const result: NodeTranscript[] = steps.map(step => ({ step, entries: [] }))
  const nodes = new Map(result.map(node => [node.step.id, node]))
  const runNodes = new Map<string, string>()
  const wrappedRuns = new Set<string>()
  const latestLifecycle = new Map<string, TaskExecutionEvent>()
  for (const event of events) {
    const data = record(event.data)
    const node = typeof data.nodeId === 'string' ? nodes.get(data.nodeId) : undefined
    if (node && ['arrangement_node_started', 'arrangement_node_completed', 'arrangement_node_failed'].includes(event.type)) {
      latestLifecycle.set(node.step.id, event)
      node.diagnosticRunId = event.type === 'arrangement_node_failed' && data.diagnosticAvailable === true && typeof data.nodeRunId === 'string'
        ? data.nodeRunId : undefined
    }
    if (typeof data.nodeRunId === 'string' && typeof data.nodeId === 'string') {
      runNodes.set(data.nodeRunId, data.nodeId)
      if (event.type === 'arrangement_node_progress') wrappedRuns.add(data.nodeRunId)
    }
  }
  const turns = new Map<string, number>()
  const entries = new Map<string, TranscriptEntry>()
  const streamedThinking = new Set<string>()
  const activeRetries = new Map<string, { entry: TranscriptEntry; data: ReturnType<typeof selectRuntimeRetryData> }>()
  for (const event of events) {
    const data = record(event.data)
    if (event.type === 'arrangement_node_completed') {
      const node = typeof data.nodeId === 'string' ? nodes.get(data.nodeId) : undefined
      if (node && latestLifecycle.get(node.step.id) === event && typeof data.resultSummary === 'string') {
        node.entries.push({ id: `${event.runId}:${event.sequence}:result`, kind: 'text', text: data.resultSummary, at: event.occurredAt })
      }
      continue
    }
    const wrapped = event.type === 'arrangement_node_progress'
    const runId = wrapped && typeof data.nodeRunId === 'string' ? data.nodeRunId : event.runId
    if (!wrapped && wrappedRuns.has(runId) && !['message_end', 'turn_end'].includes(event.type)) continue
    const nodeId = wrapped ? data.nodeId : runNodes.get(runId)
    const node = typeof nodeId === 'string' ? nodes.get(nodeId) : undefined
    if (!node) continue
    const type = wrapped ? data.eventType : event.type
    if (type === 'turn_start') { turns.set(runId, (turns.get(runId) ?? 0) + 1); continue }
    const at = event.occurredAt
    const turn = `${runId}:${turns.get(runId) ?? 0}`
    if (type === 'message_end' || type === 'turn_end') {
      const thinking = snapshotThinking(data)
      if (thinking && !streamedThinking.has(turn)) {
        const id = `${turn}:thinking`
        let entry = entries.get(id)
        if (!entry) {
          entry = { id, kind: 'thinking', text: thinking, at }
          entries.set(id, entry)
          const replyIndex = node.entries.findIndex(item => item.id === `${turn}:text`)
          if (replyIndex < 0) node.entries.push(entry)
          else node.entries.splice(replyIndex, 0, entry)
        } else entry.text = thinking
      }
      continue
    }
    if ((type === 'text_delta' || type === 'thinking_delta') && typeof data.text === 'string') {
      const kind = type === 'thinking_delta' ? 'thinking' : 'text'
      const id = `${turn}:${kind}`
      let entry = entries.get(id)
      if (!entry) { entry = { id, kind, text: '', at }; entries.set(id, entry); node.entries.push(entry) }
      if (kind === 'thinking') {
        if (!streamedThinking.has(turn)) entry.text = ''
        streamedThinking.add(turn)
      }
      entry.text += data.text
    } else if (type === 'tool_execution_start' || type === 'tool_execution_end') {
      if (typeof data.toolId !== 'string') continue
      const id = `${runId}:tool:${data.toolId}`
      let entry = entries.get(id)
      const toolName = data.toolName
      if (!entry) {
        entry = { id, kind: 'tool', text: '工具名称未记录', at, state: 'running' }
        entries.set(id, entry); node.entries.push(entry)
      }
      if (typeof toolName === 'string' && toolName.length > 0 && toolName.length <= 64 && !/[^a-zA-Z0-9_-]/.test(toolName)) {
        entry.text = '执行工具操作'
        entry.toolName = toolName
      }
      if (type === 'tool_execution_end') {
        entry.endedAt = at
        entry.state = data.failureReason === 'execution-uncertain' ? 'unconfirmed' : data.success === false ? 'failed' : 'completed'
      }
    } else if (type === 'auto_retry_start') {
      const retry = selectRuntimeRetryData(data)
      const entry: TranscriptEntry = { id: `${runId}:${event.sequence}:status`, kind: 'status', at, text: formatRuntimeRetryMessage({ ...retry, historical: true }) }
      node.entries.push(entry)
      if ((event.runId === activeRunId || !wrapped && latestLifecycle.get(node.step.id)?.runId === activeRunId)
        && node.step.state === 'running' && (!latestLifecycle.has(node.step.id) || record(latestLifecycle.get(node.step.id)?.data).nodeRunId === runId)) activeRetries.set(runId, { entry, data: retry })
    } else if (type === 'auto_retry_end' || type === 'retry_budget_exhausted') {
      activeRetries.delete(runId)
    } else if (type === 'approval_requested') {
      node.entries.push({ id: `${runId}:${event.sequence}:status`, kind: 'status', text: '等待你的操作确认', at })
    }
  }
  for (const retry of activeRetries.values()) retry.entry.text = formatRuntimeRetryMessage(retry.data)
  return result.map(node => ({ ...node, entries: node.entries.flatMap(entry => {
    if (entry.kind !== 'text') return [entry]
    const text = entry.id.endsWith(':result') ? entry.text : visibleModelText(entry.text)
    return text ? [{ ...entry, text }] : []
  }) }))
}
import { CONVERSATION_SCHEDULE_EVENT, conversationScheduleReceiptSchema } from '../../shared/scheduled-creation'
