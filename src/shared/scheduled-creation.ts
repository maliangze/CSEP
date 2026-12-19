import { z } from 'zod'
import { isValidCron } from './cron-schedule'
import { employeeScheduleInputSchema, emptyTextActionSchema, scheduledClientImagesSchema, scheduleInputSchema } from './scheduled-tasks'
import { scheduledInstant } from './zoned-time'
import { referenceAttachmentSelectionSchema, referenceMaterialsSchema, type ReferenceMaterials } from './attachment-contracts'
import { scheduledDataRangeSchema } from './scheduled-data-range'

const timezoneSchema = employeeScheduleInputSchema.shape.timezone.refine(value => !/^[+-]/.test(value), 'Use an IANA timezone, not a numeric offset.')
const subscriptionIdSchema = employeeScheduleInputSchema.shape.subscriptionId
const textSchema = z.string().trim().min(1).max(16000)
const timestampSchema = z.number().int().nonnegative().max(8640000000000000)
const messageSchema = z.object({ role: z.literal('user'), content: textSchema, receivedAt: timestampSchema.optional(), referenceMaterials: referenceMaterialsSchema.optional() }).strict()
const submissionKeySchema = z.string().trim().min(1).max(256)
export const scheduleCreationDeliverableRule = 'List the requested file outputs. Use deliverables: [] for tasks without files. Keep external actions and outcome or receipt reporting in the goal, not as extra deliverables unless the user explicitly asks to save a separate file.'
export const scheduleCreationDataRangeRule = 'Separate the trigger (schedule) from the data to read (task.dataRange). For “今天上午九点调研前一天的开奖”, resolve 今天上午九点 from the user turn only for the trigger. Keep 前一天 in the goal and set dataRange to {"kind":"calendar","unit":"day","offset":-1,"basis":"reference"}; do not turn it into a fixed date. The same applies to yesterday, last week, and this month (units day/week/month, Monday-based weeks, offsets -1 for previous or 0 for current). Use {"kind":"rolling","hours":24,"basis":"reference"} for the last 24 hours; use basis="started" only for an explicit actual-start reference. Use {"kind":"fixed","from":"YYYY-MM-DD","through":"YYYY-MM-DD"} (inclusive dates) for an explicit fixed data period. Preserve relative data wording in goals and deliverables, including during time-only corrections. Do not turn relative references to known past events or particular files into a moving data range. “Latest draw” is an event lookup, not a calendar period. Omit dataRange when there is no single supported data period; ask if the data reference is ambiguous. Do not infer unsupported holiday/business-day calendars.'

const scheduleInterpretationFields = z.object({
  status: z.enum(['ready', 'needs_input', 'blocked']),
  task: z.object({
    title: z.string().trim().min(1).max(160).nullable(),
    goal: textSchema.nullable(),
    dataRange: scheduledDataRangeSchema.optional().describe(scheduleCreationDataRangeRule),
    deliverables: z.array(z.string().trim().min(1).max(2000)).max(32).describe(scheduleCreationDeliverableRule),
    clientImages: scheduledClientImagesSchema.optional().describe('Required when the user explicitly asks for client-generated or client-edited images with a known count (including images the client generates/edits and saves for delivery). Use {generate:3,edit:1} for three new images and one reference-based cover. Preserve on time-only changes. Omit for ordinary PNG exports, existing images, or no such request. If the required count or operation is ambiguous, ask a deliverables question instead of guessing.'),
    execution: z.union([
      z.object({ mode: z.literal('employee'), subscriptionId: subscriptionIdSchema.nullable() }).strict(),
      z.object({ mode: z.literal('auto'), subscriptionId: subscriptionIdSchema.nullable(), collaborationRequest: z.string().trim().min(1).max(2000).optional() }).strict(),
      z.object({ mode: z.literal('general'), subscriptionId: z.null() }).strict(),
    ]),
    schedule: z.object({
      kind: z.enum(['once', 'cron']).nullable(), timezone: timezoneSchema,
      localDateTime: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/).nullable(),
      expression: z.string().trim().min(1).max(200).refine(isValidCron, 'Invalid five-field Cron expression.').nullable(),
      description: z.string().trim().min(1).max(2000).nullable(),
    }).strict(),
  }).strict(),
  questions: z.array(z.object({ field: z.enum(['goal', 'deliverables', 'execution', 'schedule']), question: z.string().trim().min(1).max(2000) }).strict()).max(20),
  reasons: z.array(z.object({
    code: z.enum(['UNSUPPORTED_SCHEDULE', 'EMPLOYEE_UNAVAILABLE', 'CAPABILITY_MISMATCH', 'UNSUPPORTED_SETTING', 'AMBIGUOUS_SCHEDULE', 'PAST_SCHEDULE', 'INVALID_SCHEDULE', 'MISSING_INFORMATION', 'MODEL_NOT_ALLOWED']),
    message: z.string().trim().min(1).max(2000),
  }).strict()).max(20),
}).strict()

export const scheduleInterpretationSchema = scheduleInterpretationFields.superRefine((value, context) => {
  const issue = (path: Array<string | number>, message: string) => context.addIssue({ code: 'custom', path, message })
  if (value.status === 'needs_input' && !value.questions.length) issue(['questions'], 'Ask at least one actionable clarification question.')
  if (value.status === 'needs_input' && value.reasons.length) issue(['reasons'], 'Clarifications require empty reasons.')
  if (value.status === 'blocked' && !value.reasons.length) issue(['reasons'], 'Give at least one blocking reason.')
  if (value.status === 'blocked' && value.questions.length) issue(['questions'], 'Blocked interpretations require empty questions.')
  if (value.status !== 'ready') return
  if (value.questions.length || value.reasons.length) issue(['status'], 'Ready interpretations cannot contain questions or blocking reasons.')
  const { task } = value
  if (!task.title) issue(['task', 'title'], 'A title is required.')
  if (!task.goal) issue(['task', 'goal'], 'A goal is required.')
  const combinedGoal = task.goal && task.deliverables.length
    ? `${task.goal}\n\nDeliverables:\n${task.deliverables.map(value => `- ${value}`).join('\n')}`
    : null
  if (combinedGoal && combinedGoal.length > 16000) issue(['task', 'goal'], 'The goal and deliverable requirements together must fit 16000 characters.')
  if (task.execution.mode === 'employee' && !task.execution.subscriptionId) issue(['task', 'execution', 'subscriptionId'], 'Choose an employee explicitly.')
  if (task.execution.mode === 'auto' && task.execution.subscriptionId !== null) issue(['task', 'execution', 'subscriptionId'], 'Automatic arrangement cannot select a single employee.')
  const schedule = task.schedule
  if (schedule.kind === 'once') {
    if (!schedule.localDateTime || schedule.expression !== null) issue(['task', 'schedule'], 'Once requires localDateTime and a null expression.')
    else {
      try { scheduledInstant(schedule.localDateTime, schedule.timezone) }
      catch { issue(['task', 'schedule', 'localDateTime'], 'Choose a valid, unambiguous local date and time.') }
    }
  } else if (schedule.kind === 'cron') {
    if (!schedule.expression || schedule.localDateTime !== null) issue(['task', 'schedule'], 'Cron requires expression and a null localDateTime.')
  } else issue(['task', 'schedule', 'kind'], 'Choose once or cron.')
})
export type ScheduleInterpretation = z.infer<typeof scheduleInterpretationSchema>
// Older creation receipts can reference the retired action, but new proposals cannot.
const interpretationTask = scheduleInterpretationFields.shape.task
const storedScheduleInterpretation = z.union([scheduleInterpretationSchema, scheduleInterpretationFields.extend({
  task: interpretationTask.extend({ execution: z.object({ mode: z.literal('empty-text'), subscriptionId: z.null(), emptyText: emptyTextActionSchema }).strict() }),
})])

const scheduledCreationExecutionSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('general') }).strict(),
  z.object({ mode: z.literal('employee'), subscriptionId: subscriptionIdSchema }).strict(),
  z.object({ mode: z.literal('auto') }).strict(),
])
export type ScheduledCreationExecution = z.infer<typeof scheduledCreationExecutionSchema>

const creationRequestFields = {
  parserSubscriptionId: subscriptionIdSchema.optional(),
  execution: scheduledCreationExecutionSchema.optional(),
  message: textSchema, modelId: employeeScheduleInputSchema.shape.modelId, workDir: employeeScheduleInputSchema.shape.workDir,
  timezone: timezoneSchema, permissions: employeeScheduleInputSchema.shape.permissions,
  referenceFiles: referenceAttachmentSelectionSchema.optional(),
}
export const scheduledCreationRequestSchema = z.object({
  requestId: z.string().uuid(), expectedRevision: z.number().int().positive().optional(),
  resumeFromProgress: z.enum(['retry', 'supplement']).optional(), ...creationRequestFields,
}).strict().refine(value => !value.resumeFromProgress || value.expectedRevision !== undefined, 'Resuming requires a draft revision.')
export type ScheduledCreationRequest = z.infer<typeof scheduledCreationRequestSchema>

export const CREATE_SCHEDULED_TASK_TOOL = 'create_scheduled_task'
export const CONVERSATION_SCHEDULE_EVENT = 'conversation_schedule_creation'
export const REVISE_CONVERSATION_SCHEDULE_TIME = 'revise_conversation_schedule_time'
export const conversationScheduleDraftSchema = z.object({ id: z.string().uuid(), revision: z.number().int().positive() }).strict()
export type ConversationScheduleDraft = z.infer<typeof conversationScheduleDraftSchema>
export const conversationScheduleDraftActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('review'), draft: conversationScheduleDraftSchema,
    time: z.string().regex(/^(?:\d{4}-\d{2}-\d{2}T)?(?:[01]\d|2[0-3]):[0-5]\d$/).optional() }).strict(),
  z.object({ kind: z.literal('discard'), draft: conversationScheduleDraftSchema }).strict(),
])
export type ConversationScheduleDraftAction = z.infer<typeof conversationScheduleDraftActionSchema>
export const conversationScheduleDraftActionText = (action: ConversationScheduleDraftAction) => action.kind === 'discard' ? '放弃定时草稿'
  : action.time ? `改为 ${action.time.replace('T', ' ')}，重新发起确认` : '重新发起确认'
const conversationScheduleCandidate = scheduleInterpretationFields.transform(candidate => {
  // Some models explain missing input in both arrays. Keep the question, but never discard a blocking reason.
  return candidate.status === 'needs_input' && candidate.questions.length && candidate.reasons.every(reason => reason.code === 'MISSING_INFORMATION')
    ? { ...candidate, reasons: [] } : candidate
}).pipe(scheduleInterpretationSchema)
const sourceTurnSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/)
const sourceTurnsSchema = z.array(sourceTurnSchema).min(1).max(19).refine(ids => new Set(ids).size === ids.length)
export const conversationScheduleToolInput = z.object({
  action: z.enum(['new', 'resume', 'restart']).optional().describe('Use resume for an explicit follow-up to a scheduling request, with or without a saved draft. Use restart only as an unchanged saved-draft shortcut, and new for a separate explicit task.'),
  candidate: conversationScheduleCandidate.optional().describe('The full task draft assembled from the relevant user turns, with explicit corrections applied.'),
  sourceTurns: sourceTurnsSchema.optional().describe('For resume, cite the IDs of the relevant prior user messages from the host-provided scheduling context. Do not cite unrelated tasks or invent IDs.'),
}).strict().refine(value => (value.action === 'new' || value.action === 'resume') === !!value.candidate,
  'Provide a candidate for new or resume only. Restart uses the saved draft; legacy empty input is also accepted.')
  .refine(value => !value.sourceTurns || value.action === 'resume', 'Only resume can cite prior user turns.')
export type ConversationScheduleToolInput = z.infer<typeof conversationScheduleToolInput>
export const conversationScheduleApprovalSchema = z.object({
  title: z.string().min(1).max(160), goal: textSchema, timezone: timezoneSchema,
  dataRange: scheduledDataRangeSchema.optional(),
  firstRunAt: timestampSchema, recurrence: z.string().max(200).nullable(), executor: z.string().trim().min(1).max(300).optional(),
  clientImages: scheduledClientImagesSchema.optional(),
  fullFileAccess: z.literal(true).optional(),
  delivery: z.string().max(4500).optional(),
}).strict()
const correctionReasonSchema = z.enum(['json', 'media', 'files', 'fields'])
export type CorrectionReason = z.infer<typeof correctionReasonSchema>
export type ReportCorrection = (attempt: 1 | 2, reason?: CorrectionReason) => void
export const correctionLabels: Record<CorrectionReason, string> = {
  json: '返回格式不完整', media: '媒体交付要求不完整', files: '文件清单不符合要求', fields: '必填信息不符合要求',
}
export const conversationScheduleReceiptSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending'), phase: z.enum(['interpreting', 'planning']).optional(),
    correctionAttempt: z.union([z.literal(1), z.literal(2)]).optional(), phaseStartedAt: timestampSchema.optional(),
    correctionReason: correctionReasonSchema.optional() }).strict(),
  z.object({ status: z.literal('needs_context'), message: z.string().min(1).max(4000) }).strict(),
  z.object({ status: z.literal('created'), id: z.string().min(1).max(128), title: z.string().min(1).max(160),
    nextRunAt: timestampSchema, timezone: timezoneSchema, draft: conversationScheduleDraftSchema.optional(), sourceTurns: sourceTurnsSchema.optional() }).strict(),
  z.object({ status: z.literal('needs_input'), message: z.string().min(1).max(4000), draft: conversationScheduleDraftSchema.optional(), timeOnly: z.literal(true).optional() }).strict(),
  z.object({ status: z.literal('needs_confirmation'), message: z.string().min(1).max(4000), draft: conversationScheduleDraftSchema }).strict(),
  z.object({ status: z.literal('choose_draft'), message: z.string().min(1).max(4000), drafts: z.array(z.object({
    draft: conversationScheduleDraftSchema, title: z.string().min(1).max(160),
  }).strict()).min(2), time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional() }).strict(),
  z.object({ status: z.literal('discarded'), message: z.string().min(1).max(4000), draft: conversationScheduleDraftSchema }).strict(),
  z.object({ status: z.enum(['blocked', 'failed', 'cancelled']), message: z.string().min(1).max(4000) }).strict(),
])
export type ConversationScheduleReceipt = z.infer<typeof conversationScheduleReceiptSchema>
export function formatScheduleLocalTime(timestamp: number, timezone: string): string {
  return new Intl.DateTimeFormat('zh-CN', { timeZone: timezone, dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' }).format(timestamp)
}

export function formatScheduleReceiptTime(timestamp: number, timezone: string): string {
  return `${formatScheduleLocalTime(timestamp, timezone)} (${timezone})`
}

export const scheduledCreationSchema = z.object({
  id: z.string().uuid(), revision: z.number().int().positive(),
  fromConversation: z.literal(true).optional(),
  browserSource: employeeScheduleInputSchema.shape.browserSources.unwrap().element.optional(),
  draftBrowserSources: z.array(employeeScheduleInputSchema.shape.browserSources.unwrap().element).max(8).optional(),
  localWorkspaceIdentity: employeeScheduleInputSchema.shape.localWorkspaceIdentity,
  workspaceIdentity: employeeScheduleInputSchema.shape.workspaceIdentity,
  conversationId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  conversationTurnId: z.string().uuid().optional(),
  contextSourceTurns: sourceTurnsSchema.optional(),
  reissuedFrom: z.string().uuid().optional(),
  confirmationOutcome: z.enum(['pending', 'timeout', 'dismissed', 'interrupted']).optional(),
  correction: z.object({ attempt: z.union([z.literal(1), z.literal(2)]), reason: correctionReasonSchema.optional(), startedAt: timestampSchema }).strict().optional(),
  deleted: z.literal(true).optional(),
  stage: z.enum(['parsing', 'needs_input', 'needs_confirmation', 'blocked', 'planning', 'enabling', 'completed', 'failed', 'cancelled']),
  request: z.object(creationRequestFields).strict(), submissionKey: submissionKeySchema,
  parsedSubmissionKey: submissionKeySchema.nullable(), definitionSubmissionKey: submissionKeySchema.nullable(),
  referenceNow: timestampSchema, messages: z.array(messageSchema).min(1).max(20),
  interpretation: storedScheduleInterpretation.nullable(), definitionId: z.string().trim().min(1).max(128).nullable(),
  definitionInput: scheduleInputSchema.nullable(), error: z.string().trim().min(1).max(4000).nullable(),
  createdAt: timestampSchema, updatedAt: timestampSchema,
}).strict()
export type ScheduledCreation = z.infer<typeof scheduledCreationSchema>

export function isScheduledCreationWorking(stage: ScheduledCreation['stage']): boolean {
  return stage === 'parsing' || stage === 'planning' || stage === 'enabling'
}

export function ownsScheduledDefinition(creation: ScheduledCreation, definitionId: string | null = creation.definitionId): boolean {
  return !!definitionId && creation.definitionId === definitionId && !creation.deleted &&
    (isScheduledCreationWorking(creation.stage) || creation.confirmationOutcome === 'pending')
}

export function isScheduledCreationFinished(stage: ScheduledCreation['stage']): boolean {
  return stage === 'completed' || stage === 'cancelled'
}

export function scheduledCreationProgressAction(creation: ScheduledCreation): ScheduledCreationRequest['resumeFromProgress'] {
  if (creation.deleted || creation.localWorkspaceIdentity || creation.workspaceIdentity || creation.confirmationOutcome === 'pending') return undefined
  if (creation.stage === 'failed' || creation.stage === 'needs_confirmation') return 'retry'
  if (creation.stage === 'needs_input' || creation.stage === 'blocked') return 'supplement'
  return undefined
}

export interface ScheduledCreationInterpreterInput {
  fromConversation?: true
  execution?: ScheduledCreationExecution
  subscriptionId: string
  modelId: string
  referenceNow: number
  timezone: string
  employeeCatalog: Array<{
    subscriptionId: string; name: string; position: string; description: string; functionalCategory: string; allowedModels: string[]
  }>
  currentDraft: ScheduleInterpretation | null
  messages: Array<{ role: 'user'; content: string; receivedAt?: number; referenceMaterials?: ReferenceMaterials }>
}
