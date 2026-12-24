import type { TaskExecutionEvent } from '../../shared/types'
import { formatRuntimeRetryMessage, RUNTIME_FAILURE_MESSAGES, selectRuntimeRetryData } from '../../shared/runtime-feedback'
import { LOCAL_MEDIA_TOOL, localMediaProgressSchema } from '../../shared/local-media-progress'
import { CONVERSATION_SCHEDULE_EVENT, conversationScheduleReceiptSchema } from '../../shared/scheduled-creation'
import { approvalBrowserOrigin } from '../../shared/tool-approval'
import { arrangementToolDetailSchema, arrangementToolFailureMessage, toolDeliveryConfirmationSchema } from '../../shared/arrangement-tool-progress'
import { previewToolArguments } from '../../shared/tool-arguments-preview'
import type { WorkStep } from './types'
import { standaloneApproval, trackToolTranscript, type ProcessEntry } from './tool-transcript'

export interface TranscriptEntry extends ProcessEntry {
  kind: 'thinking' | 'text' | 'tool' | 'status'
}

export interface NodeTranscript {
  step: WorkStep
  entries: TranscriptEntry[]
  diagnosticRunId?: string
  resultSummary?: string
  failureReason?: string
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
    return block.type === 'thinking' && block.redacted !== true && typeof block.thinking === 'string' ? [block.thinking] : []
  }).join('\n').trim()
}

function navigationOrigin(data: Record<string, unknown>): string | undefined {
  return data.toolName === 'mcp__playwright__browser_navigate'
    ? approvalBrowserOrigin(data.origin ?? record(data.input).url) : undefined
}

/** Selects public progress and bounded tool argument previews for UI state. */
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
  if (type === 'tool_execution_start') {
    const detail = arrangementToolDetailSchema.safeParse(data.toolDetail)
    if (detail.success) safe.toolDetail = detail.data
    const preview = previewToolArguments(data.toolName, data.input)
    if (preview) safe.input = preview
    const origin = navigationOrigin(data)
    if (origin) safe.origin = origin
  }
  if (type === 'tool_execution_end') {
    if (data.failureReason === 'execution-uncertain' || arrangementToolFailureMessage(data.failureReason)) safe.failureReason = data.failureReason
    if (arrangementToolFailureMessage(data.connectorReason)) safe.connectorReason = data.connectorReason
    const confirmation = toolDeliveryConfirmationSchema.safeParse(data.deliveryConfirmation)
    if (confirmation.success) safe.deliveryConfirmation = confirmation.data
    if (typeof data.confirmedToolId === 'string') safe.confirmedToolId = data.confirmedToolId
  }
  if (type === 'approval_resolved') {
    if (data.reason === 'timeout' || data.approvalIssue === 'approval-timeout') safe.approvalIssue = 'approval-timeout'
    else if (data.reason === 'run_cancelled' || data.reason === 'shutdown' || data.approvalIssue === 'approval-cancelled') safe.approvalIssue = 'approval-cancelled'
    else safe.approvalIssue = 'approval-denied'
  }
  for (const key of ['nodeId', 'nodeRunId', 'eventType', 'text', 'toolId', 'toolName', 'requestId', 'success', 'approved', 'stopReason']) {
    const value = data[key]
    if (typeof value === 'string' || typeof value === 'boolean') safe[key] = value
  }
  if (event.type === 'arrangement_node_completed') {
    // Older runs stored the accepted reply as output without a dedicated summary field.
    const summary = data.resultSummary ?? (data.status === 'COMPLETED' ? data.output : undefined)
    if (typeof summary === 'string') safe.resultSummary = visibleModelText(summary).slice(0, 4_000)
  }
  if (event.type === 'arrangement_node_failed') {
    if (data.diagnosticAvailable === true) safe.diagnosticAvailable = true
    if (typeof data.error === 'string') safe.error = data.error.trim().slice(0, 1_000)
  }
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
  const nodeRunInputs = new Map<string, Record<string, unknown>>()
  const latestLifecycle = new Map<string, TaskExecutionEvent>()
  for (const event of events) {
    const data = record(event.data)
    const node = typeof data.nodeId === 'string' ? nodes.get(data.nodeId) : undefined
    if (node && ['arrangement_node_started', 'arrangement_node_completed', 'arrangement_node_failed'].includes(event.type)) {
      latestLifecycle.set(node.step.id, event)
      node.diagnosticRunId = event.type === 'arrangement_node_failed' && data.diagnosticAvailable === true && typeof data.nodeRunId === 'string'
        ? data.nodeRunId : undefined
      node.resultSummary = event.type === 'arrangement_node_completed' && typeof data.resultSummary === 'string'
        ? data.resultSummary || undefined : undefined
      node.failureReason = event.type === 'arrangement_node_failed' && typeof data.error === 'string'
        ? data.error || undefined : undefined
    }
    if (typeof data.nodeRunId === 'string' && typeof data.nodeId === 'string') {
      runNodes.set(data.nodeRunId, data.nodeId)
      if (event.type === 'arrangement_node_progress') wrappedRuns.add(data.nodeRunId)
    }
    if (event.type === 'tool_execution_start' && typeof data.toolId === 'string') {
      const preview = previewToolArguments(data.toolName, data.input)
      if (preview) nodeRunInputs.set(JSON.stringify([event.runId, data.toolId]), preview)
    }
  }
  const turns = new Map<string, number>()
  const entries = new Map<string, TranscriptEntry>()
  const tools = trackToolTranscript()
  const standaloneApprovals = new Map<string, ProcessEntry>()
  const streamedThinking = new Set<string>()
  const activeRetries = new Map<string, { entry: TranscriptEntry; data: ReturnType<typeof selectRuntimeRetryData> }>()
  for (const event of events) {
    const data = record(event.data)
    const wrapped = event.type === 'arrangement_node_progress'
    const runId = wrapped && typeof data.nodeRunId === 'string' ? data.nodeRunId : event.runId
    if (!wrapped && wrappedRuns.has(runId) && !['message_end', 'turn_end', 'approval_requested', 'approval_resolved'].includes(event.type)) continue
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
    } else if (type === 'tool_execution_start' || type === 'tool_execution_end' || type === 'approval_requested' || type === 'approval_resolved') {
      // Older wrapped events omitted previews. Their corresponding child run may still have one.
      const savedInput = wrapped && type === 'tool_execution_start' && data.input === undefined && typeof data.toolId === 'string'
        ? nodeRunInputs.get(JSON.stringify([runId, data.toolId])) : undefined
      if (tools.update(runId, type, savedInput ? { ...data, input: savedInput } : data, at, entry => node.entries.push(entry))) continue
      const entry = standaloneApproval(standaloneApprovals, runId, event.sequence, type, data, at)
      if (entry) node.entries.push(entry)
    } else if (type === 'auto_retry_start') {
      const retry = selectRuntimeRetryData(data)
      const entry: TranscriptEntry = { id: `${runId}:${event.sequence}:status`, kind: 'status', at, text: formatRuntimeRetryMessage({ ...retry, historical: true }) }
      node.entries.push(entry)
      if ((event.runId === activeRunId || !wrapped && latestLifecycle.get(node.step.id)?.runId === activeRunId)
        && node.step.state === 'running' && (!latestLifecycle.has(node.step.id) || record(latestLifecycle.get(node.step.id)?.data).nodeRunId === runId)) activeRetries.set(runId, { entry, data: retry })
    } else if (type === 'auto_retry_end' || type === 'retry_budget_exhausted') {
      activeRetries.delete(runId)
    }
  }
  for (const retry of activeRetries.values()) retry.entry.text = formatRuntimeRetryMessage(retry.data)
  return result.map(node => ({ ...node, entries: node.entries.flatMap(entry => {
    if (entry.kind === 'thinking' && !entry.text.trim()) return []
    if (entry.kind !== 'text') return [entry]
    const text = visibleModelText(entry.text)
    return text ? [{ ...entry, text }] : []
  }) }))
}
