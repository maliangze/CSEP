import type { TaskExecutionEvent } from '../../shared/types'
import { formatRuntimeRetryMessage, RUNTIME_FAILURE_MESSAGES, selectRuntimeRetryData } from '../../shared/runtime-feedback'
import { LOCAL_MEDIA_TOOL, localMediaProgressSchema } from '../../shared/local-media-progress'
import { CONVERSATION_SCHEDULE_EVENT, CREATE_SCHEDULED_TASK_TOOL, conversationScheduleReceiptSchema, type ConversationScheduleReceipt } from '../../shared/scheduled-creation'
import { mergeTranscriptEvents, selectTranscriptEvent, type TranscriptEntry } from './arrangement-transcript'
import { processActivityLabel } from './work-process'
import type { WorkItem, WorkMessage } from './types'

export interface ConversationProcessEntry extends TranscriptEntry {
  toolName?: string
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
  | { kind: 'reply'; id: string; runId?: string; messages: WorkMessage[]; active: boolean; createdAt: number }

/** The initial input can precede its run; queued follow-ups appear here after they start. */
export function buildConversationReplies(work: WorkItem, preparing: boolean): ConversationReplyItem[] {
  const replies = new Map<string, WorkMessage[]>()
  for (const message of work.messages) {
    if (message.role === 'employee' && message.runId) replies.set(message.runId, [...(replies.get(message.runId) ?? []), message])
  }
  const items: ConversationReplyItem[] = []
  const shown = new Set<string>()
  const activeRunId = work.isActive ? work.activeRunId : null
  const appendReply = (runId: string, createdAt: number) => {
    if (shown.has(runId)) return
    shown.add(runId)
    items.push({ kind: 'reply', id: `reply:${runId}`, runId, messages: replies.get(runId) ?? [], active: runId === activeRunId, createdAt })
  }
  for (const message of work.messages) {
    if (message.role !== 'employee') {
      items.push({ kind: 'message', id: message.id, message })
      if (message.role === 'user' && message.runId) appendReply(message.runId, message.createdAt)
    } else if (message.runId) appendReply(message.runId, message.createdAt)
    else items.push({ kind: 'reply', id: `reply:${message.id}`, messages: [message], active: false, createdAt: message.createdAt })
  }
  if (activeRunId) appendReply(activeRunId, work.currentRunStartedAt ?? work.queuedAt ?? work.updatedAt)
  else if (preparing) items.push({ kind: 'reply', id: `reply:${work.id}:preparing`, messages: [], active: true, createdAt: work.updatedAt })
  return items
}

/** Project only display-safe thinking and tool lifecycle data, never prompts or tool arguments. */
export function buildConversationTranscript(source: readonly TaskExecutionEvent[], activeRunId?: string | null): ConversationRunTranscript[] {
  const runs = new Map<string, ConversationRunTranscript>()
  const tools = new Map<string, ConversationProcessEntry>()
  const approvals = new Map<string, ConversationProcessEntry>()
  const streamed = new Set<string>()
  const snapshots = new Set<string>()
  const turns = new Map<string, number>()
  const lastThinking = new Map<string, ConversationProcessEntry>()
  let activeRetry: { entry: ConversationProcessEntry; data: ReturnType<typeof selectRuntimeRetryData> } | undefined
  for (const raw of mergeTranscriptEvents([], source)) {
    if (raw.type === 'arrangement_node_progress') continue
    const event = selectTranscriptEvent(raw)
    if (!event) continue
    const data = event.data as Record<string, unknown>
    const { runId, type, occurredAt: at } = event
    if (runId === activeRunId && ['auto_retry_end', 'retry_budget_exhausted', 'run_failed'].includes(type)) activeRetry = undefined
    const turn = `${runId}:${turns.get(runId) ?? 0}`
    if (type === 'turn_start') {
      turns.set(runId, (turns.get(runId) ?? 0) + 1)
      lastThinking.delete(runId)
      continue
    }
    if (type === 'text_delta') { lastThinking.delete(runId); continue }
    const run: ConversationRunTranscript = runs.get(runId) ?? { runId, entries: [] }
    if (type === CONVERSATION_SCHEDULE_EVENT) {
      const receipt = conversationScheduleReceiptSchema.safeParse(event.data)
      if (receipt.success) { run.scheduleReceipt = receipt.data; runs.set(runId, run) }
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
    if (type === 'thinking_delta' && typeof data.text === 'string' && data.text) {
      let entry = lastThinking.get(runId)
      if (!entry) {
        entry = { id: `${runId}:${event.sequence}:thinking`, kind: 'thinking', text: '', at }
        lastThinking.set(runId, entry)
        append(entry)
      }
      entry.text += data.text
      streamed.add(turn)
    } else if (type === 'message_end' || type === 'turn_end') {
      if (typeof data.thinking === 'string' && !streamed.has(turn) && !snapshots.has(turn)) {
        append({ id: `${turn}:snapshot`, kind: 'thinking', text: data.thinking, at })
        snapshots.add(turn)
      }
      lastThinking.delete(runId)
    } else if (type === 'tool_execution_update') {
      const entry = tools.get(`${runId}:tool:${data.toolId}`)
      const { data: progress } = localMediaProgressSchema.safeParse(data.progress)
      if (entry?.state === 'running' && progress) {
        entry.text = (progress.item && progress.total && progress.item <= progress.total ? `第 ${progress.item}/${progress.total} 项 · ` : '') +
          { probe: '探测素材', render: '处理素材', subtitle: '识别字幕', verify: '校验成品', save: '保存成品' }[progress.phase] +
          ('percent' in progress && progress.percent !== undefined ? ` ${progress.percent}%` : '')
      }
    } else if (type === 'tool_execution_start' || type === 'tool_execution_end') {
      lastThinking.delete(runId)
      if (typeof data.toolId !== 'string') continue
      const id = `${runId}:tool:${data.toolId}`
      let entry = tools.get(id)
      if (!entry) {
        const toolName = typeof data.toolName === 'string' ? data.toolName : undefined
        const text = toolName === 'mcp__officecli__officecli' ? '处理办公文档'
          : processActivityLabel({ id, runId, toolName, text: '执行工具操作', state: 'running', startedAt: at })
        entry = { id, kind: 'tool', text, toolName, state: 'running', at }
        tools.set(id, entry)
        append(entry)
      }
      if (type === 'tool_execution_end') {
        entry.state = data.failureReason === 'execution-uncertain' ? 'unconfirmed' : data.success === false ? 'failed' : 'completed'
        if (entry.toolName === LOCAL_MEDIA_TOOL) entry.text = '本地音视频处理'
      }
    } else if (type === 'approval_requested') {
      lastThinking.delete(runId)
      if (typeof data.requestId !== 'string') continue
      const id = `${runId}:approval:${data.requestId}`
      const entry: ConversationProcessEntry = { id, kind: 'status', at, state: 'waiting-user', text: '等待你的操作确认' }
      approvals.set(id, entry)
      append(entry)
    } else if (type === 'approval_resolved') {
      if (typeof data.requestId !== 'string') continue
      const entry = approvals.get(`${runId}:approval:${data.requestId}`)
      if (!entry) continue
      entry.state = data.approved === true ? 'completed' : 'failed'
      entry.text = data.approved === true ? '已允许操作' : '操作未获允许'
    } else if (type === 'auto_retry_start') {
      lastThinking.delete(runId)
      const retry = selectRuntimeRetryData(data)
      const entry: ConversationProcessEntry = { id: `${runId}:${event.sequence}:status`, kind: 'status', at, text: formatRuntimeRetryMessage({ ...retry, historical: true }) }
      append(entry)
      if (runId === activeRunId) activeRetry = { entry, data: retry }
    }
  }
  if (activeRetry) activeRetry.entry.text = formatRuntimeRetryMessage(activeRetry.data)
  for (const run of runs.values()) {
    const receipt = run.scheduleReceipt
    for (const entry of run.entries) {
      if (entry.toolName !== CREATE_SCHEDULED_TASK_TOOL || !receipt) continue
      entry.state = receipt.status === 'created' || receipt.status === 'discarded' ? 'completed'
        : receipt.status === 'pending' ? entry.state === 'running' ? 'running' : 'unconfirmed'
          : receipt.status === 'needs_confirmation' || receipt.status === 'needs_input' || receipt.status === 'choose_draft' ? 'waiting-user' : 'failed'
    }
  }
  return [...runs.values()]
}
