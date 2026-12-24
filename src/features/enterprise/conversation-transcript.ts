import type { TaskExecutionEvent } from '../../shared/types'
import { formatRuntimeRetryMessage, RUNTIME_FAILURE_MESSAGES, selectRuntimeRetryData } from '../../shared/runtime-feedback'
import { LOCAL_MEDIA_TOOL, localMediaProgressSchema } from '../../shared/local-media-progress'
import { CONVERSATION_SCHEDULE_EVENT, CREATE_SCHEDULED_TASK_TOOL, conversationScheduleReceiptSchema, type ConversationScheduleReceipt } from '../../shared/scheduled-creation'
import { mergeTranscriptEvents, selectTranscriptEvent } from './arrangement-transcript'
import { scheduleCreationToolLabel } from '../../shared/arrangement-tool-progress'
import { HIDDEN_TOOL_ARGUMENT } from '../../shared/tool-arguments-preview'
import { standaloneApproval, trackToolTranscript, type ProcessEntry } from './tool-transcript'
import type { WorkItem, WorkMessage } from './types'

export interface ConversationProcessEntry extends ProcessEntry {
  kind: 'commentary' | 'thinking' | 'tool' | 'status'
}

export function selectConversationTranscriptEvent(event: TaskExecutionEvent): TaskExecutionEvent | null {
  if (['thinking_delta', 'text_delta', 'turn_start', 'message_end', 'turn_end'].includes(event.type)) return null
  const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : {}
  if (event.type === 'model_commentary' || event.type === 'model_thinking') {
    const text = typeof data.text === 'string' ? data.text.trim() : ''
    return text ? { ...event, data: { text: text.slice(0, event.type === 'model_thinking' ? 8_192 : 1200) } } : null
  }
  const selected = selectTranscriptEvent(event)
  if (selected && event.type === 'tool_execution_start' && data.toolName === 'read') {
    const selectedData = selected.data as Record<string, unknown>
    const path = (selectedData.input as Record<string, unknown> | undefined)?.path
    if (typeof path === 'string' && path !== HIDDEN_TOOL_ARGUMENT && !selectedData.toolDetail) {
      return { ...selected, data: { ...selectedData, toolDetail: { label: `读取 ${path}` } } }
    }
  }
  return selected
}

export interface ConversationRunTranscript {
  scheduleReceipt?: ConversationScheduleReceipt
  runId: string
  entries: ConversationProcessEntry[]
  diagnosticAvailable?: true
  failureMessage?: string
}

export type ConversationReplyItem =
  | { kind: 'message'; id: string; message: WorkMessage }
  | { kind: 'reply'; id: string; runId?: string; messages: WorkMessage[]; input?: WorkMessage; active: boolean; createdAt: number }

/** The initial input can precede its run; queued follow-ups appear here after they start. */
export function buildConversationReplies(work: WorkItem, preparing: boolean): ConversationReplyItem[] {
  const replies = new Map<string, WorkMessage[]>()
  for (const message of work.messages) {
    if (message.role === 'employee' && message.runId) replies.set(message.runId, [...(replies.get(message.runId) ?? []), message])
  }
  const items: ConversationReplyItem[] = []
  const shown = new Set<string>()
  const activeRunId = work.isActive ? work.activeRunId : null
  const appendReply = (runId: string, createdAt: number, input?: WorkMessage) => {
    if (shown.has(runId)) return
    shown.add(runId)
    items.push({ kind: 'reply', id: `reply:${runId}`, runId, messages: replies.get(runId) ?? [], input, active: runId === activeRunId, createdAt })
  }
  for (const message of work.messages) {
    if (message.role !== 'employee') {
      items.push({ kind: 'message', id: message.id, message })
      if (message.role === 'user' && message.runId) appendReply(message.runId, message.createdAt, message)
    } else if (message.runId) appendReply(message.runId, message.createdAt)
    else items.push({ kind: 'reply', id: `reply:${message.id}`, messages: [message], active: false, createdAt: message.createdAt })
  }
  if (activeRunId) appendReply(activeRunId, work.currentRunStartedAt ?? work.queuedAt ?? work.updatedAt)
  else if (preparing) items.push({ kind: 'reply', id: `reply:${work.id}:preparing`, messages: [], active: true, createdAt: work.updatedAt })
  return items
}

/** Project public progress and narrowly scoped tool argument previews in execution order. */
export function buildConversationTranscript(source: readonly TaskExecutionEvent[], activeRunId?: string | null): ConversationRunTranscript[] {
  const runs = new Map<string, ConversationRunTranscript>()
  const tools = trackToolTranscript()
  const approvals = new Map<string, ProcessEntry>()
  const scheduleReceipts = new Map<ConversationProcessEntry, ConversationScheduleReceipt>()
  const unlinkedScheduleReceipts = new Map<string, ConversationScheduleReceipt>()
  let activeRetry: { entry: ConversationProcessEntry; data: ReturnType<typeof selectRuntimeRetryData> } | undefined
  for (const raw of mergeTranscriptEvents([], source)) {
    if (raw.type === 'arrangement_node_progress') continue
    const event = selectConversationTranscriptEvent(raw)
    if (!event) continue
    const data = event.data as Record<string, unknown>
    const { runId, type, occurredAt: at } = event
    if (runId === activeRunId && ['auto_retry_end', 'retry_budget_exhausted', 'run_failed'].includes(type)) activeRetry = undefined
    const run: ConversationRunTranscript = runs.get(runId) ?? { runId, entries: [] }
    if (type === CONVERSATION_SCHEDULE_EVENT) {
      const receipt = conversationScheduleReceiptSchema.safeParse(event.data)
      if (receipt.success) {
        run.scheduleReceipt = receipt.data
        runs.set(runId, run)
        const entry = run.entries.filter(row => row.toolName === CREATE_SCHEDULED_TASK_TOOL).at(-1)
        if (entry) scheduleReceipts.set(entry, receipt.data)
        else unlinkedScheduleReceipts.set(runId, receipt.data)
      }
      continue
    }
    if (type === 'run_failed') {
      if (data.diagnosticAvailable === true) run.diagnosticAvailable = true
      if (data.error === RUNTIME_FAILURE_MESSAGES.MODEL_REQUEST_TOO_LARGE || data.error === RUNTIME_FAILURE_MESSAGES.TOOL_LOOP_STOPPED ||
          data.error === RUNTIME_FAILURE_MESSAGES.SIDE_EFFECT_UNCONFIRMED) run.failureMessage = data.error
      runs.set(runId, run)
      continue
    }
    const append = (entry: ConversationProcessEntry) => { run.entries.push(entry); runs.set(runId, run) }
    if ((type === 'model_commentary' || type === 'model_thinking') && typeof data.text === 'string') {
      const kind = type === 'model_thinking' ? 'thinking' : 'commentary'
      append({ id: `${runId}:${event.sequence}:${kind}`, kind, text: data.text, at })
    } else if (type === 'tool_execution_update' && typeof data.toolId === 'string') {
      const entry = tools.get(runId, data.toolId)
      const { data: progress } = localMediaProgressSchema.safeParse(data.progress)
      if (entry?.state === 'running' && progress) {
        entry.toolDetail = undefined
        entry.text = (progress.item && progress.total && progress.item <= progress.total ? `第 ${progress.item}/${progress.total} 项 · ` : '') +
          { probe: '探测素材', render: '处理素材', subtitle: '识别字幕', verify: '校验成品', save: '保存成品' }[progress.phase] +
          ('percent' in progress && progress.percent !== undefined ? ` ${progress.percent}%` : '')
      }
    } else if (type === 'tool_execution_start' || type === 'tool_execution_end' || type === 'approval_requested' || type === 'approval_resolved') {
      const call = tools.update(runId, type, data, at, append)
      if (call) {
        if (call.toolName === CREATE_SCHEDULED_TASK_TOOL && (type === 'tool_execution_start' || type === 'tool_execution_end')) {
          const unlinked = unlinkedScheduleReceipts.get(runId)
          // Older timelines can contain a receipt followed by an end event with no recorded start.
          if (type === 'tool_execution_end' && unlinked) scheduleReceipts.set(call, unlinked)
          unlinkedScheduleReceipts.delete(runId)
        }
        if (type === 'tool_execution_end' && call.toolName === LOCAL_MEDIA_TOOL) {
          call.text = '本地音视频处理'
          call.toolDetail = undefined
        }
      } else {
        const entry = standaloneApproval(approvals, runId, event.sequence, type, data, at)
        if (entry) append(entry)
      }
    } else if (type === 'auto_retry_start') {
      const retry = selectRuntimeRetryData(data)
      const entry: ConversationProcessEntry = { id: `${runId}:${event.sequence}:status`, kind: 'status', at, text: formatRuntimeRetryMessage({ ...retry, historical: true }) }
      append(entry)
      if (runId === activeRunId) activeRetry = { entry, data: retry }
    }
  }
  if (activeRetry) activeRetry.entry.text = formatRuntimeRetryMessage(activeRetry.data)
  for (const [entry, receipt] of scheduleReceipts) {
    if (receipt.status === 'created') entry.toolDetail = { label: scheduleCreationToolLabel(receipt.title) }
    entry.state = receipt.status === 'created' ? 'completed'
      : receipt.status === 'discarded' || receipt.status === 'cancelled' ? 'not-executed'
      : receipt.status === 'pending' ? entry.state === 'running' ? 'running' : 'unconfirmed'
      : receipt.status === 'needs_confirmation' || receipt.status === 'needs_input' || receipt.status === 'needs_context' || receipt.status === 'choose_draft' ? 'waiting-user' : 'failed'
    entry.issue = entry.state === 'failed' || entry.state === 'not-executed'
      ? 'message' in receipt ? receipt.message : entry.issue : undefined
  }
  return [...runs.values()]
}
