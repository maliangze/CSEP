import { z } from 'zod'
import { connectorNames, type ConnectorId } from './connectors'

export function connectorLookupAction(name: string): { kind: 'schema' | 'reference'; label: string } | undefined {
  const match = /^(.+)_(schema|reference)$/.exec(name)
  if (!match) return
  const connector = match[1].replaceAll('_', '-')
  if (!Object.hasOwn(connectorNames, connector)) return
  const product = connectorNames[connector as ConnectorId]
  return match[2] === 'schema'
    ? { kind: 'schema', label: `查看${product}操作的参数` }
    : { kind: 'reference', label: `阅读${product}操作说明` }
}

export const DINGTALK_SEND_STATUS_ACTION = '查询钉钉消息的发送状态'

export const toolProgressText = z.string().trim().min(1).max(96).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u)
export function scheduleCreationToolLabel(title: unknown): string {
  const name = typeof title === 'string' ? toolProgressText.safeParse(title.trim().slice(0, 60)).data : undefined
  return name ? `创建定时任务「${name}」` : '创建定时任务'
}
const omitsInternalReferences = (text: string) =>
  !/\b[a-z\d]{16,}\b|\b\d{7,}\b|\S+\.(?:md|txt|json|csv|xlsx?|docx?|pdf|png|jpe?g)\b/i.test(text)
export const arrangementToolSummary = z.string().trim().min(1).max(40)
  .regex(/^[\p{L}\p{M}\p{N} .·'’-]+$/u)
  .refine(text => omitsInternalReferences(text) && !/用于|已经|已完成|已发送|已提交|等待确认|^正在/.test(text))
export const arrangementWebSearchQuery = z.string().trim().min(1).max(93)
  .regex(/^[\p{L}\p{M}\p{N} .·'’%％,，、+-]+$/u)
  .refine(omitsInternalReferences)
export const arrangementToolDetailSchema = z.object({
  summary: arrangementToolSummary.optional(),
  label: toolProgressText.optional(),
  target: toolProgressText.optional(),
  sendTo: z.enum(['person', 'group', 'recipient']).optional(),
})
export type ArrangementToolDetail = z.infer<typeof arrangementToolDetailSchema>

export const toolDeliveryConfirmationSchema = z.enum(['submitted', 'confirmed'])

const failureMessages: Readonly<Record<string, string>> = {
  'invalid-arguments': '工具参数有误。',
  'unknown-tool': '当前执行环境未提供此工具。',
  'policy-denied': '当前任务的权限不允许这项操作。',
  'not-executed': '工具未执行。',
  'browser-rate-limited': '网站限制了自动访问。',
  'browser-http-error': '网站返回了错误页面。',
  'browser-network-error': '浏览器无法连接到网站。',
  'browser-launch-failed': '本机浏览器启动失败。',
  'browser-session-timeout': '浏览器操作超时。',
  'authentication-required': '连接器账号的登录授权已失效。',
  'permission-denied': '当前连接器账号没有执行这项操作的权限。',
  'resource-not-found': '未找到要操作的资源。',
  'connection-unavailable': '连接器当前不可用。',
  'target-unverified': '无法核实操作对象。',
  'scope-unverified': '无法核实本次操作的授权范围。',
  'approval-timeout': '确认超时，操作未执行。',
  'approval-denied': '未获批准，操作未执行。',
  'approval-cancelled': '任务已停止，操作未执行。',
}

/** Only known runtime reason codes become user-facing details. */
export function arrangementToolFailureMessage(reason: unknown): string | undefined {
  return typeof reason === 'string' && Object.hasOwn(failureMessages, reason) ? failureMessages[reason] : undefined
}
