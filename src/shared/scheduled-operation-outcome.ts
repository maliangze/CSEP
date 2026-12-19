import type { ScheduledOccurrence, ScheduledOperation } from './scheduled-tasks'
import { scheduledDingTalkActionLabels } from './scheduled-tasks'
import { terminalScheduledRuns } from './scheduled-task-state'
import { WECHAT_SEND_TOOL } from './wechat-connector'

const operationNames: Record<string, string> = {
  [WECHAT_SEND_TOOL]: '微信投递',
  dingtalk_execute: '钉钉操作', qqmail_execute: 'QQ 邮件', feishu_execute: '飞书操作', wecom_execute: '企业微信操作',
  mail_assistant_execute: '邮件助手',
  kdocs_execute: '金山文档操作', tencent_meeting_execute: '腾讯会议操作',
  mcp__playwright__browser_submit_scheduled_form: '网页表单',
  mcp__playwright__browser_navigate: '网页导航',
  mcp__playwright__browser_click: '网页点击',
  mcp__playwright__browser_press_key: '网页按键',
  mcp__playwright__browser_handle_dialog: '网页对话框',
  mcp__playwright__browser_type: '网页输入',
  scheduled_external_work: '外部操作',
  mcp__playwright__browser_set_mode: '浏览器人工接管',
  scheduled_file_publish: '文件交付',
}

type Run = Pick<ScheduledOccurrence, 'status' | 'operations'>
type Outcome = ScheduledOperation['status'] | 'submitted' | 'confirmed'
interface OperationRow {
  operation: ScheduledOperation
  position: number
  outcome: Outcome
  channel?: string
  superseded: boolean
}

export function scheduledOperationName(operation: ScheduledOperation): string {
  if (operation.tool === 'dingtalk_execute' && operation.dingTalkAction) return `钉钉 · ${scheduledDingTalkActionLabels[operation.dingTalkAction]}`
  return Object.hasOwn(operationNames, operation.tool) ? operationNames[operation.tool] : '外部操作'
}

function sendChannel(operation: ScheduledOperation): string | undefined {
  if (operation.tool === WECHAT_SEND_TOOL) return '微信消息'
  // Mail reads are logged separately; only send/reply/forward are submitted as writes.
  if (operation.tool === 'qqmail_execute' || operation.tool === 'mail_assistant_execute') return operationNames[operation.tool]
  if (operation.tool === 'dingtalk_execute' && operation.dingTalkAction?.startsWith('chat +')) return '钉钉消息'
}

function outcome(operation: ScheduledOperation, terminal: boolean): Outcome {
  if (operation.status === 'submitting' && terminal) return 'unknown'
  if (operation.reason && ['receipt-unverified', 'submission-uncertain', 'previous-submission-uncertain',
    'scope-unverified', 'target-unverified', 'not-attempted'].includes(operation.reason)) return 'unknown'
  if (operation.status !== 'succeeded') return operation.status
  return operation.tool === WECHAT_SEND_TOOL ? 'submitted' : operation.delivery?.confirmation ?? 'succeeded'
}

// Present recorded facts only. Never match attempts by recipient alone, or consult the plan.
export function scheduledOperationRows(run: Run): OperationRow[] {
  const terminal = terminalScheduledRuns.has(run.status)
  const rows = (run.operations ?? []).map((operation, index) => ({ operation, position: index + 1,
    outcome: outcome(operation, terminal), channel: sendChannel(operation), superseded: false }))
  const later = new Set<string>()
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!
    const { tool, wechatItem, replayKey, impact } = row.operation
    const identity = tool === WECHAT_SEND_TOOL ? wechatItem : replayKey
    if (!row.channel || !identity || impact === 'auxiliary') continue
    const key = `${tool}:${identity}`
    row.superseded = later.has(key) && (row.outcome === 'failed' || row.outcome === 'not-executed')
    if (row.operation.status !== 'not-executed') later.add(key)
  }
  return rows
}

export function scheduledSendProblems(rows: OperationRow[]): string[] {
  const messages = new Set<string>()
  for (const { operation, channel, outcome, superseded } of rows) {
    if (!channel || superseded || operation.impact === 'auxiliary') continue
    if (outcome === 'failed') messages.add(`${channel}发送失败`)
    if (outcome === 'not-executed' && operation.reason && ['wechat-unbound', 'wechat-rebind', 'wechat-no-context',
      'connection-unavailable', 'authentication-required'].includes(operation.reason)) messages.add(`${channel}未发送`)
  }
  return [...messages]
}
