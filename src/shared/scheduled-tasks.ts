import { z } from 'zod'
import { browserWorkspaceDisplayUrl, browserWorkspaceSourceUrls, reconcileWebsiteSource } from './browser-workspace'
import { isScheduledWebsiteSource } from './browser-navigation'

export function scheduledWebsiteSources(input: ScheduleInput): string[] {
  if (input.mode === 'empty-text' || input.localWorkspaceIdentity || input.workspaceIdentity) return []
  if (!input.browserSources?.length) return []
  const targets = browserWorkspaceSourceUrls(input.goal).filter(isScheduledWebsiteSource)
  return [...new Set(input.browserSources.filter(isScheduledWebsiteSource).map(source => reconcileWebsiteSource(source, targets)))]
}
import type { ArrangementDeliverable, ArrangementMediaRequirement } from './types'
import type { ImageRequestedSpec } from './media-spec-contract'
import type { ScheduledCreation } from './scheduled-creation'
import type { ScheduledFollowup, ScheduledOutputRequirement } from './scheduled-output-requirements'
import { scheduledWechatIntentSchema, type ScheduledWechatIntent } from './scheduled-wechat-delivery'
import { isValidCron, latestCronTime } from './cron-schedule'
import { scheduledDataRangeSchema, type ResolvedScheduledDataRange } from './scheduled-data-range'
import { connectorIdSchema, type ConnectorId } from './connectors'

export const scheduledConnectorToolSchema = z.object({
  connectorId: connectorIdSchema,
  kind: z.enum(['command', 'mcp']),
  name: z.string().min(1).max(64),
  label: z.string().min(1).max(256),
  description: z.string().max(8000),
  promptSnippet: z.string().max(8000),
  parameters: z.record(z.string(), z.unknown()),
  commandKind: z.enum(['reference', 'schema', 'execute']).optional(),
  serverName: z.string().max(20).optional(),
  originalToolName: z.string().max(128).optional(),
  readOnly: z.boolean().optional(),
}).strict().superRefine((tool, context) => {
  if (tool.kind === 'command' && !tool.commandKind) context.addIssue({ code: 'custom', path: ['commandKind'], message: 'Missing command kind' })
  if (tool.kind === 'mcp' && (!tool.serverName || !tool.originalToolName)) context.addIssue({ code: 'custom', path: ['serverName'], message: 'Missing MCP source identity' })
})
export type ScheduledConnectorTool = z.infer<typeof scheduledConnectorToolSchema>
export const scheduledConnectorAuthorizationSchema = z.object({
  account: z.string().regex(/^[a-f0-9]{64}$/),
  remote: z.boolean(),
}).strict()
export const scheduledConnectorCatalogSchema = z.object({
  version: z.literal(1),
  connectors: z.array(z.object({ id: connectorIdSchema, revision: z.string().min(1).max(4096),
    authorization: scheduledConnectorAuthorizationSchema.optional(), tools: z.array(scheduledConnectorToolSchema).max(512) }).strict()).max(connectorIdSchema.options.length),
}).strict().superRefine((catalog, context) => {
  if (new Set(catalog.connectors.map(item => item.id)).size !== catalog.connectors.length) context.addIssue({ code: 'custom', path: ['connectors'], message: 'Duplicate connector' })
  const names = new Set<string>()
  for (const connector of catalog.connectors) for (const tool of connector.tools) {
    if (tool.connectorId !== connector.id || names.has(tool.name)) context.addIssue({ code: 'custom', path: ['connectors'], message: 'Invalid connector tool ownership' })
    names.add(tool.name)
  }
  const bytes = new TextEncoder().encode(JSON.stringify(catalog)).byteLength
  if (bytes > 1_500_000) context.addIssue({ code: 'custom', message: 'Connector catalog exceeds the storage limit' })
})
export type ScheduledConnectorCatalog = z.infer<typeof scheduledConnectorCatalogSchema>
export type ScheduledConnectorEntry = ScheduledConnectorCatalog['connectors'][number]
export type ScheduledConnectorRevisions = Partial<Record<ConnectorId, string>>

export const recurrenceSchema = z.union([
  z.object({ frequency: z.enum(['once', 'daily', 'weekly', 'monthly']), interval: z.number().int().min(1).max(365) }).strict(),
  z.object({ frequency: z.literal('cron'), interval: z.literal(1), expression: z.string().trim().min(1).max(200).refine(isValidCron, '时间规则无效'),
    preset: z.enum(['hourly', 'daily', 'weekly', 'custom']), description: z.string().trim().min(1).max(2000).optional() }).strict(),
])
export type RecurrenceRule = z.infer<typeof recurrenceSchema>
export const scheduleTimeRequestSchema = z.object({ requestId: z.string().uuid(), description: z.string().trim().min(1).max(2000),
  subscriptionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), modelId: z.string().trim().min(1).max(160),
  timezone: z.string().min(1).max(128).refine(value => { try { new Intl.DateTimeFormat('en', { timeZone: value }); return true } catch { return false } }),
}).strict()
export const scheduleTimeResultSchema = z.union([
  z.object({ status: z.literal('ready'), expression: z.string().trim().min(1).max(200).refine(isValidCron) }).strict(),
  z.object({ status: z.literal('blocked'), reasons: z.array(z.string().trim().min(1).max(1000)).min(1).max(10) }).strict(),
])
export type ScheduleTimeRequest = z.infer<typeof scheduleTimeRequestSchema>
export type ScheduleTimeResult = z.infer<typeof scheduleTimeResultSchema>

// Legacy file-action configuration is kept so stored snapshots remain readable.
const emptyTextFilenameSchema = z.string().trim().max(160)
  .refine(value => /^[^<>:"/\\|?*]+\.txt$/i.test(value)
    && [...value].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)
    && !/^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])\s*(?:\.|$)/i.test(value), '请输入有效的 .txt 文件名，不含目录')
export const scheduledGeneralUnavailable = '通用助手未获得所选模型的使用授权，请检查员工订阅及其允许使用的模型。'
export const emptyTextActionSchema = z.union([z.object({ naming: z.literal('fixed'), filename: emptyTextFilenameSchema }).strict(),
  z.object({ naming: z.enum(['scheduled', 'started']) }).strict()])
const scheduleIdentity = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const scheduleModel = z.string().trim().min(1).max(160)
export const scheduledActionSchema = z.object({
  kind: z.literal('dingtalk-message'),
  targetType: z.enum(['person', 'group']),
  targetId: z.string().trim().regex(/^[A-Za-z0-9_][A-Za-z0-9_+=:/.-]{0,255}$/),
  body: z.string().min(1).max(4000).refine(value => !!value.trim()
    && ![...value].some(character => { const code = character.charCodeAt(0); return code < 32 && ![9, 10, 13].includes(code) || code === 127 })
    && !value.includes('!['), '请输入不含内嵌图片的消息正文'),
}).strict()
const scheduledActionsSchema = z.array(scheduledActionSchema).min(1).max(50).refine(actions =>
  new Set(actions.map(action => JSON.stringify(action))).size === actions.length, '同一收件目标和正文不能重复配置')
export type ScheduledAction = z.infer<typeof scheduledActionSchema>
export const scheduledActionGrantSchema = z.object({ revision: z.number().int().positive(), connectionRevision: z.string().min(1).max(512) }).strict()
export type ScheduledActionGrant = z.infer<typeof scheduledActionGrantSchema>
export const scheduledActionResultSchema = z.object({
  index: z.number().int().min(0).max(49), status: z.enum(['submitting', 'succeeded', 'not-executed', 'unknown']),
  receipt: z.string().min(1).max(512).optional(),
}).strict()
export type ScheduledActionResult = z.infer<typeof scheduledActionResultSchema>
export const scheduledDingTalkActionLabels = {
  'report +inbox-list': '查询收件日志',
  'report inbox list': '查询收件日志',
  'report +outbox-list': '查询发件日志',
  'report outbox list': '查询发件日志',
  'report entry get': '读取日志详情',
  'report entry stats': '读取日志已读统计',
  'report +report-latest': '读取最近日志',
  'report +template-search': '搜索日志模板',
  'report template list': '列出日志模板',
  'report template get': '读取日志模板',
  'contact dept list-children': '列出钉钉子部门',
  'contact dept list-members': '列出钉钉部门成员',
  'calendar event list': '查询钉钉日程',
  'calendar book list': '列出钉钉日历',
  'calendar book get': '读取钉钉日历',
  'todo task list': '查询钉钉待办',
  'todo task list-sub': '查询钉钉子待办',
  'todo comment list': '查询钉钉待办评论',
  'aitable base search': '搜索 AI 表格',
  'aitable base list': '列出 AI 表格',
  'aitable base get': '读取 AI 表格',
  'aitable table get': '读取数据表',
  'aitable table list': '列出数据表',
  'aitable field get': '读取字段配置',
  'aitable field list': '列出字段',
  'aitable +field-get': '读取字段配置',
  'aitable record get': '读取指定记录',
  'aitable record list': '列出记录',
  'aitable record query': '查询记录',
  'aitable record stats': '统计记录',
  'aitable record group-stats': '按组统计记录',
  'aitable psql': '运行表格 SQL',
  'aitable record create': '新增记录',
  'aitable record update': '更新记录',
  'aitable record delete': '删除记录',
  'chat +dm': '发送单聊消息',
  'chat +messages-send': '发送钉钉消息',
  'chat +send-to-group': '发送群消息',
} as const
type ScheduledDingTalkAction = keyof typeof scheduledDingTalkActionLabels
const scheduledDingTalkActionSchema = z.custom<ScheduledDingTalkAction>(value =>
  typeof value === 'string' && Object.hasOwn(scheduledDingTalkActionLabels, value))
const scheduledEvidenceText = z.string().trim().min(1).max(256).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u)
export const scheduledDeliveryReceiptSchema = z.object({
  action: scheduledEvidenceText, target: scheduledEvidenceText,
  confirmation: z.enum(['confirmed', 'submitted']),
  attachmentSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
}).strict()
export type ScheduledDeliveryReceipt = z.infer<typeof scheduledDeliveryReceiptSchema>
export const scheduledOperationSchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/), tool: z.string().max(120),
  replayKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  wechatItem: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  dingTalkAction: scheduledDingTalkActionSchema.optional(),
  status: z.enum(['submitting', 'succeeded', 'failed', 'unknown', 'not-executed']),
  target: z.string().max(256).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u).optional(),
  receipt: z.string().max(256).optional(),
  delivery: scheduledDeliveryReceiptSchema.optional().catch(undefined),
  impact: z.literal('auxiliary').optional().catch(undefined),
  browserHttpStatus: z.number().int().min(400).max(599).optional(),
  reason: z.enum(['not-attempted', 'scope-unverified', 'cancelled', 'connection-unavailable', 'target-unverified', 'platform-rejected', 'receipt-unverified', 'submission-uncertain', 'previous-submission-uncertain', 'file-not-published', 'interaction-required', 'authentication-required', 'website-authentication-required', 'resource-not-found', 'read-diagnostic-rejected', 'diagnostic-rejected', 'browser-redirect-unverified', 'wechat-unbound', 'wechat-rebind', 'wechat-no-context']).optional(),
}).strict()
export type ScheduledOperation = z.infer<typeof scheduledOperationSchema>
export const scheduledClientImagesSchema = z.object({
  generate: z.number().int().min(0).max(32).describe('Number of new images generated by the client without a reference.'),
  edit: z.number().int().min(0).max(32).describe('Number of images the client edits from an authorized reference.'),
}).strict().refine(value => value.generate + value.edit > 0 && value.generate + value.edit <= 32, 'Specify between 1 and 32 client image outputs.')
export type ScheduledClientImages = z.infer<typeof scheduledClientImagesSchema>
export const scheduledClientImagesMissing = '请明确客户端生图和参考图编辑各需交付几张；无需某项时填 0。'

/** A backstop for explicit wording; it does not infer quantities or treat PNG files as media jobs. */
export function mentionsCountedScheduledClientImages(text: string): boolean {
  return text.normalize('NFKC').split(/[。！？!?；;\r\n]+/u).some(sentence => {
    if (/(?:不(?:要|可|应|必|用|得|再|需要|允许)?|无需|禁止|避免|仅说明|只说明|讨论|解释|介绍|如何|怎样)\s*(?:实际\s*)?(?:调用|使用|启用|由客户端|客户端|生成|编辑|保存)/u.test(sentence)) return false
    return /(?:[0-9]+|[一二两三四五六七八九十]+)\s*张/u.test(sentence) &&
      /(?:图片|图像|配图|封面|内文图|插图|参考图|生图|\bmedia_generate_image\b)/u.test(sentence) &&
      /(?:客户端(?:的)?\s*(?:生图|生成|编辑|图像生成|图片生成|保存(?:并)?交付)|\bmedia_generate_image\b)/u.test(sentence)
  })
}
const scheduledPermissionsSchema = z.object({ preset: z.enum(['read-only', 'workspace-edit', 'full-local']), approvalMode: z.enum(['confirm-each', 'auto-approve']),
  unattendedFileAccess: z.literal(true).optional(),
}).strict().refine(value => !value.unattendedFileAccess || (value.preset === 'full-local' && value.approvalMode === 'auto-approve'))
type ScheduledPermissions = z.infer<typeof scheduledPermissionsSchema>

export const workspaceScheduledPermissions = { preset: 'workspace-edit', approvalMode: 'confirm-each' } as const
export const defaultScheduledPermissions = { preset: 'full-local', approvalMode: 'auto-approve', unattendedFileAccess: true } as const

export function hasScheduledFullFileAccess(permissions: ScheduledPermissions): boolean {
  return permissions.preset === 'full-local' && permissions.approvalMode === 'auto-approve' && permissions.unattendedFileAccess === true
}

// Neither a historical grant nor a later upgrade can authorize local access on its own.
export function scheduledFollowupFilePermission(source: ScheduledFollowup, occurrences: readonly ScheduledOccurrence[],
  definitions: readonly ScheduledDefinition[]): 'workspace-edit' | 'full-local' {
  const current = definitions.find(item => item.id === source.definitionId && !item.deleted)
  if (!current?.input?.permissions || !hasScheduledFullFileAccess(current.input.permissions)) return 'workspace-edit'
  const run = occurrences.find(item => item.id === source.occurrenceId && item.definitionId === source.definitionId &&
    item.taskId === source.taskId && item.status === 'completed')
  return run?.input?.permissions && hasScheduledFullFileAccess(run.input.permissions) ? 'full-local' : 'workspace-edit'
}

export function isWechatScheduledFileAccess(permissions: ScheduledPermissions): boolean {
  return hasScheduledFullFileAccess(permissions) || (permissions.preset === 'workspace-edit' && permissions.approvalMode === 'confirm-each')
}

const scheduleBaseSchema = z.object({
  name: z.string().trim().min(1).max(160),
  goal: z.string().trim().min(1).max(16000),
  browserSources: z.array(z.string().max(4096).refine(url =>
    url.startsWith('https://') && browserWorkspaceDisplayUrl(url) === url)).min(1).max(8).optional(),
  requiredFiles: z.array(z.string().trim().min(1).max(2000)).max(32).optional(),
  dataRange: scheduledDataRangeSchema.optional(),
  clientImages: scheduledClientImagesSchema.optional(),
  workDir: z.string().trim().min(1).max(1024).refine(value => /^(?:[A-Za-z]:[\\/]|\/|\\\\[^\\]+\\[^\\]+)/.test(value), '请选择绝对工作目录'),
  outputDirectory: z.object({ path: z.string().trim().min(1).max(1024), identity: z.string().max(120).optional(),
    // Retained for existing schedules and historical runs; never grants access.
    replaceWithBackup: z.literal(true).optional(),
  }).strict().optional(),
  scheduledAt: z.number().int().positive().max(8640000000000000),
  recurrence: recurrenceSchema.optional(),
  timezone: z.string().min(1).max(128).refine(value => {
    try { new Intl.DateTimeFormat('en', { timeZone: value }); return true } catch { return false }
  }),
  permissions: scheduledPermissionsSchema,
  actions: scheduledActionsSchema.optional(),
  // Legacy field: accepted for persisted schedules but no longer used for authorization.
  wechatDelivery: z.boolean().optional(),
  workspaceIdentity: z.string().regex(/^\d+:\d+:-?\d+$/u).max(120).optional(),
  // Older schedules and the isolated WeChat compatibility entry grant local-only execution.
  localWorkspaceIdentity: z.string().regex(/^\d+:\d+:-?\d+$/u).max(120).optional(),
}).strict()
export const employeeScheduleInputSchema = scheduleBaseSchema.extend({ mode: z.enum(['employee', 'auto']).optional(), subscriptionId: scheduleIdentity, modelId: scheduleModel })
export const scheduleInputSchema = z.union([
  employeeScheduleInputSchema.extend({ emptyText: z.never().optional() }),
  scheduleBaseSchema.extend({ mode: z.literal('general'), subscriptionId: z.never().optional(), modelId: scheduleModel, emptyText: z.never().optional() }),
  scheduleBaseSchema.extend({ mode: z.literal('empty-text'), subscriptionId: z.never().optional(), modelId: z.never().optional(), actions: z.never().optional(),
    clientImages: z.never().optional(),
    permissions: z.object({ preset: z.literal('workspace-edit'), approvalMode: z.literal('confirm-each') }).strict(),
    emptyText: emptyTextActionSchema,
  }),
]).superRefine((input, context) => {
  if (input.workspaceIdentity && input.localWorkspaceIdentity) {
    context.addIssue({ code: 'custom', path: ['workspaceIdentity'], message: '工作区授权不能同时使用两种模式' })
  }
  if (input.localWorkspaceIdentity && (input.mode !== 'general' || input.actions || input.outputDirectory ||
      !isWechatScheduledFileAccess(input.permissions))) {
    context.addIssue({ code: 'custom', path: ['localWorkspaceIdentity'], message: '独立微信定时任务只能使用通用助手，不支持另设产出目录或附加动作' })
  }
  if (input.recurrence?.frequency !== 'cron') return
  try {
    if (latestCronTime(input.recurrence.expression, input.timezone, input.scheduledAt) === input.scheduledAt) return
  } catch { /* Invalid timezone or cron is also rejected by the field schemas. */ }
  context.addIssue({ code: 'custom', path: ['scheduledAt'], message: '首次运行时间与重复规则不一致' })
})
export type ScheduleInput = z.infer<typeof scheduleInputSchema>
export type ModelScheduledInput = Exclude<ScheduleInput, { mode: 'empty-text' }>
export const retiredScheduledExecutionMessage = '空白文本本地动作已停用。请编辑任务，选择执行方式和模型后重新启用。'
const sourceId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const sourceHash = z.string().regex(/^[a-f0-9]{64}$/)
export const scheduledWorkSourceSchema = z.object({ taskId: sourceId, templateId: sourceId, planHash: sourceHash, requestKey: sourceHash }).strict()
export type ScheduledWorkSourceRef = z.infer<typeof scheduledWorkSourceSchema>
export const workScheduleTimingSchema = z.object({ name: z.string().trim().min(1).max(160), scheduledAt: z.number().int().positive().max(8640000000000000),
  timezone: scheduleTimeRequestSchema.shape.timezone, recurrence: recurrenceSchema }).strict()
// Keep legacy retry payloads valid, including their original idempotency fingerprint.
export const createWorkScheduleSchema = workScheduleTimingSchema.extend({ requestId: z.string().uuid(), taskId: sourceId, expectedPlanHash: sourceHash, wechatDelivery: z.boolean().optional() })
export const editWorkScheduleSchema = workScheduleTimingSchema.extend({ id: sourceId, expectedRevision: z.number().int().positive(), wechatDelivery: z.boolean().optional() })
export const workScheduleContextSchema = z.object({ taskId: sourceId, planHash: sourceHash, title: z.string().min(1).max(160), subscriptionId: sourceId, modelId: z.string().min(1).max(160),
  wechatIntent: scheduledWechatIntentSchema.optional(), wechatAmbiguous: z.literal(true).optional() }).strict()
export type CreateWorkSchedule = z.infer<typeof createWorkScheduleSchema>
export type EditWorkSchedule = z.infer<typeof editWorkScheduleSchema>
export type WorkScheduleContext = z.infer<typeof workScheduleContextSchema>
const assessmentText = z.string().trim().min(1).max(256).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u)
const assessmentBase = { title: assessmentText, source: assessmentText }
export const scheduledAssessmentItemsSchema = z.array(z.discriminatedUnion('kind', [
  z.object({ ...assessmentBase, kind: z.literal('file'), nodeId: scheduleIdentity.optional(), deliverableId: scheduleIdentity,
    contentCheck: assessmentText.optional() }).strict(),
  z.object({ ...assessmentBase, kind: z.literal('external'), tool: z.string().regex(/^[a-z0-9_]{1,120}$/).optional(),
    action: assessmentText.optional(), target: assessmentText.optional(), includesFile: z.literal(true).optional(),
    attachment: z.object({ nodeId: scheduleIdentity.optional(), deliverableId: scheduleIdentity }).strict().optional() }).strict(),
])).min(1).max(16).optional().catch(undefined)
export type ScheduledAssessmentItem = NonNullable<z.infer<typeof scheduledAssessmentItemsSchema>>[number]
const outcomeId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u)
const outcomeTool = z.string().regex(/^[a-zA-Z0-9_]{1,120}$/u)
export const scheduledCompletionRequirementsSchema = z.array(z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('query'), id: outcomeId, tool: outcomeTool, action: assessmentText.optional(),
    args: z.array(z.string().max(64000)).min(1).max(128).optional() }).strict(),
  z.object({ kind: z.literal('action'), id: outcomeId, tool: outcomeTool, action: assessmentText, target: assessmentText,
    attachment: z.object({ nodeId: outcomeId.optional(), deliverableId: outcomeId }).strict().optional(),
    when: z.object({ queryId: outcomeId, path: z.array(z.string().min(1).max(128)).max(16),
      operator: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte']), value: z.union([z.string().max(256), z.number().finite(), z.boolean(), z.null()]),
    }).strict().optional(),
  }).strict(),
])).min(1).max(32).superRefine((items, context) => {
  if (new Set(items.map(item => item.id)).size !== items.length) context.addIssue({ code: 'custom', message: '成果 ID 不能重复。' })
  for (const item of items) if (item.kind === 'action' && item.when && !items.some(query => query.kind === 'query' && query.id === item.when!.queryId)) {
    context.addIssue({ code: 'custom', message: '条件操作必须引用本计划的查询。' })
  }
})
export type ScheduledCompletionRequirement = z.infer<typeof scheduledCompletionRequirementsSchema>[number]
export const scheduledQueryEvidenceSchema = z.array(z.object({
  id: outcomeId, key: z.string().regex(/^[a-f0-9]{64}$/u),
  conditions: z.array(z.object({ actionId: outcomeId, met: z.boolean() }).strict()).max(32),
}).strict()).max(32)
export type ScheduledQueryEvidence = z.infer<typeof scheduledQueryEvidenceSchema>[number]
export const scheduledContentEvidenceSchema = z.array(z.object({
  kind: z.literal('json-record-count'), nodeId: scheduleIdentity, deliverableId: scheduleIdentity,
  nodeRunId: sourceId, sha256: sourceHash, count: z.number().int().nonnegative(),
}).strict()).max(16).optional().catch(undefined)
export type ScheduledContentEvidence = NonNullable<z.infer<typeof scheduledContentEvidenceSchema>>[number]
export const requiredConnectorsSchema = z.array(connectorIdSchema).max(connectorIdSchema.options.length)
export interface EmployeeWorkPlan {
  requiredConnectors?: ConnectorId[]
  completionRequirements?: ScheduledCompletionRequirement[]
  status: 'ready'
  kind?: 'employee'
  objective: string
  instruction: string
  expectedOutput: string
  deliverables: ArrangementDeliverable[]
  mediaRequirements?: Array<ArrangementMediaRequirement & { specRevision?: number; requiredSpec?: ImageRequestedSpec }>
  assessmentItems?: ScheduledAssessmentItem[]
}
export interface ArrangementWorkPlan {
  requiredConnectors?: ConnectorId[]
  completionRequirements?: ScheduledCompletionRequirement[]
  status: 'ready'
  kind: 'arrangement'
  title: string
  source?: ScheduledWorkSourceRef
  assessmentItems?: ScheduledAssessmentItem[]
  nodes: Array<{
    id: string; subscriptionId: string; modelId: string; title: string; objective?: string; instruction: string
    expectedOutput: string; deliverables: ArrangementDeliverable[]; dependsOn: string[]; skillIds: string[]
    textResultOnly?: true
    requiresUserConfirmation: boolean; stepId?: string; mediaRequirements?: ArrangementMediaRequirement[]
  }>
  intentAnalysis: { summary: string; steps: Array<{ id: string; title: string; requiredCapabilities: string[]; requiredCapabilityIds?: string[]; dependsOn: string[] }> } | null
}
export type ScheduledWorkPlan = EmployeeWorkPlan | ArrangementWorkPlan
export type ScheduledRunStatus = 'pending' | 'preparing' | 'launching' | 'running' | 'waiting_approval' | 'waiting_retry' | 'waiting_auth' | 'blocked' | 'review' | 'cancelling' | 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'missed'
export const scheduledIssueSchema = z.object({ code: z.string(), message: z.string(),
  action: z.enum(['retry', 'auth', 'blocked', 'review', 'fail', 'warn']), retryAfterMs: z.number().positive().optional(),
  outcomeUncertain: z.literal(true).optional(),
}).strict()
export type ScheduledIssue = z.infer<typeof scheduledIssueSchema>
export const scheduledNativeScriptPolicySchema = z.enum(['windows-v1', 'mac-staged-v1', 'mac-direct-v1'])
export type ScheduledNativeScriptPolicy = z.infer<typeof scheduledNativeScriptPolicySchema>
export interface ScheduledDefinition {
  outputRequirements?: ScheduledOutputRequirement[]
  outputRequirementsRevision?: number
  nativeScriptPolicy?: ScheduledNativeScriptPolicy
  wechatIntent?: ScheduledWechatIntent
  connectorCatalog?: ScheduledConnectorCatalog
  id: string; revision: number; input: ScheduleInput; plan: ScheduledWorkPlan | null
  planInputKey: string | null; enabled: boolean; deleted: boolean; nextRunAt: number | null; pausedAt?: number | null
  createdAt: number; updatedAt: number
  actionGrant?: ScheduledActionGrant
  connectorRevision?: string | null
}
export interface ScheduledAttempt {
  id: string; number: number; startedAt: number; finishedAt: number | null
  status: 'preparing' | 'admitted' | 'failed' | 'completed' | 'interrupted'; error: ScheduledIssue | null
}
const manualRunRevision = z.number().int().positive()
const manualRunReferenceTime = z.number().int().min(0).max(8640000000000000)
export const scheduledManualRetrySchema = z.union([
  z.object({ sourceRunId: scheduleIdentity, definitionRevision: manualRunRevision, kind: z.literal('rerun').optional(),
    inputStrategy: z.enum(['current', 'snapshot']).optional(), referenceAt: manualRunReferenceTime.optional() }).strict(),
  z.object({ kind: z.literal('run-now'), definitionRevision: manualRunRevision, referenceAt: manualRunReferenceTime,
    sourceRunId: z.never().optional(), inputStrategy: z.never().optional() }).strict(),
])
export const scheduledRetryResultSchema = z.object({ runId: scheduleIdentity }).strict()
export const scheduledRunNowRequestSchema = z.object({ id: scheduleIdentity, requestId: z.string().uuid(),
  expectedRevision: z.number().int().positive(), expectedRequirementsRevision: z.number().int().nonnegative() }).strict()
export type ScheduledRunNowRequest = z.infer<typeof scheduledRunNowRequestSchema>
export const scheduledManualRetryQueuedCode = 'MANUAL_RETRY_QUEUED'
export interface ScheduledOccurrence {
  queryEvidence?: ScheduledQueryEvidence[]
  outputRequirements?: ScheduledOutputRequirement[]
  nativeScriptPolicy?: ScheduledNativeScriptPolicy
  wechatIntent?: ScheduledWechatIntent
  connectorCatalog?: ScheduledConnectorCatalog
  id: string; definitionId: string; revision: number; scheduledAt: number; taskId: string
  input: ScheduleInput; plan: ScheduledWorkPlan; status: ScheduledRunStatus
  firstEligibleAt: number; startDeadline: number; startedAt: number | null; finishedAt: number | null
  nextRetryAt: number | null; error: ScheduledIssue | null; attempts: ScheduledAttempt[]
  stopReason: 'cancelled' | 'timed_out' | null
  manualRetry?: z.infer<typeof scheduledManualRetrySchema>
  resolvedDataRange?: ResolvedScheduledDataRange
  actionGrant?: ScheduledActionGrant
  actionResults?: ScheduledActionResult[]
  operations?: ScheduledOperation[]
  contentEvidence?: ScheduledContentEvidence[]
  connectorRevision?: string | null
}
export interface ScheduledSnapshot { definitions: ScheduledDefinition[]; occurrences: ScheduledOccurrence[]; creations?: ScheduledCreation[]; schedulerState?: 'running' | 'stopped' | 'error' }
export interface ScheduledOrigin { definitionId: string; occurrenceId: string }
export type ScheduleMutation = { id: string; expectedRevision: number }
