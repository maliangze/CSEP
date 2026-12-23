import { arrangementToolDetailSchema, arrangementToolFailureMessage, connectorLookupAction, DINGTALK_SEND_STATUS_ACTION, type ArrangementToolDetail } from '../../shared/arrangement-tool-progress'
import { previewToolArguments } from '../../shared/tool-arguments-preview'
import { workToolLabel } from './work-process'

export interface ProcessEntry {
  id: string
  text: string
  toolName?: string
  state?: 'running' | 'completed' | 'failed' | 'waiting-user' | 'unconfirmed' | 'not-executed' | 'submitted'
  toolDetail?: ArrangementToolDetail
  issue?: string
  argumentsPreview?: string
  at: number
  endedAt?: number
}

type ToolEntry = ProcessEntry & { kind: 'tool' }
type ToolEventType = 'tool_execution_start' | 'tool_execution_end' | 'approval_requested' | 'approval_resolved'

export function trackToolTranscript() {
  const calls = new Map<string, ToolEntry>()
  const approvals = new Map<string, ToolEntry>()
  const callKey = (runId: string, toolId: string) => `${runId}:tool:${toolId}`
  const get = (runId: string, toolId: string) => calls.get(callKey(runId, toolId))

  function update(runId: string, type: ToolEventType, data: Record<string, unknown>, at: number, append: (entry: ToolEntry) => void) {
    const id = typeof data.toolId === 'string' ? callKey(runId, data.toolId) : undefined
    const approval = typeof data.requestId === 'string' ? `${runId}:approval:${data.requestId}` : undefined
    let entry = (id ? calls.get(id) : undefined) ?? (approval ? approvals.get(approval) : undefined)
    if (!entry) {
      if (!id) return
      entry = { id, kind: 'tool', text: '工具名称未记录', at, state: 'running' }
      append(entry)
    }
    if (id) calls.set(id, entry)
    if (approval) approvals.set(approval, entry)
    const name = data.toolName
    if (typeof name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(name) && (!entry.toolName || type === 'tool_execution_start')) {
      entry.toolName = name
      entry.text = connectorLookupAction(name)?.label ?? workToolLabel(name) ?? (name.startsWith('mcp__') ? '执行扩展操作' : '执行工具操作')
    }
    if (type === 'tool_execution_start') {
      entry.toolDetail = arrangementToolDetailSchema.safeParse(data.toolDetail).data ?? entry.toolDetail
      const preview = previewToolArguments(name, data.input)
      if (preview) entry.argumentsPreview = JSON.stringify(preview, null, 2)
    }
    if (type === 'approval_requested' && entry.endedAt === undefined) entry.state = 'waiting-user'
    if (type === 'approval_resolved' && data.approved === false) {
      entry.state = 'not-executed'
      entry.issue = arrangementToolFailureMessage(data.approvalIssue) ?? arrangementToolFailureMessage('approval-denied')
    } else if (type === 'approval_resolved' && data.approved === true && entry.endedAt === undefined) {
      entry.state = 'running'
    }
    if (type !== 'tool_execution_end') return entry
    entry.endedAt = at
    if (entry.state !== 'not-executed') {
      entry.state = data.failureReason === 'execution-uncertain' ? 'unconfirmed'
        : data.failureReason === 'not-executed' || data.failureReason === 'policy-denied' ? 'not-executed'
        : data.success === false ? 'failed'
        : data.success !== true ? 'unconfirmed'
        : data.deliveryConfirmation === 'submitted' ? 'submitted'
        : entry.toolDetail?.sendTo && data.deliveryConfirmation !== 'confirmed' ? 'unconfirmed' : 'completed'
      entry.issue = arrangementToolFailureMessage(data.connectorReason) ?? arrangementToolFailureMessage(data.failureReason) ??
        (entry.state === 'failed' ? '工具报告执行失败，未记录更具体的原因。' : undefined)
    }
    if (typeof data.confirmedToolId === 'string') {
      const sent = get(runId, data.confirmedToolId)
      if (sent?.state === 'submitted') sent.state = 'completed'
    }
    return entry
  }

  return { update, get }
}

export function standaloneApproval(approvals: Map<string, ProcessEntry>, runId: string, sequence: number,
  type: ToolEventType, data: Record<string, unknown>, at: number): (ProcessEntry & { kind: 'status' }) | undefined {
  const id = `${runId}:approval:${typeof data.requestId === 'string' ? data.requestId : sequence}`
  if (type === 'approval_requested') {
    if (approvals.has(id)) return
    const entry = { id, kind: 'status' as const, at, text: '等待你的操作确认', state: 'waiting-user' as const }
    approvals.set(id, entry)
    return entry
  }
  if (type === 'approval_resolved') {
    const entry = approvals.get(id)
    if (!entry || typeof data.approved !== 'boolean') return
    entry.state = data.approved ? 'completed' : 'not-executed'
    entry.text = data.approved ? '已允许操作' : '操作未获允许'
    entry.issue = data.approved ? undefined : arrangementToolFailureMessage(data.approvalIssue)
  }
}

export function toolOperationState(entry: ProcessEntry, active: boolean): ProcessEntry['state'] | 'interrupted' {
  if (active || (entry.state !== 'running' && entry.state !== 'waiting-user')) return entry.state
  return entry.state === 'running' && entry.toolDetail?.sendTo ? 'unconfirmed' : 'interrupted'
}

export function toolOperationText(entry: ProcessEntry, state: ReturnType<typeof toolOperationState>): string {
  const detail = entry.toolDetail
  const prefix = state === 'running' ? '正在' : state === 'waiting-user' ? '等待确认' : ''
  if (detail?.sendTo) {
    const recipient = detail.sendTo === 'group' ? `向${detail.target ?? '目标群聊'}` : `给${detail.target ?? '指定收件人'}`
    const action = detail.summary ?? `${recipient}${detail.label ?? '发送消息'}`
    if (state === 'submitted') return `已提交${action}的请求，送达待确认`
    if (state === 'unconfirmed') return `${action}，结果待核实`
    return `${prefix}${action}`
  }
  const lookup = entry.toolName && connectorLookupAction(entry.toolName)
  const useSummary = !lookup && entry.toolName !== 'read' &&
    !(entry.toolName === 'dingtalk_execute' && detail?.label === DINGTALK_SEND_STATUS_ACTION)
  const label = (useSummary ? detail?.summary : undefined) ?? detail?.label ?? entry.text
  if (state === 'submitted') return `${label}已提交，结果待确认`
  if (state === 'unconfirmed') return `${label}的结果待核实`
  return `${prefix}${label}`
}
