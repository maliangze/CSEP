import { knowledgeSelectionSchema, type KnowledgeSelection } from '../../src/shared/knowledge-selection'
import { AppError } from '../errors/app-error'
import { z } from 'zod'
import type { DraftAttachmentCandidate, InputSnapshotRef, NodeInputRef } from '../../src/shared/attachment-contracts'
import { attachmentImportLimits } from '../../src/shared/attachment-contracts'
import { imageRequestedSpecSchema, videoRequestedSpecSchema, mediaParameterSourcesSchema } from '../../src/shared/media-spec-contract'

export type ArrangementMode = 'conversation' | 'auto' | 'manual'
export type DraftStatus = 'editing' | 'planning' | 'planning-failed' | 'awaiting-employee' | 'ready' | 'preflight-failed' | 'confirmed'
export type PermissionPreset = 'read-only' | 'workspace-edit' | 'full-local'
export type CommandPolicy = 'disabled' | 'restricted' | 'confirm-each'
/**
 * 工具调用的用户确认策略。普通权限模式下，自动放行只取消交互确认，仍受工具、路径和命令检查；
 * 仅 full-local + auto-approve 才绕过这些策略限制，但仍只允许真实注册且可执行的工具。
 */
export type ApprovalMode = 'confirm-each' | 'auto-approve'

export interface ConversationParticipant {
  subscriptionId: string
  modelId: string
}

export interface ConversationArrangement {
  kind?: 'employee' | 'general'
  modelId?: string
  participants: ConversationParticipant[]
  activeSubscriptionId: string | null
}

export interface ArrangementIntentStep {
  id: string
  title: string
  requiredCapabilities: string[]
  requiredCapabilityIds?: string[]
  dependsOn: string[]
}

export interface ArrangementIntentAnalysis {
  summary: string
  steps: ArrangementIntentStep[]
}

export interface ArrangementUnresolvedStep {
  stepId: string
  reason: string
  requiredCapabilities: string[]
  requiredCapabilityIds?: string[]
}

export type EmployeeAccessRequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED'

export interface ArrangementEmployeeAccessRequest {
  requestId: string
  stepId: string
  employeeId: string
  subscriptionId: string | null
  source: 'enterprise' | 'platform'
  name: string
  status: EmployeeAccessRequestStatus
  requestedCapabilities: string[]
  createdAt: string
  updatedAt: string
  message?: string
}

export interface ArrangementCandidateMatch {
  stepId: string
  employeeId: string
  subscriptionId: string | null
  source: 'enterprise' | 'platform'
  name: string
  rationale: string
  canExecute: false
  canApply: true
}

const deliveryText = z.string().trim().min(1).max(4_000)
const arrangementId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
export const arrangementMediaArtifactIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/)
const mediaArtifactKindSchema = z.enum(['document', 'image', 'video', 'data', 'other'])
const mediaOperationSchema = z.enum(['generate', 'edit', 'image-to-video', 'text-to-video', 'video-to-video'])
const attachmentRefSchema = z.object({ attachmentId: arrangementId, sha256: z.string().regex(/^[a-f0-9]{64}$/i) }).strict()
const nodeInputRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('attachment'), attachment: attachmentRefSchema, required: z.boolean(), purpose: z.enum(['reference', 'analysis', 'vision', 'media-source']) }).strict(),
  z.object({ kind: z.literal('deliverable'), nodeId: arrangementId, deliverableId: arrangementId, required: z.boolean() }).strict(),
])

export const arrangementMediaMimeByFormat: Readonly<Record<string, readonly string[]>> = {
  png: ['image/png'], jpg: ['image/jpeg'], jpeg: ['image/jpeg'], webp: ['image/webp'],
  mp4: ['video/mp4'], webm: ['video/webm'],
}

export function arrangementMediaKindForFormat(format: string): 'image' | 'video' | undefined {
  const mime = arrangementMediaMimeByFormat[format.toLowerCase()]?.[0]
  return mime?.startsWith('image/') ? 'image' : mime?.startsWith('video/') ? 'video' : undefined
}

export const arrangementMediaRequirementSchema = z.object({
  id: arrangementId,
  kind: z.enum(['image', 'video']),
  operation: mediaOperationSchema,
  required: z.boolean().optional(),
  specRevision: z.number().int().positive().safe().optional(),
  requiredSpec: z.union([imageRequestedSpecSchema, videoRequestedSpecSchema]).optional(),
  proposedSpec: z.union([imageRequestedSpecSchema, videoRequestedSpecSchema]).optional(),
  parameterSources: mediaParameterSourcesSchema.optional(),
  generationMethod: z.enum(['ai-generated', 'script', 'either']).optional(),
  inputFrom: z.object({
    nodeId: arrangementId.optional(),
    deliverableId: arrangementId.optional(),
    artifactId: arrangementMediaArtifactIdSchema.optional(),
  }).strict().superRefine((source, context) => {
    if (!source.nodeId && !source.artifactId) context.addIssue({ code: 'custom', message: 'A media input must name a planned node or an existing artifact.' })
    if (source.deliverableId && !source.nodeId) context.addIssue({ code: 'custom', path: ['deliverableId'], message: 'A planned deliverable must name its source node.' })
  }).optional(),
  inputSelection: z.enum(['single', 'any', 'all', 'model', 'user']).optional(),
  preferred: z.object({
    aspectRatio: z.string().trim().min(1).max(128).optional(),
    resolution: z.string().trim().min(1).max(128).optional(),
    durationSeconds: z.number().finite().positive().optional(),
    frameRate: z.number().finite().positive().optional(),
    audio: z.boolean().optional(),
    outputFormat: z.string().trim().min(1).max(64).optional(),
    count: z.number().int().positive().safe().optional(),
  }).catchall(z.json()).optional(),
}).strict().superRefine((requirement, context) => {
  for (const field of ['requiredSpec', 'proposedSpec'] as const) {
    const spec = requirement[field]
    if (spec !== undefined) {
      const parsed = (requirement.kind === 'image' ? imageRequestedSpecSchema : videoRequestedSpecSchema).safeParse(spec)
      if (!parsed.success) context.addIssue({ code: 'custom', path: [field], message: 'Requested specification does not match media kind.' })
    }
  }
  if ((requirement.requiredSpec || requirement.proposedSpec || requirement.parameterSources) && !requirement.specRevision) {
    context.addIssue({ code: 'custom', path: ['specRevision'], message: 'Structured media specifications require a revision.' })
  }
  const expectedKind = requirement.operation.endsWith('-to-video') ? 'video' : 'image'
  if (requirement.kind !== expectedKind) context.addIssue({ code: 'custom', path: ['kind'], message: 'Media operation and output kind do not match.' })
  if (requirement.operation === 'text-to-video' && requirement.inputFrom) {
    context.addIssue({ code: 'custom', path: ['inputFrom'], message: 'Text-to-video cannot declare an image input.' })
  }
})

export const arrangementDeliverableArtifactSchema = z.object({
  kind: mediaArtifactKindSchema,
  source: z.enum(['workspace', 'media-output', 'either']).optional(),
  operation: mediaOperationSchema.optional(),
}).strict().superRefine((artifact, context) => {
  if (artifact.source === 'media-output' && artifact.kind !== 'image' && artifact.kind !== 'video') {
    context.addIssue({ code: 'custom', path: ['source'], message: 'Only image and video deliverables can be sourced from media output.' })
  }
  if (artifact.operation) {
    const expectedKind = artifact.operation.endsWith('-to-video') ? 'video' : 'image'
    if (artifact.kind !== expectedKind) context.addIssue({ code: 'custom', path: ['operation'], message: 'Media operation and deliverable kind do not match.' })
  }
})

export type ArrangementMediaRequirement = z.infer<typeof arrangementMediaRequirementSchema>

export function isSafeDeliveryPath(value: string): boolean {
  return !!value && !/^[\\/]/.test(value) && !/[<>:"|?*]/.test(value) &&
    [...value].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127) &&
    value.split(/[\\/]/).every(part => part !== '' && part !== '.' && part !== '..' && !/[ .]$/.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
}

// Match the filename stem only, not directory names or the last extension.
export const scheduledFilenamePattern = /yyyyMMdd(?:-HHmm)?(?=[^\\/]*\.[A-Za-z0-9_+-]+$)/g

const nodeWorkContract = z.object({
  knowledge: knowledgeSelectionSchema.optional(),
  objective: deliveryText.optional(),
  knowledgeQuery: z.string().trim().min(1).max(1_000).optional(),
  textResultOnly: z.literal(true).optional(),
  deliverables: z.array(z.object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    name: deliveryText,
    format: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_+-]{0,31}$/),
    path: z.string().trim().min(1).max(1_024).refine(isSafeDeliveryPath),
    contentOutline: z.array(deliveryText).min(1).max(128),
    acceptanceCriteria: z.array(deliveryText).min(1).max(128),
    contentPolicy: z.literal('empty').optional(),
    scheduledFilenameTime: z.enum(['scheduled', 'started']).optional(),
    artifact: arrangementDeliverableArtifactSchema.optional(),
  }).strict().refine(value => value.path.toLowerCase().endsWith(`.${value.format.toLowerCase()}`))
    .refine(value => !value.contentPolicy || value.format.toLowerCase() === 'txt' && (!value.artifact || value.artifact.source === 'workspace' && ['document', 'data', 'other'].includes(value.artifact.kind))))
    .max(32).optional(),
  mediaRequirements: z.array(arrangementMediaRequirementSchema).min(1).superRefine((requirements, context) => {
    const requirementIds = new Set<string>()
    for (const requirement of requirements) {
      if (requirementIds.has(requirement.id)) context.addIssue({ code: 'custom', message: 'Media requirement IDs must be unique within a node.' })
      requirementIds.add(requirement.id)
    }
  }).optional(),
  inputRefs: z.array(nodeInputRefSchema).max(attachmentImportLimits.maxFiles).optional(),
}).superRefine((node, context) => {
  if (node.textResultOnly && (node.deliverables?.length !== 0 || node.mediaRequirements?.length)) {
    context.addIssue({ code: 'custom', path: ['textResultOnly'], message: '纯文字成果必须明确不交付文件且没有媒体需求。' })
  }
  if (node.deliverables?.length === 0 && node.mediaRequirements?.some(item => item.required !== false)) {
    context.addIssue({ code: 'custom', path: ['deliverables'], message: '必需的媒体成果不能省略交付物。' })
  }
  for (const [index, file] of (node.deliverables ?? []).entries()) {
    const kind = arrangementMediaKindForFormat(file.format) ??
      (file.artifact?.kind === 'image' || file.artifact?.kind === 'video' ? file.artifact.kind : undefined)
    if (!kind || !node.mediaRequirements?.some(requirement => requirement.kind === kind && requirement.generationMethod === 'ai-generated')) continue
    if (file.artifact?.source !== 'media-output') context.addIssue({ code: 'custom', path: ['deliverables', index, 'artifact', 'source'],
      message: 'AI-generated media deliverables must use real media job output.' })
    if (file.artifact && file.artifact.kind !== kind) context.addIssue({ code: 'custom', path: ['deliverables', index, 'artifact', 'kind'],
      message: 'AI-generated media deliverable kind must match its format.' })
  }
})

const deliveryList = nodeWorkContract.shape.deliverables.unwrap()
export const arrangementNodeWorkContractSchema = nodeWorkContract
export const plannedArrangementNodeWorkContractSchema = nodeWorkContract.safeExtend({ deliverables: deliveryList })
export const scheduledNodeWorkContractSchema = plannedArrangementNodeWorkContractSchema

export type ArrangementDeliverable = NonNullable<z.infer<typeof arrangementNodeWorkContractSchema>['deliverables']>[number]

export interface ArrangementNode {
  knowledge?: KnowledgeSelection
  id: string
  subscriptionId: string
  modelId: string
  title: string
  /** Optional for plans created before structured planning contracts. */
  objective?: string
  /** Search phrase planned for this node; absent on legacy/manual nodes. */
  knowledgeQuery?: string
  instruction: string
  expectedOutput: string
  /** The text itself is the result, not a claim that external work succeeded. */
  textResultOnly?: true
  deliverables?: ArrangementDeliverable[]
  mediaRequirements?: ArrangementMediaRequirement[]
  dependsOn: string[]
  skillIds: string[]
  /** @deprecated Legacy field accepted in stored drafts but ignored by automatic execution. */
  requiresUserConfirmation?: boolean
  stepId?: string
  inputRefs?: NodeInputRef[]
}

export interface SharedWorkspace {
  mode: 'shared'
  path: string | null
}

export interface RequestedTaskPermissionPolicy {
  preset: PermissionPreset
  allowedPaths?: string[]
  deniedPaths?: string[]
  commandPolicy?: CommandPolicy
  /** 用户明确选择“无需确认”时为 true。保留布尔字段便于草稿协议直观表达。 */
  allowWithoutApproval?: boolean
  /** 与 allowWithoutApproval 等价的规范化表示。 */
  approvalMode?: ApprovalMode
}

export interface ArrangementExecutionSettings {
  knowledge?: KnowledgeSelection
  nodeKnowledge?: Array<{ nodeId: string; knowledge: KnowledgeSelection | null }>
  modelId?: string
  workDir: string | null
  permissions: RequestedTaskPermissionPolicy
}

export interface EffectiveTaskPermissionPolicy {
  preset: PermissionPreset
  allowedTools: string[]
  allowedPaths: string[]
  deniedPaths: string[]
  requireApprovalFor: string[]
  commandPolicy: CommandPolicy
  approvalMode?: ApprovalMode
}

export interface ArrangementDraft {
  knowledge?: KnowledgeSelection
  planningModelId?: string
  planningRequestId?: string
  id: string
  schemaVersion: 1 | 2
  revision: number
  owner: { memberId: string; enterpriseId: string }
  mode: ArrangementMode
  status: DraftStatus
  title: string
  goal: string
  confirmedInputs: string[]
  attachmentCandidates?: DraftAttachmentCandidate[]
  attachmentSessionId?: string
  sharedSkillIds: string[]
  conversation: ConversationArrangement | null
  nodes: ArrangementNode[]
  intentAnalysis?: ArrangementIntentAnalysis | null
  unresolvedSteps?: ArrangementUnresolvedStep[]
  candidateMatches?: ArrangementCandidateMatch[]
  employeeAccessRequests?: ArrangementEmployeeAccessRequest[]
  workspace: SharedWorkspace
  permissions: RequestedTaskPermissionPolicy
  createdAt: number
  updatedAt: number
  lastPlanning: { planningId: string; status: 'planning' | 'ready' | 'failed' | 'cancelled'; message: string | null } | null
  confirmedWorkPlanId?: string | null
  inputSnapshot?: InputSnapshotRef | null
}

export interface WorkPlan {
  /** Explicit desktop consent; a full-local preset alone is not a conversation grant. */
  conversationFullFileAccess?: true
  scheduledOrigin?: import('../../src/shared/scheduled-tasks').ScheduledOrigin & {
    wechatIntent?: import('../../src/shared/scheduled-wechat-delivery').ScheduledWechatIntent
    execution?: 'general' | 'empty-text'; requestedGoal?: string; connectorRevision?: string | null
    browserSources?: string[]
    manualWebsiteLogin?: true
    connectorCatalog?: import('../../src/shared/scheduled-tasks').ScheduledConnectorCatalog; localOnly?: true
    fullFileAccess?: true; publicationDirectory?: string; goalPublicationIdentity?: string
    outputRequirements?: import('../../src/shared/scheduled-output-requirements').ScheduledOutputRequirement[]
  }
  knowledge?: KnowledgeSelection
  id: string
  schemaVersion: 1 | 2
  sourceDraftId: string
  sourceDraftRevision: number
  owner: { memberId: string; enterpriseId: string }
  mode: ArrangementMode
  title: string
  goal: string
  conversation: ConversationArrangement | null
  nodes: ArrangementNode[]
  workspace: SharedWorkspace
  permissions: EffectiveTaskPermissionPolicy
  confirmedInputs: string[]
  inputSnapshot?: InputSnapshotRef
  planHash: string
  createdAt: number
}

export interface SubscriptionPreflightInput {
  subscriptionId: string
  employeeId?: string
  status: 'ACTIVE' | 'PAUSED' | 'EXPIRED' | 'TERMINATED'
  endDate: number | null
  allowedModels: readonly string[]
}

export interface SubscriptionPreflightResult {
  subscriptionId: string
  employeeId: string | null
  status: SubscriptionPreflightInput['status']
  subscriptionEndAt: number | null
  remainingTimeMs: number | null
  thresholdTimeMs: number
  available: boolean
  passesThreshold: boolean
  modelIds: string[]
  reasonCode: 'inactive' | 'expired' | 'expiring' | null
}

export const PERMISSION_TOOLS: Record<PermissionPreset, readonly string[]> = {
  'read-only': ['read', 'grep', 'find', 'ls'],
  'workspace-edit': ['read', 'grep', 'find', 'ls', 'write', 'edit'],
  'full-local': ['read', 'grep', 'find', 'ls', 'write', 'edit', 'bash'],
}

export function effectivePermissionPolicy(
  requested: RequestedTaskPermissionPolicy,
  ceiling: PermissionPreset = 'full-local',
): EffectiveTaskPermissionPolicy {
  const order: PermissionPreset[] = ['read-only', 'workspace-edit', 'full-local']
  const requestedIndex = order.indexOf(requested.preset)
  const ceilingIndex = order.indexOf(ceiling)
  const preset = order[Math.min(requestedIndex < 0 ? 0 : requestedIndex, ceilingIndex < 0 ? 0 : ceilingIndex)] as PermissionPreset
  const allowedPaths = requested.allowedPaths?.filter(path => path.trim().length > 0).map(path => path.trim()) ?? []
  const deniedPaths = requested.deniedPaths?.filter(path => path.trim().length > 0).map(path => path.trim()) ?? []
  return {
    preset,
    allowedTools: [...PERMISSION_TOOLS[preset]],
    allowedPaths,
    deniedPaths,
    requireApprovalFor: ['write', 'edit', 'bash'],
    commandPolicy: requested.commandPolicy ?? (preset === 'full-local' ? 'confirm-each' : 'disabled'),
    approvalMode: requested.approvalMode ?? (requested.allowWithoutApproval === true ? 'auto-approve' : 'confirm-each'),
  }
}

export function validateArrangementDraft(draft: ArrangementDraft, scheduled = false): void {
  if (draft.knowledge !== undefined && !knowledgeSelectionSchema.safeParse(draft.knowledge).success) throw new AppError('INVALID_ARGUMENT')
  for (const node of draft.nodes) {
    if (node.knowledge !== undefined && !knowledgeSelectionSchema.safeParse(node.knowledge).success) throw new AppError('INVALID_ARGUMENT')
  }
  if (!draft.id || !draft.owner.memberId || !draft.owner.enterpriseId) throw new AppError('INVALID_ARGUMENT')
  if (!draft.title.trim() && !draft.goal.trim()) throw new AppError('INVALID_ARGUMENT')
  if (draft.mode === 'conversation') {
    if (draft.conversation?.kind === 'general') {
      if (!draft.conversation.modelId?.trim() || draft.nodes.length || draft.sharedSkillIds.length) throw new AppError('INVALID_ARGUMENT')
      return
    }
    if (!draft.conversation?.participants.length) throw new AppError('INVALID_ARGUMENT')
    for (const participant of draft.conversation.participants) {
      if (!participant.subscriptionId || !participant.modelId) throw new AppError('INVALID_ARGUMENT')
    }
    return
  }
  if (draft.conversation?.kind === 'general') throw new AppError('INVALID_ARGUMENT')
  if (draft.nodes.length === 0 && draft.mode === 'auto' && (draft.status === 'editing' || draft.status === 'planning' || draft.status === 'planning-failed' || draft.status === 'awaiting-employee')) {
    if (draft.status === 'awaiting-employee' && !draft.unresolvedSteps?.length) throw new AppError('INVALID_ARGUMENT')
    return
  }
  if (draft.nodes.length === 0) throw new AppError('INVALID_ARGUMENT')
  validateArrangementNodes(draft.nodes, scheduled)
}

export function validateArrangementNodes(nodes: readonly ArrangementNode[], scheduled = false): void {
  const invalid = (path: Array<string | number>, expectation: string): AppError => new AppError('INVALID_ARGUMENT', {
    details: { correctionIssues: [{ path: path.join('.'), code: 'custom', expectation }] },
  })
  const ids = new Set<string>()
  const byId = new Map<string, ArrangementNode>()
  for (const [index, node] of nodes.entries()) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(node.id) || ids.has(node.id)) throw invalid(['nodes', index, 'id'], '节点 ID 必须为 1 至 128 位英文字母、数字、下划线或连字符，且不能重复。')
    if (!node.subscriptionId || !node.modelId || !node.title.trim() || !node.instruction.trim()) {
      throw new AppError('INVALID_ARGUMENT')
    }
    if (!(scheduled ? scheduledNodeWorkContractSchema : arrangementNodeWorkContractSchema).safeParse(node).success) throw new AppError('INVALID_ARGUMENT')
    ids.add(node.id)
    byId.set(node.id, node)
  }
  for (const [index, node] of nodes.entries()) {
    const dependencies = new Set<string>()
    for (const [dependencyIndex, dependency] of node.dependsOn.entries()) {
      if (dependency === node.id || !byId.has(dependency) || dependencies.has(dependency)) throw invalid(['nodes', index, 'dependsOn', dependencyIndex], '依赖必须引用已存在的其他有效节点，不能自引用或重复。')
      dependencies.add(dependency)
    }
    for (const [refIndex, ref] of (node.inputRefs ?? []).entries()) {
      if (ref.kind !== 'deliverable') continue
      const field = ['nodes', index, 'inputRefs', refIndex]
      if (!dependencies.has(ref.nodeId)) throw invalid([...field, 'nodeId'], '文件输入必须引用 dependsOn 中的前置节点。')
      if (!byId.get(ref.nodeId)?.deliverables?.some(file => file.id === ref.deliverableId)) {
        throw invalid([...field, 'deliverableId'], '文件输入必须引用前置节点实际规划的交付物。')
      }
    }
    for (const [requirementIndex, requirement] of (node.mediaRequirements ?? []).entries()) {
      const source = requirement.inputFrom
      if (!source) continue
      if (!source.nodeId) continue
      const field = ['nodes', index, 'mediaRequirements', requirementIndex, 'inputFrom']
      if (!dependencies.has(source.nodeId)) throw invalid([...field, 'nodeId'], 'inputFrom.nodeId 必须同时出现在当前节点 dependsOn 中。')
      const sourceNode = byId.get(source.nodeId)
      if (!sourceNode) throw invalid([...field, 'nodeId'], '媒体来源节点不存在，请引用真实前置节点。')
      if (sourceNode.deliverables?.length === 0 || (scheduled && !sourceNode.deliverables)) throw invalid([...field, 'nodeId'], '媒体来源节点必须提供文件。')
      if (source.deliverableId) {
        const deliverable = sourceNode.deliverables?.find(item => item.id === source.deliverableId)
        if (!deliverable) throw invalid([...field, 'deliverableId'], 'deliverableId 必须属于 inputFrom.nodeId 指定的前置节点。')
        const expectedInputKind = requirement.operation === 'image-to-video' ? 'image' : requirement.kind
        if (deliverable.artifact && deliverable.artifact.kind !== expectedInputKind) throw invalid([...field, 'deliverableId'], '前置交付物类型与媒体操作所需的输入类型不一致，图生视频必须引用图片。')
      }
    }
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (id: string): void => {
    if (visiting.has(id)) throw invalid(['nodes', nodes.findIndex(node => node.id === id), 'dependsOn'], '节点依赖形成循环，请移除造成循环的依赖，保留实际必要的执行顺序。')
    if (visited.has(id)) return
    visiting.add(id)
    for (const dependency of byId.get(id)?.dependsOn ?? []) visit(dependency)
    visiting.delete(id)
    visited.add(id)
  }
  for (const id of ids) visit(id)
}

export function preflightSubscription(
  input: SubscriptionPreflightInput,
  now: number,
  thresholdTimeMs: number,
): SubscriptionPreflightResult {
  const remainingTimeMs = input.endDate === null ? null : input.endDate - now
  const available = input.status === 'ACTIVE'
  const passesThreshold = available && (remainingTimeMs === null || remainingTimeMs >= thresholdTimeMs)
  const reasonCode = !available
    ? input.status === 'EXPIRED' || (input.endDate !== null && input.endDate <= now) ? 'expired' : 'inactive'
    : !passesThreshold ? 'expiring' : null
  return {
    subscriptionId: input.subscriptionId,
    employeeId: input.employeeId ?? null,
    status: input.status,
    subscriptionEndAt: input.endDate,
    remainingTimeMs,
    thresholdTimeMs,
    available,
    passesThreshold,
    modelIds: [...input.allowedModels],
    reasonCode,
  }
}

export function validateNodeModels(nodes: readonly ArrangementNode[], subscriptions: readonly SubscriptionPreflightInput[]): string[] {
  const byId = new Map(subscriptions.map(subscription => [subscription.subscriptionId, subscription]))
  const issues: string[] = []
  for (const node of nodes) {
    const subscription = byId.get(node.subscriptionId)
    if (!subscription) {
      issues.push(`${node.id}:subscription-unavailable`)
    } else if (!subscription.allowedModels.includes(node.modelId)) {
      issues.push(`${node.id}:model-not-allowed`)
    }
  }
  return issues
}

