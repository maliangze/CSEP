/**
 * 主进程与渲染进程共享的类型定义
 * IPC 通道两侧均引用此文件
 */

import type { KnowledgeSelection } from './knowledge-selection'
import type { LoginFeedbackReason } from './login-feedback'
import type { ArrangementBlockingIssue } from './arrangement-feedback'
import type { MediaSpecFailureContext } from './media-spec-contract'
import type { ApiDiagnostic } from './api-diagnostic'
import type { ResultSaveIntent } from './result-files'

// ──────────────────────────── Auth ─────────────────────────────

export interface LoginRequest {
  email: string
  password?: string
  rememberPassword: boolean
  useSavedPassword: boolean
}

export interface RememberedAccount {
  email: string
  displayName: string
  enterpriseName: string
  lastLoginAt: string
  hasSavedPassword: boolean
}

export interface RememberedAccountsResult {
  accounts: RememberedAccount[]
  encryptionAvailable: boolean
  error?: AuthError
}

export type AuthErrorCode =
  | 'INVALID_ARGUMENT'
  | 'INVALID_CREDENTIALS'
  | 'ACCOUNT_DISABLED'
  | 'RATE_LIMITED'
  | 'NETWORK_ERROR'
  | 'SERVICE_UNAVAILABLE'
  | 'STORAGE_UNAVAILABLE'
  | 'AUTH_REQUIRED'
  | 'INTERNAL_ERROR'
  | 'PERMISSION_DENIED' | 'NOT_FOUND' | 'CONFLICT' | 'INVALID_STATE'

export interface AuthError {
  code: AuthErrorCode
  message: string
  statusCode: number
  retryable?: boolean
  reason?: LoginFeedbackReason
  retryAfterMs?: number
  diagnostic?: ApiDiagnostic
}

export interface AuthResult<T> {
  success: boolean
  data?: T
  error?: AuthError
}

export interface LoginData {
  user: { id: string; email: string; name: string }
  enterprise: { id: string; name: string } | null
}

export type LoginResult = AuthResult<LoginData>
export type PasswordAvailabilityResult = { passwordAvailable: boolean; error?: AuthError }
export type RememberedPasswordResult = { password: string | null; error?: AuthError }
export type ForgetAccountResult = AuthResult<null>
export type LogoutResult = AuthResult<null>

// ──────────────────────────── Tasks ────────────────────────────

export const TaskStatus = {
  PENDING: 'pending',
  RUNNING: 'running',
  WAITING_APPROVAL: 'waiting_approval',
  PAUSED: 'paused',
  INTERRUPTED: 'interrupted',
  COMPLETED: 'completed',
  FAILED: 'failed',
} as const

export type ClientTaskStatus = typeof TaskStatus[keyof typeof TaskStatus]
export type ClientTaskExecutionHealth = 'start-failed'
export type ClientTaskLogLevel = 'info' | 'warning' | 'error'

export type WorkKind = 'conversation' | 'arrangement'
export type WorkTypeReadResult =
  | { state: 'resolved'; kind: WorkKind }
  | { state: 'unavailable' }

export interface ClientTaskLog {
  timestamp: number
  message: string
  level?: ClientTaskLogLevel
}

/** Host-confirmed positions in the task's append-only file list. */
export interface ConversationFileDelivery {
  runId: string
  /** Absent for existing managed writes; present even for a native call with no installed files. */
  callId?: string
  fileIndexes: number[]
  /** Host publication binding. Absent on legacy/live-only delivery rows. */
  publication?: { planDigest: string; receiptDigest?: string }
}

/** Serialized task shape returned by Electron main. */
export interface ClientTask {
  id: string
  /** Complete executions share a root; SDK retries remain inside one task. */
  executionGroup?: { rootTaskId: string; number: number; discussionMessageId?: string }
  title: string
  /** Local pin order timestamp; null means the task is not pinned. */
  pinnedAt?: number | null
  /** Latest saved arrangement discussion turn, independent of execution lifecycle. */
  lastArrangementDiscussionAt?: number
  prompt: string
  status: ClientTaskStatus
  workDir: string | null
  createdAt: number
  startedAt: number | null
  completedAt: number | null
  error: string | null
  files: string[]
  conversationFileDeliveries?: ConversationFileDelivery[]
  cloudDocuments?: import('./cloud-document-result').CloudDocumentResult[]
  externalFileReceipts?: Record<string, import('./result-files').ExternalResultReceipt>
  fileSaveIntents?: Record<string, ResultSaveIntent>
  localMediaReceipts?: Record<string, import('./result-files').LocalMediaReceipt>
  logs: ClientTaskLog[]
  progress?: number
  ownerId: string
  ownerEnterpriseId: string
  subscriptionId?: string | null
  activeRunId: string | null
  /** A connector-owned, read-only desktop conversation. IDs here are not credentials. */
  wechatOrigin?: { bindingId: string; modelId: string }
  scheduledOrigin?: import('./scheduled-tasks').ScheduledOrigin
  scheduledFollowup?: import('./scheduled-output-requirements').ScheduledFollowup
  scheduledFollowupHashes?: Record<string, string>
  scheduledAdmission?: { runId: string; admittedAt: number }
  stateRevision?: number
  queuedAt?: number | null
  currentRunStartedAt?: number | null
  lastRunId?: string | null
  lastRunStartedAt?: number | null
  lastRunEndedAt?: number | null
  /** Present only when a start attempt failed before a run was admitted. */
  executionHealth?: ClientTaskExecutionHealth
  startFailureAt?: number | null
  /** Query projection only; raw runtime events may omit this field. */
  workType?: WorkTypeReadResult
}

export type TaskReadView = ClientTask & { workType: WorkTypeReadResult }

export type RerunTaskOutcome = { task: TaskReadView } | { scheduledRetry: { definitionId: string; runId: string } }

export type ClientTaskRunOutcome = 'running' | 'completed' | 'failed' | 'cancelled' | 'stopped' | 'interrupted'

/** Renderer-safe summary of one persisted execution attempt. */
export interface ClientTaskRun {
  knowledge?: KnowledgeSelection
  id: string
  taskId: string
  subscriptionId: string
  modelId: string
  runtimeKey: string
  outcome: ClientTaskRunOutcome
  startedAt: number
  endedAt: number | null
  sessionId: string | null
  error: string | null
}

export type ConversationReplyAuthor =
  | { kind: 'general' }
  | { kind: 'employee'; subscriptionId: string; name?: string }

export interface ClientTaskMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  createdAt: number
  /** The initial attachment message can be displayed before its run exists. */
  runId?: string
  /** The responder for this run, including when no assistant text was produced. */
  replyAuthor?: ConversationReplyAuthor
  attachments?: import('./attachment-contracts').AttachmentView[]
}

export interface ClientTaskStats {
  total: number
  pending: number
  running: number
  waitingApproval: number
  paused: number
  interrupted: number
  completed: number
  failed: number
}

export type TaskErrorCode =
  | 'MISSING_SPEC' | 'SPEC_CONFLICT' | 'UPGRADE_REQUIRED' | 'ADAPTER_UNAVAILABLE'
  | 'ADAPTER_FIELD_UNMAPPED' | 'PRICE_UNAVAILABLE' | 'UPSTREAM_SPEC_UNSUPPORTED' | 'OUTPUT_SPEC_MISMATCH'
  | 'AUTH_REQUIRED'
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'INVALID_STATE'
  | 'PERSISTENCE_ERROR'
  | 'INTERNAL_ERROR'

export interface TaskError extends MediaSpecFailureContext {
  code: TaskErrorCode
  message: string
  diagnostic?: ApiDiagnostic
}

export interface TaskListResult {
  success: boolean
  tasks?: ClientTask[]
  error?: TaskError
}

export interface TaskResult {
  success: boolean
  task?: ClientTask
  error?: TaskError
}

export interface TaskRunListResult {
  success: boolean
  runs?: ClientTaskRun[]
  error?: TaskError
}

export interface TaskRunResult {
  success: boolean
  run?: ClientTaskRun
  error?: TaskError
}

export interface TaskTimelineResult {
  success: boolean
  events?: TaskExecutionEvent[]
  error?: TaskError
}

export type ArrangementMode = 'conversation' | 'auto' | 'manual'
export type ArrangementPermissionPreset = 'read-only' | 'workspace-edit' | 'full-local'
export type ArrangementCommandPolicy = 'disabled' | 'restricted' | 'confirm-each'
export type ArrangementApprovalMode = 'confirm-each' | 'auto-approve'
export type ArrangementMediaOperation = 'generate' | 'edit' | 'image-to-video' | 'text-to-video' | 'video-to-video'
export type ArrangementArtifactKind = 'document' | 'image' | 'video' | 'data' | 'other'
export type ArrangementMediaPhase = 'preparing' | 'awaiting-approval' | 'submitted' | 'tracking' | 'saving' | 'materializing' | 'ready' | 'blocked'
export type ArrangementMediaOutputStatus = 'pending' | 'saving' | 'saved' | 'save-failed' | 'missing' | 'expired'
export type ArrangementMediaPendingAction = 'approve' | 'resume' | 'retry-save' | 'export' | 'select-input'
export type ArrangementMediaPreferenceValue = string | number | boolean | null | ArrangementMediaPreferenceValue[] | { [key: string]: ArrangementMediaPreferenceValue }

export interface ArrangementMediaRequirement {
  id: string
  kind: 'image' | 'video'
  operation: ArrangementMediaOperation
  required?: boolean
  inputFrom?: { nodeId?: string; deliverableId?: string; artifactId?: string }
  inputSelection?: 'single' | 'any' | 'all' | 'model' | 'user'
  preferred?: {
    [key: string]: ArrangementMediaPreferenceValue | undefined
    aspectRatio?: string
    resolution?: string
    durationSeconds?: number
    frameRate?: number
    audio?: boolean
    outputFormat?: string
    count?: number
  }
}

export interface ArrangementParticipantSnapshot {
  subscriptionId: string
  modelId: string
}

export interface ArrangementDeliverable {
  id: string
  name: string
  format: string
  path: string
  contentOutline: string[]
  acceptanceCriteria: string[]
  contentPolicy?: 'empty'
  scheduledFilenameTime?: 'scheduled' | 'started'
  artifact?: {
    kind: ArrangementArtifactKind
    source?: 'workspace' | 'media-output' | 'either'
    operation?: ArrangementMediaOperation
  }
}

export interface ArrangementMediaSummary {
  nodeId: string
  nodeRunId: string
  kind: 'image' | 'video'
  operation: ArrangementMediaOperation
  jobId: string
  phase: ArrangementMediaPhase
  issue?: string
  lastQueriedAt?: number
  providerWaitMs?: number
  downloadMs?: number
  materializeMs?: number
  deliveryMs?: number
  inputs: Array<{ artifactId: string; sourceNodeId?: string }>
  outputs: Array<{ artifactId: string; mime?: string; size?: number; status: ArrangementMediaOutputStatus; outputId?: string }>
  pendingActions: ArrangementMediaPendingAction[]
}

export interface ArrangementNodeSnapshot {
  knowledge?: KnowledgeSelection
  knowledgeQuery?: string
  id: string
  subscriptionId: string
  modelId: string
  title: string
  objective?: string
  instruction: string
  expectedOutput: string
  deliverables?: ArrangementDeliverable[]
  mediaRequirements?: ArrangementMediaRequirement[]
  dependsOn: string[]
  skillIds: string[]
  /** @deprecated Legacy field accepted for compatibility; automatic arrangement ignores it. */
  requiresUserConfirmation?: boolean
}

export interface ArrangementPermissionSnapshot {
  preset: ArrangementPermissionPreset
  allowedTools: string[]
  allowedPaths: string[]
  deniedPaths: string[]
  requireApprovalFor: string[]
  commandPolicy: ArrangementCommandPolicy
  approvalMode: ArrangementApprovalMode
}

export interface ArrangementPlanSnapshot {
  conversationFullFileAccess?: true
  inputSnapshot?: import('./attachment-contracts').InputSnapshotRef | null
  scheduledOrigin?: import('./scheduled-tasks').ScheduledOrigin & { execution?: 'general' | 'empty-text' }
  knowledge?: KnowledgeSelection
  id: string
  schemaVersion: 1
  sourceDraftId: string
  sourceDraftRevision: number
  owner: { memberId: string; enterpriseId: string }
  mode: ArrangementMode
  title: string
  goal: string
  conversation: {
    kind?: 'employee' | 'general'
    modelId?: string
    participants: ArrangementParticipantSnapshot[]
    activeSubscriptionId: string | null
  } | null
  nodes: ArrangementNodeSnapshot[]
  workspace: { mode: 'shared'; path: string | null }
  permissions: ArrangementPermissionSnapshot
  confirmedInputs: string[]
  planHash: string
  createdAt: number
}

export type ArrangementDraftStatus = 'editing' | 'planning' | 'planning-failed' | 'awaiting-employee' | 'ready' | 'preflight-failed' | 'confirmed'

export interface ArrangementDraftNode {
  knowledge?: KnowledgeSelection
  knowledgeQuery?: string
  id: string
  stepId?: string
  subscriptionId: string
  modelId: string
  title: string
  objective?: string
  instruction: string
  expectedOutput: string
  deliverables?: ArrangementDeliverable[]
  mediaRequirements?: ArrangementMediaRequirement[]
  dependsOn: string[]
  skillIds: string[]
  inputRefs?: import('./attachment-contracts').NodeInputRef[]
  /** @deprecated Legacy field accepted for compatibility; automatic arrangement ignores it. */
  requiresUserConfirmation?: boolean
}

export type ArrangementEmployeeAccessRequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED'

export interface ArrangementIntentAnalysis {
  summary: string
  steps: Array<{ id: string; title: string; requiredCapabilities: string[]; requiredCapabilityIds?: string[]; dependsOn: string[] }>
}

export interface ArrangementUnresolvedStep {
  stepId: string
  reason: string
  requiredCapabilities: string[]
  requiredCapabilityIds?: string[]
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

export interface ArrangementEmployeeAccessRequest {
  requestId: string
  stepId: string
  employeeId: string
  subscriptionId: string | null
  source: 'enterprise' | 'platform'
  name: string
  status: ArrangementEmployeeAccessRequestStatus
  requestedCapabilities: string[]
  createdAt: string
  updatedAt: string
  message?: string
}

export interface ArrangementDraftDocument {
  knowledge?: KnowledgeSelection
  schemaVersion: 1 | 2
  mode: ArrangementMode
  title: string
  goal: string
  confirmedInputs: string[]
  sharedSkillIds: string[]
  conversation: {
    kind?: 'employee' | 'general'
    modelId?: string
    participants: ArrangementParticipantSnapshot[]
    activeSubscriptionId: string | null
  } | null
  nodes: ArrangementDraftNode[]
  attachmentCandidates?: import('./attachment-contracts').DraftAttachmentCandidate[]
  attachmentSessionId?: string
  intentAnalysis?: ArrangementIntentAnalysis | null
  unresolvedSteps?: ArrangementUnresolvedStep[]
  candidateMatches?: ArrangementCandidateMatch[]
  employeeAccessRequests?: ArrangementEmployeeAccessRequest[]
  workspace: { mode: 'shared'; path: string | null }
  permissions: {
    preset: ArrangementPermissionPreset
    allowedPaths?: string[]
    deniedPaths?: string[]
    commandPolicy?: ArrangementCommandPolicy
    allowWithoutApproval?: boolean
    approvalMode?: ArrangementApprovalMode
  }
  lastPlanning: {
    planningId: string
    status: 'planning' | 'ready' | 'failed' | 'cancelled'
    message: string | null
  } | null
}

export interface ArrangementExecutionSettings {
  knowledge?: KnowledgeSelection
  nodeKnowledge?: Array<{ nodeId: string; knowledge: KnowledgeSelection | null }>
  modelId?: string
  workDir: string | null
  permissions: ArrangementDraftDocument['permissions']
}

export interface ArrangementDraft extends ArrangementDraftDocument {
  planningModelId?: string
  planningRequestId?: string
  id: string
  revision: number
  status: ArrangementDraftStatus
  owner: { memberId: string; enterpriseId: string }
  createdAt: number
  updatedAt: number
  confirmedWorkPlanId?: string | null
  inputSnapshot?: import('./attachment-contracts').InputSnapshotRef | null
}

export interface ArrangementDraftResult {
  success: boolean
  draft?: ArrangementDraft
  error?: TaskError
}

export interface ArrangementDraftListResult {
  success: boolean
  drafts?: ArrangementDraft[]
  error?: TaskError
}

export interface ArrangementDraftPreflightResult {
  success: boolean
  preflight?: {
    preflightId: string
    draftId: string
    draftRevision: number
    valid: boolean
    canStart: boolean
    issues: ArrangementBlockingIssue[]
    message: string | null
  }
  error?: TaskError
}

export interface ArrangementPlanResult {
  success: boolean
  plan?: ArrangementPlanSnapshot | null
  wechatFullFileAccess?: true
  error?: TaskError
}

export interface ArrangementFinalFileSnapshot {
  id: string
  path: string
  format: string
  size: number
  sha256: string
  sourceArtifact?: { kind: 'image' | 'video'; artifactId: string; sha256: string }
  nodeRunId: string
  validatedAt: number
  snapshot?: { sha256: string; size: number; source: 'confirmed' | 'workspace-recovery' }
}

export interface ArrangementNodeExecutionSnapshot {
  nodeId: string
  status: 'pending' | 'ready' | 'running' | 'completed' | 'failed' | 'blocked' | 'interrupted' | 'stopped' | 'waiting-employee'
  finalFiles: ArrangementFinalFileSnapshot[]
  pendingConfirmation?: boolean
  inputRequest?: import('./arrangement-input').ArrangementInputRequest
  employeeReplacement?: ArrangementEmployeeReplacement
}

export type ArrangementEmployeeReplacement = import('./arrangement-employee-replacement').ArrangementEmployeeReplacement

export interface ArrangementOutputFile {
  id: string
  path: string
  version: string
}

export interface ArrangementExecutionSnapshot {
  activeRunId: string | null
  status: 'queued' | 'running' | 'waiting-user' | 'waiting-employee' | 'interrupted' | 'completed' | 'stopped' | 'failed'
  nodes: ArrangementNodeExecutionSnapshot[]
  media?: ArrangementMediaSummary[]
  outputFiles?: ArrangementOutputFile[]
  updatedAt: number
}

export interface ArrangementExecutionResult {
  success: boolean
  execution?: ArrangementExecutionSnapshot | null
  error?: TaskError
}

export interface CreateTaskRequest {
  knowledge?: KnowledgeSelection
  title: string
  prompt: string
  workDir?: string
}

export interface AuthSession {
  memberId: string
  enterpriseId: string
  displayName: string
  enterpriseName: string
}

// ──────────────────────────── Instances ────────────────────────

export interface EmployeeAvatarAsset {
  id: string
  version: string | null
  portraitUrl: string
  faceUrl: string
}

export interface EmployeeAvatarSource {
  name: string
  avatar?: string | null
  avatarAsset?: EmployeeAvatarAsset | null
}

export type SubscriptionStatus = 'ACTIVE' | 'PAUSED' | 'REVOKED'

export interface Subscription {
  id: string
  subscriptionId: string
  employeeId: string
  name: string
  description?: string
  position?: string
  functionalCategory?: string
  status: SubscriptionStatus
  templateVersion: string
  template: {
    id: string
    name: string
    avatar: string | null
    avatarAsset?: EmployeeAvatarAsset | null
  }
  department: unknown
  allowedModels: string[]
  upgradeAvailable: boolean
}

// ──────────────────────────── Pi Events ────────────────────────

/** Pi 事件类型（参见接口文档第 4.3 节）。 */
export interface EmployeeStatus {
  employeeId: string
  status: string
}

export interface PlatformSkillCapability {
  id: string
  name: string
  description: string
  type: string
}

export interface PlatformSkillVersion {
  id: string
  capabilityId: string
  scope: string
  enterpriseId: string | null
  version: string
  changeSummary: string
  status: string
  createdAt: string
  updatedAt: string
}

export interface PlatformEmployeeSkill {
  capability: PlatformSkillCapability
  currentVersion: PlatformSkillVersion
  versions: unknown[]
  upgradeAvailable: boolean
}

export interface EmployeeSkillsResponse {
  subscriptionId: string
  canManage: boolean
  skills: PlatformEmployeeSkill[]
}

export interface SkillPreviewResponse {
  content: string
  [key: string]: unknown
}

export type PiEventType =
  | 'text_delta'
  | 'tool_execution_start'
  | 'tool_execution_end'
  | 'agent_end'
  | 'tool_call_blocked'
  | 'session_error'

export interface PiTextDeltaEvent {
  type: 'text_delta'
  text: string
}

export interface PiToolStartEvent {
  type: 'tool_execution_start'
  toolId: string       // unique per invocation
  toolName: string
  input: Record<string, unknown>
}

export interface PiToolEndEvent {
  type: 'tool_execution_end'
  toolId: string
  success: boolean
  error?: string
}

export interface PiAgentEndEvent {
  type: 'agent_end'
  usage?: { inputTokens: number; outputTokens: number; cost?: number }
}

export interface PiToolBlockedEvent {
  type: 'tool_call_blocked'
  toolName: string
  reason: string
}

export interface PiSessionErrorEvent {
  type: 'session_error'
  message: string
}

export type PiClientEvent =
  | PiTextDeltaEvent
  | PiToolStartEvent
  | PiToolEndEvent
  | PiAgentEndEvent
  | PiToolBlockedEvent
  | PiSessionErrorEvent

// ──────────────────────────── Permission ───────────────────────

export interface TaskExecutionEvent {
  taskId: string
  runId: string
  subscriptionId: string
  sequence: number
  type: string
  occurredAt: number
  data: unknown
}

export interface ToolAuthorizationRequest {
  requestId: string
  toolCallId?: string
  taskId: string
  runId: string
  subscriptionId: string
  toolName: string
  input: unknown
  registeredTool?: true
  summary?: import('./tool-approval').ToolApprovalSummary
  timestamp: number
  expiresAt?: number
}

/** 高危工具调用，等待用户批准（文档 §6.2 措施 ④） */
export interface PermissionRequest {
  requestId: string     // UUID，用于响应时匹配请求。
  subscriptionId: string
  subscriptionDisplayName: string
  toolName: string
  description: string   // 人读说明，如"写入文件 ~/Documents/..."
  inputSummary: Record<string, unknown>
}

export type PermissionDecision = 'allow-once' | 'allow-always' | 'deny'

// ──────────────────────────── Client State ─────────────────────

export type SessionState = 'idle' | 'running' | 'awaiting-permission' | 'error' | 'locked'

export interface ClientState {
  auth: AuthSession | null
  sessionState: SessionState
  lockReason?: string
}



export type ArrangementPlanningProgressType =
  | 'arrangement_planning_started'
  | 'arrangement_submission_probe'
  | 'arrangement_plan_ready'
  | 'arrangement_employee_considering'
  | 'arrangement_employee_selected'
  | 'arrangement_planning_completed'
  | 'arrangement_planning_failed'
  | 'arrangement_planning_cancelled'

export interface ArrangementPlanningProgress {
  sequence?: number
  owner?: { memberId: string; enterpriseId: string }
  planningId: string
  draftId: string
  draftRevision: number
  type: ArrangementPlanningProgressType
  occurredAt: number
  data: {
    subscriptionId?: string
    employeeId?: string
    stage?: string
    rationale?: string
    nodeId?: string
    title?: string
    message?: string
    planSummary?: string
    planSteps?: Array<{ id: string; title: string }>
  }
}
