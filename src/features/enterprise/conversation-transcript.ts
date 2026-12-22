import type { TaskExecutionEvent } from '../../shared/types'
import { formatRuntimeRetryMessage, RUNTIME_FAILURE_MESSAGES, selectRuntimeRetryData } from '../../shared/runtime-feedback'
import { LOCAL_MEDIA_TOOL, localMediaProgressSchema } from '../../shared/local-media-progress'
import { CONVERSATION_SCHEDULE_EVENT, CREATE_SCHEDULED_TASK_TOOL, conversationScheduleReceiptSchema, type ConversationScheduleReceipt } from '../../shared/scheduled-creation'
import { mergeTranscriptEvents, selectTranscriptEvent, type TranscriptEntry } from './arrangement-transcript'
import { processActivityLabel } from './work-process'
import type { WorkItem, WorkMessage } from './types'

export interface ConversationProcessEntry extends Omit<TranscriptEntry, 'kind'> {
  kind: 'commentary' | 'tool' | 'status'
  toolName?: string
  argumentsPreview?: string
}

// Show only explicitly supported display fields. Raw arguments remain out of the view model.
function previewToolArguments(name: unknown, input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const args = input as Record<string, unknown>
  if (!Object.keys(args).length) return {}
  const hidden = '（已隐藏）'
  const url = (value: unknown): string => {
    if (typeof value !== 'string' || value.length > 2048) return hidden
    try {
      const parsed = new URL(value)
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return hidden
      // Paths can themselves embed customer IDs or signed links, even without a query.
      return parsed.origin
    } catch { return hidden }
  }
  const path = (value: unknown): string => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,39}\.(?:md|txt|csv|json|html|pdf|xlsx|docx)$/.test(value) ? value : hidden
  switch (name) {
    case 'mcp__playwright__browser_navigate': return { url: url(args.url) }
    case 'mcp__playwright__browser_read_public_pages': return Array.isArray(args.urls) ? { urls: args.urls.slice(0, 8).map(url) } : undefined
    case 'get_current_time': return { timezone: args.timezone === 'Asia/Shanghai' || args.timezone === 'UTC' ? args.timezone : hidden }
    case 'mcp__playwright__browser_snapshot': return {
      ...(Object.hasOwn(args, 'depth') ? { depth: typeof args.depth === 'number' && Number.isInteger(args.depth) && args.depth >= 0 && args.depth <= 100 ? args.depth : hidden } : {}),
      ...(Object.hasOwn(args, 'boxes') ? { boxes: typeof args.boxes === 'boolean' ? args.boxes : hidden } : {}),
      ...(Object.keys(args).some(key => key !== 'depth' && key !== 'boxes') ? { other: hidden } : {}),
    }
    case 'read': return { path: path(args.path) }
    case 'write': return { path: path(args.path), ...(Object.hasOwn(args, 'content') ? { content: hidden } : {}) }
  }
}

export function selectConversationTranscriptEvent(event: TaskExecutionEvent): TaskExecutionEvent | null {
  if (['thinking_delta', 'text_delta', 'turn_start', 'message_end', 'turn_end'].includes(event.type)) return null
  const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : {}
  if (event.type === 'model_commentary') return typeof data.text === 'string' && data.text.trim()
    ? { ...event, data: { text: data.text.trim().slice(0, 1200) } } : null
  const selected = selectTranscriptEvent(event)
  if (selected && event.type === 'tool_execution_start') {
    const preview = previewToolArguments(data.toolName, data.input)
    if (preview) return { ...selected, data: { ...(selected.data as Record<string, unknown>), input: preview } }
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
  const tools = new Map<string, ConversationProcessEntry>()
  const approvals = new Map<string, ConversationProcessEntry>()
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
    if (type === 'model_commentary' && typeof data.text === 'string') {
      append({ id: `${runId}:${event.sequence}:commentary`, kind: 'commentary', text: data.text, at })
    } else if (type === 'tool_execution_update') {
      const entry = tools.get(`${runId}:tool:${data.toolId}`)
      const { data: progress } = localMediaProgressSchema.safeParse(data.progress)
      if (entry?.state === 'running' && progress) {
        entry.text = (progress.item && progress.total && progress.item <= progress.total ? `第 ${progress.item}/${progress.total} 项 · ` : '') +
          { probe: '探测素材', render: '处理素材', subtitle: '识别字幕', verify: '校验成品', save: '保存成品' }[progress.phase] +
          ('percent' in progress && progress.percent !== undefined ? ` ${progress.percent}%` : '')
      }
    } else if (type === 'tool_execution_start' || type === 'tool_execution_end') {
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
      if (type === 'tool_execution_start' && data.input && typeof data.input === 'object') {
        entry.argumentsPreview = JSON.stringify(data.input, null, 2)
      }
      if (type === 'tool_execution_end') {
        entry.state = data.failureReason === 'execution-uncertain' ? 'unconfirmed' : data.success === false ? 'failed' : 'completed'
        if (entry.toolName === LOCAL_MEDIA_TOOL) entry.text = '本地音视频处理'
      }
    } else if (type === 'approval_requested') {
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
