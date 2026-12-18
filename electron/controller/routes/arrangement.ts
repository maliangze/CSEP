import { z } from 'zod'
import { dialog } from 'electron'
import { workDiagnosticRequest } from '../../domain/arrangement-diagnostic'
import { AppError } from '../../errors/app-error'
import { arrangementPreflightFeedbackSchema } from '../../../src/shared/arrangement-feedback'
import { INVOKE_CHANNELS } from '../channels'
import { NO_INPUT, route } from '../router'
import { arrangementNodeWorkContractSchema, type ArrangementDraft } from '../../domain/arrangement-plan'
import { attachmentImportLimits, draftAttachmentCandidateSchema, nodeInputRefSchema } from '../../../src/shared/attachment-contracts'
import { knowledgeSelectionSchema } from '../../../src/shared/knowledge-selection'
import { scheduledFollowupSchema } from '../../../src/shared/scheduled-output-requirements'

const draftId = z.string().min(1)
const taskId = z.string().min(1)
const confirmNodesInput = z.object({ taskId: z.string().regex(/^[A-Za-z0-9_-]+$/), nodeIds: z.array(z.string().regex(/^[A-Za-z0-9_-]+$/)).min(1) }).strict().refine(input => new Set(input.nodeIds).size === input.nodeIds.length)
const revision = z.number().int().positive()
const mode = z.enum(['conversation', 'auto', 'manual'])
const permissionPreset = z.enum(['read-only', 'workspace-edit', 'full-local'])
const commandPolicy = z.enum(['disabled', 'restricted', 'confirm-each'])
const approvalMode = z.enum(['confirm-each', 'auto-approve'])

const participant = z.object({ subscriptionId: z.string().min(1), modelId: z.string().min(1) })
const node = arrangementNodeWorkContractSchema.safeExtend({
  id: z.string().min(1),
  stepId: z.string().min(1).optional(),
  subscriptionId: z.string().min(1),
  modelId: z.string().min(1),
  title: z.string(),
  instruction: z.string(),
  expectedOutput: z.string(),
  dependsOn: z.array(z.string()),
  skillIds: z.array(z.string()),
})
const workspace = z.object({ mode: z.literal('shared'), path: z.string().nullable() })
const permissions = z.object({
  preset: permissionPreset,
  allowedPaths: z.array(z.string()).optional(),
  deniedPaths: z.array(z.string()).optional(),
  commandPolicy: commandPolicy.optional(),
  allowWithoutApproval: z.boolean().optional(),
  approvalMode: approvalMode.optional(),
})
const draftDocument = z.object({
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  mode,
  status: z.enum(['editing', 'planning', 'planning-failed', 'awaiting-employee', 'ready', 'preflight-failed', 'confirmed']),
  title: z.string(),
  goal: z.string(),
  knowledge: knowledgeSelectionSchema.optional(),
  confirmedInputs: z.array(z.string()),
  attachmentCandidates: z.array(draftAttachmentCandidateSchema).max(attachmentImportLimits.maxFiles).optional(),
  attachmentSessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  sharedSkillIds: z.array(z.string()),
  conversation: z.object({
    kind: z.enum(['employee', 'general']).optional(),
    modelId: z.string().trim().min(1).optional(),
    participants: z.array(participant),
    activeSubscriptionId: z.string().nullable(),
  }).nullable(),
  nodes: z.array(node),
  intentAnalysis: z.object({
    summary: z.string(),
    steps: z.array(z.object({
      id: z.string().min(1), title: z.string(), requiredCapabilities: z.array(z.string()), requiredCapabilityIds: z.array(z.string()).optional(), dependsOn: z.array(z.string()),
    })),
  }).nullable().optional(),
  unresolvedSteps: z.array(z.object({
    stepId: z.string().min(1), reason: z.string(), requiredCapabilities: z.array(z.string()), requiredCapabilityIds: z.array(z.string()).optional(),
  })).optional(),
  candidateMatches: z.array(z.object({
    stepId: z.string().min(1), employeeId: z.string().min(1), subscriptionId: z.string().nullable(),
    source: z.enum(['enterprise', 'platform']), name: z.string(), rationale: z.string(),
    canExecute: z.literal(false), canApply: z.literal(true),
  })).optional(),
  employeeAccessRequests: z.array(z.object({
    requestId: z.string().min(1), stepId: z.string().min(1), employeeId: z.string().min(1),
    subscriptionId: z.string().nullable(), source: z.enum(['enterprise', 'platform']), name: z.string(),
    status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']), requestedCapabilities: z.array(z.string()),
    createdAt: z.string(), updatedAt: z.string(), message: z.string().optional(),
  })).optional(),
  workspace,
  permissions,
  lastPlanning: z.object({
    planningId: z.string(),
    status: z.enum(['planning', 'ready', 'failed', 'cancelled']),
    message: z.string().nullable(),
  }).nullable(),
})

const createInput = draftDocument.omit({ schemaVersion: true, status: true }).extend({
  schemaVersion: z.union([z.literal(1), z.literal(2)]).optional(),
  attachmentSessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
})
const executionSettingsInput = z.object({
  draftId,
  expectedRevision: revision,
  settings: z.object({
    modelId: z.string().trim().min(1).optional(),
    workDir: z.string().trim().min(1).nullable(),
    permissions: permissions.strict(),
    knowledge: knowledgeSelectionSchema.optional(),
    nodeKnowledge: z.array(z.object({ nodeId: z.string().min(1), knowledge: knowledgeSelectionSchema.nullable() }).strict()).optional(),
  }).strict(),
}).strict()
const confirmInput = z.object({ draftId, expectedRevision: revision, idempotencyKey: z.string().min(1).max(256) })
const planInput = z.object({ draftId, expectedRevision: revision, modelId: z.string().min(1), probeSubmission: z.boolean().optional() })
const cancelPlanInput = z.object({ draftId, planningId: z.string().min(1) })
const requestEmployeeAccessInput = z.object({ draftId, expectedRevision: revision, stepId: z.string().min(1), employeeId: z.string().min(1) })
const getEmployeeAccessRequestInput = z.object({ draftId, requestId: z.string().min(1) })

export const arrangementRoutes = [
  route(INVOKE_CHANNELS.WORK_EXPORT_DIAGNOSTIC, workDiagnosticRequest, async (ctx, input) => {
    const exported = await ctx.arrangementDiagnostics.export(input, async name => {
      const window = ctx.window()
      if (!window) throw new AppError('INTERNAL_ERROR')
      const selected = await dialog.showSaveDialog(window, { title: '导出本次诊断', defaultPath: name,
        filters: [{ name: '诊断文件', extensions: ['json'] }] })
      return selected.canceled ? null : selected.filePath ?? null
    })
    return { success: true, cancelled: !exported }
  }, { trustedMainFrame: true, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.ARRANGE_REQUEST_REPLACEMENT_ACCESS, z.object({ taskId, nodeId: z.string().min(1), employeeId: z.string().min(1) }).strict(), async (ctx, input) => ({
    success: true, execution: await ctx.arrangements.requestReplacementEmployeeAccess(input.taskId, input.nodeId, input.employeeId),
  })),
  route(INVOKE_CHANNELS.ARRANGE_REFRESH_REPLACEMENT_ACCESS, z.object({ taskId }).strict(), async (ctx, input) => ({
    success: true, execution: await ctx.arrangements.refreshReplacementEmployeeAccess(input.taskId),
  })),
  route(INVOKE_CHANNELS.ARRANGE_LIST_PLANNING_RECORDS, NO_INPUT, async ctx => ({
    success: true, records: await ctx.arrangements.listPlanningRecords(),
  })),
  route(INVOKE_CHANNELS.ARRANGE_GET_PLANNING_RECORD, draftId, async (ctx, id) => ({
    success: true, snapshot: await ctx.arrangements.getPlanningRecord(id),
  })),
  route(INVOKE_CHANNELS.ARRANGE_CREATE_AND_PLAN, z.object({
    probeSubmission: z.boolean().optional(),
    requestId: z.string().uuid(), modelId: z.string().trim().min(1), document: createInput.extend({ mode: z.literal('auto'), nodes: z.array(node).max(0) }),
  }).strict(), async (ctx, input) => ({
    success: true, snapshot: await ctx.arrangements.createAndPlan({ ...input.document,
      schemaVersion: input.document.attachmentCandidates?.length ? 2 : input.document.schemaVersion ?? 1, status: 'editing',
    }, input.requestId, input.modelId, input.probeSubmission),
  })),
  route(INVOKE_CHANNELS.ARRANGE_CONFIRM_NODES, confirmNodesInput, async (ctx, input) => {
    await ctx.tasks.confirmArrangementNodes(input.taskId, input.nodeIds)
    return { success: true }
  }),
  route(INVOKE_CHANNELS.ARRANGE_GET_CONTEXT, NO_INPUT, async ctx => ({
    success: true,
    context: await ctx.arrangements.context(),
  })),
  route(INVOKE_CHANNELS.ARRANGE_GET_PLAN, taskId, async (ctx, id) => {
    const plan = await ctx.arrangements.getPlan(id)
    const wechatFullFileAccess = plan?.mode === 'conversation' && plan.permissions.preset === 'full-local' &&
      !plan.scheduledOrigin && !!plan.workspace.path && ctx.wechat.hasConversationFullFileAccess(plan.owner, id, plan.workspace.path)
    return { success: true, plan, ...(wechatFullFileAccess ? { wechatFullFileAccess: true as const } : {}) }
  }),
  route(INVOKE_CHANNELS.ARRANGE_GET_EXECUTION, taskId, async (ctx, id) => ({
    success: true,
    execution: await ctx.arrangements.getExecution(id),
  })),
  route(INVOKE_CHANNELS.ARRANGE_LIST_DRAFTS, NO_INPUT, async ctx => ({
    success: true,
    drafts: await ctx.arrangements.listDrafts(),
  })),
  route(INVOKE_CHANNELS.ARRANGE_CREATE_DRAFT, createInput, async (ctx, input) => {
    const draft = await ctx.arrangements.createDraft({
      ...input,
      schemaVersion: input.attachmentCandidates?.length ? 2 : input.schemaVersion ?? 1,
      status: 'editing',
    } as Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>)
    return { success: true, draft }
  }),
  route(INVOKE_CHANNELS.ARRANGE_GET_DRAFT, draftId, async (ctx, id) => ({
    success: true,
    draft: await ctx.arrangements.getDraft(id),
  })),
  route(INVOKE_CHANNELS.ARRANGE_UPDATE_EXECUTION_SETTINGS, executionSettingsInput, async (ctx, input) => ({
    success: true,
    draft: await ctx.arrangements.updateExecutionSettings(
      input.draftId,
      input.expectedRevision,
      input.settings,
    ),
  })),
  route(INVOKE_CHANNELS.ARRANGE_DELETE_DRAFT, draftId, async (ctx, id) => ({
    success: true,
    deleted: await ctx.arrangements.deleteDraft(id),
  })),
  route(INVOKE_CHANNELS.ARRANGE_UPDATE_INPUTS, z.object({
    draftId, expectedRevision: revision,
    inputs: z.object({
      attachmentSessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
      attachmentCandidates: z.array(draftAttachmentCandidateSchema).max(attachmentImportLimits.maxFiles),
      nodes: z.array(z.object({ nodeId: z.string().min(1), inputRefs: z.array(nodeInputRefSchema).max(attachmentImportLimits.maxFiles) }).strict()).optional(),
    }).strict(),
  }).strict(), async (ctx, input) => ({
    success: true, draft: await ctx.arrangements.updateInputs(input.draftId, input.expectedRevision, input.inputs),
  })),
  route(INVOKE_CHANNELS.ARRANGE_VALIDATE_DRAFT, draftId, async (ctx, id) => ({
    success: true,
    validation: await ctx.arrangements.validateDraft(id),
  })),
  route(INVOKE_CHANNELS.ARRANGE_PREFLIGHT_DRAFT, z.object({ draftId, expectedRevision: revision }), async (ctx, input) => {
    const result = await ctx.arrangements.preflightDraft(input.draftId, input.expectedRevision)
    const { preflightId, draftId, draftRevision, valid, canStart, issues, message } = result
    return { success: true, preflight: arrangementPreflightFeedbackSchema.parse({ preflightId, draftId, draftRevision, valid, canStart, issues, message }) }
  }),
  route(INVOKE_CHANNELS.ARRANGE_CONFIRM_DRAFT, confirmInput, async (ctx, input) => ({
    success: true,
    ...(await ctx.arrangements.confirmDraft(input.draftId, input.expectedRevision, input.idempotencyKey)),
  })),
  route(INVOKE_CHANNELS.ARRANGE_CONFIRM_AND_START, confirmInput.extend({
    fullFileAccess: z.literal(true).optional(),
    approveConversationFullFileAccess: z.literal(true).optional(),
    scheduledSourceTaskId: scheduledFollowupSchema.shape.taskId.optional(),
  }), async (ctx, input) => {
    const result = await ctx.arrangements.confirmAndStart(input.draftId, input.expectedRevision, input.idempotencyKey,
      input.fullFileAccess, input.approveConversationFullFileAccess, input.scheduledSourceTaskId)
    return { success: true, ...result, task: await ctx.tasks.get(result.plan.id) }
  }, { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.ARRANGE_PLAN_DRAFT, planInput, async (ctx, input) => ({
    success: true,
    ...(await ctx.arrangements.startPlanning(input.draftId, input.expectedRevision, input.modelId, input.probeSubmission)),
  })),
  route(INVOKE_CHANNELS.ARRANGE_CANCEL_PLAN, cancelPlanInput, async (ctx, input) => ({
    success: true,
    ...(await ctx.arrangements.cancelPlanning(input.draftId, input.planningId)),
  })),
  route(INVOKE_CHANNELS.ARRANGE_REQUEST_EMPLOYEE_ACCESS, requestEmployeeAccessInput, async (ctx, input) => ({
    success: true,
    draft: await ctx.arrangements.requestEmployeeAccess(input.draftId, input.expectedRevision, input.stepId, input.employeeId),
  })),
  route(INVOKE_CHANNELS.ARRANGE_GET_EMPLOYEE_ACCESS_REQUEST, getEmployeeAccessRequestInput, async (ctx, input) => ({
    success: true,
    draft: await ctx.arrangements.getEmployeeAccessRequest(input.draftId, input.requestId),
  })),
]
