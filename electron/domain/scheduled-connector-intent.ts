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

export function missingScheduledConnectors(goal: string, plan: ScheduledWorkPlan, catalog?: ScheduledConnectorCatalog): ConnectorId[] {
  const allowed = new Set(catalog?.connectors.filter(entry => entry.authorization).map(entry => entry.id))
  const instructions = [goal, ...(plan.kind === 'arrangement' ? plan.nodes.map(node => node.instruction) : [plan.instruction])]
  return (Object.keys(connectors) as ConnectorId[]).filter(id => {
    if (allowed.has(id)) return false
    const prefix = id.replaceAll('-', '_')
    const namespace = `c${createHash('sha256').update(`${id}:${id}`).digest('hex').slice(0, 18)}`
    const tool = new RegExp(`(?:^|[^a-z0-9_])(?:${prefix}_(?:execute|schema|reference|discover|call)|mcp__(?:${prefix}|${namespace})__[a-z0-9_]+)(?![a-z0-9_])`, 'i')
    const explicitUse = new RegExp(`(?:^|[，。；、：;:\\n])\\s*(?:请\\s*)?(?:使用|通过|调用|use\\s+|via\\s+)(?:已授权的|已连接的|已绑定的)?\\s*(?:${connectors[id]})(?:连接器|工具|\\b|(?=[^a-z\\d]|$))`, 'i')
    return plan.completionRequirements?.some(item => tool.test(item.tool)) ||
      plan.assessmentItems?.some(item => item.kind === 'external' && item.tool && tool.test(item.tool)) ||
      instructions.some(text => tool.test(text) || explicitUse.test(text))
  })
}
