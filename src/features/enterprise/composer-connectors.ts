import { WANGDIANTONG_NAME, type ConnectorId } from '../../shared/connectors'

export const composerConnectorNames: Record<ConnectorId, string> = {
  dingtalk: '钉钉',
  feishu: '飞书',
  wecom: '企业微信',
  douyin: '抖音',
  tmeet: '腾讯会议',
  qqmail: 'QQ 邮箱',
  'mail-assistant': '邮件助手',
  kdocs: '金山文档',
  github: 'GitHub',
  yutong: '宇彤云 OS',
  wangdiantong: WANGDIANTONG_NAME,
  'cad-toolbox': 'CAD 建模工具箱',
  database: '数据库',
}

export function withComposerConnector(text: string, connectorId?: ConnectorId): string {
  const prompt = text.trim()
  return prompt && connectorId ? `请使用${composerConnectorNames[connectorId]}连接器完成以下需求：\n\n${prompt}` : prompt
}
