import { z } from 'zod'
import type { MailAssistantCredentials } from './mail-assistant'
import { wecomChannelStateSchema } from './wecom-channel'

export const connectorIdSchema = z.enum(['dingtalk', 'feishu', 'wecom', 'douyin', 'tmeet', 'qqmail', 'mail-assistant', 'kdocs', 'github', 'cad-toolbox', 'database', 'yutong', 'wangdiantong'])
export type ConnectorId = z.infer<typeof connectorIdSchema>
export const connectorStateSchema = z.object({
  id: connectorIdSchema,
  status: z.enum(['disconnected', 'preparing', 'authorizing', 'connected', 'error']),
  dependency: z.object({ phase: z.enum(['downloading', 'verifying']), received: z.number().int().nonnegative(), total: z.number().int().positive() }).optional(),
  connectedAt: z.number().optional(),
  phase: z.enum(['setup', 'authorization']).optional(),
  coverage: z.enum(['documents', 'workspace', 'messaging', 'social', 'meetings', 'mail', 'development']).optional(),
  readOnly: z.boolean().optional(),
  accountLabel: z.string().max(256).optional(),
  error: z.string().optional(),
  notice: z.string().optional(),
  unavailable: z.boolean().optional(),
  canDisconnect: z.boolean().optional(),
  wecomChannel: wecomChannelStateSchema.optional(),
  douyinQr: z.object({ png: z.string().max(174764).regex(/^[a-z0-9+/]+={0,2}$/i), expiresAt: z.number().int().positive() }).optional(),
})
export type ConnectorState = z.infer<typeof connectorStateSchema>

export const qqMailCredentialsSchema = z.object({
  email: z.string().trim().toLowerCase().max(254).regex(/^[a-z0-9][a-z0-9._-]*@(qq|foxmail)\.com$/),
  authorizationCode: z.string().trim().regex(/^[a-zA-Z]{16}$/),
}).strict()
export type QQMailCredentials = z.infer<typeof qqMailCredentialsSchema>

export const gitHubCredentialsSchema = z.object({
  token: z.string().trim().min(20).max(512).regex(/^(github_pat_|ghp_)[A-Za-z0-9_]+$/),
  readOnly: z.boolean(),
}).strict()
export type GitHubCredentials = z.infer<typeof gitHubCredentialsSchema>
const databaseHost = z.string().trim().min(1).max(253)
const databaseUser = z.string().trim().min(1).max(128)
const databasePassword = z.string().max(2048)
const databasePort = z.number().int().min(1).max(65535)
const databaseName = z.string().trim().min(1).max(128)
const databaseNetworkFields = { host: databaseHost, port: databasePort, user: databaseUser, password: databasePassword, readOnly: z.boolean() }
export const databaseCredentialsSchema = z.discriminatedUnion('type', [
  z.object({ type: z.enum(['postgres', 'timescaledb']), ...databaseNetworkFields, database: databaseName }).strict(),
  z.object({ type: z.enum(['mysql', 'mariadb']), ...databaseNetworkFields, database: databaseName }).strict(),
  z.object({ type: z.literal('sqlite'), databasePath: z.string().trim().min(1).max(4096), readOnly: z.boolean() }).strict(),
  z.object({ type: z.literal('oracle'), ...databaseNetworkFields, serviceName: databaseName }).strict(),
])
export type DatabaseCredentials = z.infer<typeof databaseCredentialsSchema>
export const databaseTypeNames: Record<DatabaseCredentials['type'], string> = {
  postgres: 'PostgreSQL', timescaledb: 'TimescaleDB', mysql: 'MySQL', mariadb: 'MariaDB', sqlite: 'SQLite', oracle: 'Oracle',
}
export const yutongCredentialsSchema = z.object({
  apiKey: z.string().trim().min(13).max(512).regex(/^ytos_[A-Za-z0-9_-]+$/),
}).strict()
export type YutongCredentials = z.infer<typeof yutongCredentialsSchema>
const applicationField = z.string().trim().min(1).max(256).regex(/^[^\s\p{Cc}]+$/u)
export const wangdiantongCredentialsSchema = z.object({
  environment: z.enum(['production', 'test']).default('production'),
  sid: applicationField,
  appKey: applicationField,
  appSecret: z.string().trim().max(512).regex(/^[^:\s\p{Cc}]+:[^:\s\p{Cc}]+$/u),
}).strict()
export type WangdiantongCredentials = z.infer<typeof wangdiantongCredentialsSchema>
export const WANGDIANTONG_NAME = '旺店通旗舰版 ERP'
export const connectorNames: Record<ConnectorId, string> = {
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
export const WANGDIANTONG_CREDENTIALS_INVALID = '请输入环境、卖家账号、AppKey 和 secret:salt 格式的 AppSecret。'
export type ConnectorCredentials = MailAssistantCredentials | GitHubCredentials | DatabaseCredentials | YutongCredentials | WangdiantongCredentials
