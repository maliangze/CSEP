import { win32 } from 'node:path'
import { arrangementToolSummary, arrangementWebSearchQuery, connectorLookupAction, DINGTALK_SEND_STATUS_ACTION, scheduleCreationToolLabel, toolDeliveryConfirmationSchema, toolProgressText, type ArrangementToolDetail } from '../../src/shared/arrangement-tool-progress'
import { conversationScheduleToolInput, CREATE_SCHEDULED_TASK_TOOL } from '../../src/shared/scheduled-creation'
import { selectScheduledDeliveryEvent } from '../../src/shared/scheduled-delivery-evidence'
import { scheduledDingTalkActionLabels } from '../../src/shared/scheduled-tasks'
import type { TaskExecutionEvent } from '../../src/shared/types'
import { redactModelTraceText } from '../common/redact'
import { normalizeConnectorJsonArgs } from './connector-command'
import { evaluateDingTalkCommand, matchDingTalkMessageSend, matchDingTalkReadCommand } from './dingtalk-command'

const dingTalkActions: Readonly<Record<string, string>> = {
  ...scheduledDingTalkActionLabels,
  'aisearch person': '查找钉钉联系人',
  'aisearch enterprise': '搜索钉钉企业内容',
  'contact user get-self': '查看当前钉钉账号',
  'contact user get': '查看钉钉联系人资料',
  'contact user search': '查找钉钉联系人',
  'contact user search-mobile': '按手机号查找钉钉联系人',
  'contact dept search': '查找钉钉部门',
  'contact dept get-info': '查看钉钉部门资料',
  'chat +chat-search': '查找钉钉群聊',
  'chat +chat-members-list': '查看钉钉群成员',
  'chat +unread-chats': '查看钉钉未读会话',
  'chat +conversation-list': '列出钉钉会话',
  'chat +chat-messages': '读取钉钉会话消息',
  'chat message list-all': '读取钉钉消息',
  'chat +messages-query-send-status': DINGTALK_SEND_STATUS_ACTION,
}

const dingTalkLookupTopics: Readonly<Record<string, string>> = {
  chat: '钉钉消息', contact: '钉钉通讯录', aisearch: '钉钉搜索', aitable: '钉钉 AI 表格',
}

// Search entry points advertised by the built-in browser. A query on another site is just page navigation.
const browserSearchParameters: Readonly<Record<string, string>> = {
  'www.baidu.com/s': 'wd',
  'cn.bing.com/search': 'q',
  'weixin.sogou.com/weixin': 'query',
}

function displayText(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 96) return
  const safe = redactModelTraceText(value)
  if (safe.includes('[redacted]') || safe.includes('[binary data omitted]')) return
  return toolProgressText.safeParse(safe).data
}

function browserPageLabel(value: unknown, action: string): string | undefined {
  if (typeof value !== 'string' || value.length > 4096 || !/^https?:\/\//i.test(value) || !URL.canParse(value)) return
  const url = new URL(value)
  const route = url.hostname + url.pathname.replace(/\/$/, '')
  const searchParameter = Object.hasOwn(browserSearchParameters, route) ? browserSearchParameters[route] : undefined
  if (searchParameter && !url.username && !url.password && !url.port) {
    const queries = url.searchParams.getAll(searchParameter)
    const query = queries.length === 1 ? arrangementWebSearchQuery.safeParse(displayText(queries[0])).data : undefined
    if (query) return `搜索 ${query}`
  }
  return displayText(`${action} ${url.hostname}`)
}

function displayName(value: unknown): string | undefined {
  const name = arrangementToolSummary.safeParse(displayText(value)).data
  if (name && /^[\p{L}\p{M}][\p{L}\p{M} ·'’-]*$/u.test(name)) return name
}

function dingTalkAction(path: string): string | undefined {
  return Object.hasOwn(dingTalkActions, path) ? dingTalkActions[path] : undefined
}

function lookupLabel(name: string, path: unknown): string | undefined {
  const lookup = connectorLookupAction(name)
  if (!lookup) return
  if (typeof path !== 'string' || !name.startsWith('dingtalk_')) return lookup.label
  const topic = lookup.kind === 'schema' ? path.trim().replace(/\s+/g, ' ') : /^references\/([a-z-]+)\.md$/.exec(path)?.[1]
  if (!topic) return lookup.label
  const product = Object.hasOwn(dingTalkLookupTopics, topic) ? dingTalkLookupTopics[topic] : undefined
  if (lookup.kind === 'reference') return product ? `阅读${product}操作说明` : lookup.label
  const action = dingTalkAction(topic)
  return action ? `查看${action}的参数` : product ? `查看${product}操作的参数` : lookup.label
}

/** Only a matching successful contact lookup can establish the name behind a send ID. Scoped to one node attempt. */
function trackDingTalkRecipients() {
  const pending = new Map<string, string>()
  const names = new Map<string, string | undefined>()
  return {
    observe(event: TaskExecutionEvent) {
      if (event.type === 'message_end' && !pending.size) return
      const entry = selectScheduledDeliveryEvent(event)?.data.entry
      if (entry?.kind === 'contact-call') {
        const name = displayName(entry.target)
        if (name) pending.set(entry.id, name)
      } else if (entry?.kind === 'contact-result' && pending.get(entry.id) === entry.target) {
        pending.delete(entry.id)
        if (!names.has(entry.recipient)) names.set(entry.recipient, entry.target)
        else if (names.get(entry.recipient) !== entry.target) names.set(entry.recipient, undefined)
      }
    },
    nameFor: (id: string) => names.get(id),
  }
}

/** One tracker per run, shared by conversation turns and arrangement node attempts. */
export function trackToolProgress() {
  const recipients = trackDingTalkRecipients()
  const sends = new Set<string>()
  const pendingDeliveries = new Map<string, string>()
  return (event: TaskExecutionEvent): TaskExecutionEvent => {
    const raw = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : {}
    if (event.type === 'message_end' || (event.type === 'tool_execution_start' && raw.toolName === 'dingtalk_execute')) recipients.observe(event)
    if (event.type === 'tool_execution_start') {
      const { toolSummary: _summary, toolLabel: _label, ...data } = raw
      const toolDetail = describeArrangementTool(raw, recipients.nameFor)
      if (toolDetail.sendTo && typeof raw.toolId === 'string') sends.add(raw.toolId)
      return { ...event, data: { ...data, toolDetail } }
    }
    if (event.type !== 'tool_execution_end') return event
    const { deliveryReference, confirmedDeliveryReference, deliveryConfirmation, ...data } = raw
    const confirmation = toolDeliveryConfirmationSchema.safeParse(deliveryConfirmation).data
    const startedSend = typeof raw.toolId === 'string' && sends.delete(raw.toolId)
    if (confirmation && (deliveryReference === undefined || startedSend)) data.deliveryConfirmation = confirmation
    if (startedSend && typeof raw.toolId === 'string' && typeof deliveryReference === 'string' && confirmation === 'submitted') {
      pendingDeliveries.set(deliveryReference, raw.toolId)
    }
    if (typeof confirmedDeliveryReference === 'string') {
      const toolId = pendingDeliveries.get(confirmedDeliveryReference)
      if (toolId) {
        data.confirmedToolId = toolId
        pendingDeliveries.delete(confirmedDeliveryReference)
      }
    }
    return { ...event, data }
  }
}

/** Build display metadata from known inputs. Never copy an arbitrary tool input or message body. */
function describeArrangementTool(data: Record<string, unknown>, recipientName?: (id: string) => string | undefined): ArrangementToolDetail {
  const { toolName, toolLabel } = data
  const input = data.input as Record<string, unknown> | null | undefined
  const lookup = typeof toolName === 'string' ? lookupLabel(toolName, input?.path) : undefined
  if (lookup) return { label: lookup }
  if (toolName === CREATE_SCHEDULED_TASK_TOOL) {
    const title = conversationScheduleToolInput.safeParse(input).data?.candidate?.task.title
    return { label: scheduleCreationToolLabel(displayText(title)) }
  }
  if (toolName === 'read') {
    const name = typeof input?.path === 'string' && !/[\\/]$/.test(input.path) ? win32.basename(input.path) : ''
    const label = name && name !== '.' && name !== '..' ? displayText(`读取 ${name}`) : undefined
    return { label: label ?? '读取文件' }
  }
  if (toolName === 'mcp__playwright__browser_navigate') {
    return { label: browserPageLabel(input?.url, '打开网页') ?? '打开网页' }
  }
  if (toolName === 'mcp__playwright__browser_read_public_pages') {
    const urls = input?.urls
    if (!Array.isArray(urls) || !urls.length || urls.length > 8) return { label: '并行读取公开网页' }
    const labels = urls.map(url => browserPageLabel(url, '读取网页'))
    const label = labels.every(Boolean) ? displayText(labels.join('、')) : undefined
    return { label: label ?? `读取 ${urls.length} 个公开网页` }
  }
  const summary = arrangementToolSummary.safeParse(displayText(data.toolSummary)).data
  const label = typeof toolLabel === 'string' && !/[:：](?:execute|schema|reference)$/i.test(toolLabel) ? displayText(toolLabel) : undefined
  const detail: ArrangementToolDetail = { ...(summary ? { summary } : {}), ...(label && label !== toolName ? { label } : {}) }
  if (toolName !== 'dingtalk_execute') return detail
  if (!Array.isArray(input?.args) || !input.args.every(arg => typeof arg === 'string')) return detail
  let args: string[]
  try { args = normalizeConnectorJsonArgs(input.args) } catch { return detail }
  const decision = evaluateDingTalkCommand(input.args)
  if (decision?.kind === 'approval' && decision.summary.kind === 'dingtalk-message') {
    const target = displayName(decision.summary.target)
    return { sendTo: decision.summary.targetType, ...(target ? { target } : {}) }
  }
  const flagIndex = args.findIndex(arg => arg.startsWith('-'))
  const path = args.slice(0, flagIndex === -1 ? args.length : flagIndex).join(' ')
  if (path === 'chat message send') {
    const send = matchDingTalkMessageSend(args)
    const target = send?.person ? recipientName?.(send.person) : undefined
    // The display fallback does not change how this command's delivery is confirmed.
    if (summary && (!target || (summary.includes(target) && /发送|回复/.test(summary)))) return detail
    return { label: target ? `给${target}发送消息` : '发送钉钉消息' }
  }
  if (path === 'chat message query-send-status') return summary ? detail : { label: DINGTALK_SEND_STATUS_ACTION }
  if (path === 'chat +messages-send') {
    const send = matchDingTalkMessageSend(args)
    if (!send) return { sendTo: 'recipient' }
    const target = send.person ? recipientName?.(send.person) : undefined
    return { sendTo: send.group ? 'group' : 'person', target,
      ...(send.action === '发送文件' ? { label: send.action } : {}) }
  }
  const action = dingTalkAction(path)
  if (!action) return detail
  const search = matchDingTalkReadCommand(args)
  const query = displayName(search?.fields.get('--query'))
  if (!query) return { label: action }
  return { label: action === '查找钉钉联系人' ? `查找${query}` : `${action} ${query}` }
}
