import { createHash } from 'node:crypto'
import type { ConnectorId } from '../../src/shared/connectors'
import type { ScheduledConnectorCatalog, ScheduledWorkPlan } from '../../src/shared/scheduled-tasks'

const connectors: Record<ConnectorId, string> = {
  dingtalk: '钉钉|DingTalk', feishu: '飞书|Feishu|Lark', wecom: '企业微信|WeCom', douyin: '抖音|Douyin',
  tmeet: '腾讯会议|Tencent Meeting', qqmail: 'QQ邮箱|QQ 邮箱|QQMail', 'mail-assistant': '邮件助手|Mail Assistant',
  kdocs: '金山文档|KDocs', github: 'GitHub', 'cad-toolbox': 'CAD 建模工具箱|CAD Toolbox',
  database: '数据库(?:连接器|工具)|PostgreSQL|TimescaleDB|MySQL|MariaDB|SQLite|Oracle',
  yutong: '宇彤云 OS|宇彤云|Yutong',
  wangdiantong: '旺店通旗舰版 ERP|旺店通旗舰版|旺店通|Wangdiantong',
}

// A command can follow a time or condition within a clause. Ignore quoted payloads
// and negated mentions only for prose; structured tool dependencies always win.
function actionClauses(text: string): string[] {
  return text.replace(/“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|"[^"\n]*"/gu, ' ')
    .split(/[。；、：！？;:!?\n]/u)
}

const nonAction = /(?:不|不要|不必|无需|不得|不允许|禁止|请勿|勿|避免|如何|怎样|是否|示例|例如)\s*(?:再|直接|实际|自动|尝试|继续|去|可|要|需|用){0,3}\s*$|\b(?:not|never|don't|without|how to|avoid)\s+(?:\w+\s+){0,3}$/iu

// Bind the verb to the channel. A message history or a product name in the payload
// is not a request to use that product.
const delivery = /(?:发送|推送|转发|通知|私信|私聊|发(?=给|至|到|一|个|条|消息|通知|邮件|文件))(?!过|的|记录|历史|模板)/u
const message = /^\s*(?:私聊消息|群消息|消息|私信|通知|邮件)(?!记录|模板|示例|草稿|历史)/u

function negatedDelivery(prefix: string): boolean {
  return nonAction.test(prefix.replace(/[给向对][^改再而]{1,40}$/u, ''))
}

function requestsConnector(clauses: string[], id: ConnectorId): boolean {
  const channel = `(?:${connectors[id]})(?![a-z0-9_])`
  const pause = new RegExp(`((?:在|用)\\s*${channel}\\s*(?:上|中|里)?)\\s*[,，]\\s*`, 'gi')
  const use = new RegExp(`(使用|通过|调用|\\b(?:use|via)\\s+|用|在|发(?:送)?(?:一条|一封|一则)?)\\s*(?:已授权的|已连接的|已绑定的)?\\s*${channel}|${channel}(?=\\s*(?:私聊|私信|群发)(?!记录|历史|模板|消息))`, 'gi')
  for (const sentence of clauses) for (const clause of sentence.replace(pause, '$1').split(/[,，]/u)) {
    for (const match of clause.matchAll(use)) {
      const verb = match[1] ?? ''
      const before = clause.slice(0, match.index)
      if (verb.startsWith('发') ? negatedDelivery(before) : nonAction.test(before)) continue
      const tail = clause.slice(match.index + match[0].length)
      if (/(?:撰写|编写|写|介绍|讲解|关于)/u.test(before) && /(?:的|操作)(?:教程|指南|说明|示例|方法)/u.test(tail)) continue
      if (verb === '用' || verb === '在') {
        const send = delivery.exec(tail)
        if (!send) continue
        const beforeSend = tail.slice(0, send.index)
        if (!/(?:通过|改用|使用|调用)/u.test(beforeSend) && !negatedDelivery(beforeSend)) return true
      } else if (!verb.startsWith('发') || message.test(tail)) return true
    }
  }
  return false
}

export function scheduledConnectorDependencies(goal: string, plan: ScheduledWorkPlan): ConnectorId[] {
  const instructions = [goal, ...(plan.kind === 'arrangement' ? plan.nodes.map(node => node.instruction) : [plan.instruction])]
  const clauses = instructions.flatMap(actionClauses)
  return (Object.keys(connectors) as ConnectorId[]).filter(id => {
    if (plan.requiredConnectors?.includes(id)) return true
    const prefix = id.replaceAll('-', '_')
    const namespace = `c${createHash('sha256').update(`${id}:${id}`).digest('hex').slice(0, 18)}`
    const tool = new RegExp(`(?:^|[^a-z0-9_])(?:${prefix}_(?:execute|schema|reference|discover|call)|mcp__(?:${prefix}|${namespace})__[a-z0-9_]+)(?![a-z0-9_])`, 'i')
    return plan.completionRequirements?.some(item => tool.test(item.tool)) ||
      plan.assessmentItems?.some(item => item.kind === 'external' && item.tool && tool.test(item.tool)) ||
      instructions.some(text => tool.test(text)) || requestsConnector(clauses, id)
  })
}

export function missingScheduledConnectors(goal: string, plan: ScheduledWorkPlan, catalog?: ScheduledConnectorCatalog): ConnectorId[] {
  const allowed = new Set(catalog?.connectors.filter(entry => entry.authorization).map(entry => entry.id))
  return scheduledConnectorDependencies(goal, plan).filter(id => !allowed.has(id))
}
