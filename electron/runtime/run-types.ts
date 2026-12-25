import type { WorkPlan } from '../domain/arrangement-plan'
import type { EmployeeProfile } from '../domain/employee-profile'

export interface TaskToolPolicy {
  /** Persisted preset; full-local + auto-approve is the unrestricted mode. */
  preset?: 'read-only' | 'workspace-edit' | 'full-local'
  allowedTools: readonly string[]
  allowedPaths: readonly string[]
  deniedPaths: readonly string[]
  commandPolicy: 'disabled' | 'restricted' | 'confirm-each'
  approvalMode: 'confirm-each' | 'auto-approve'
  workspaceDir: string
  fileAccess?: 'workspace' | 'local'
  unattended?: boolean
  /** Host-derived grant for explicitly authorized unattended full-local scheduled runs. */
  scheduledFullFileAccess?: true
  /** Effective scheduled permission tier, retained when file access is narrowed for execution. */
  scheduledPermissionPreset?: 'read-only' | 'workspace-edit' | 'full-local'
  confirmFileWrites?: boolean
  allowExternalSaveAs?: boolean
  allowFixedTargetScriptReplacement?: boolean
  applicationDataRoot?: string
  conversationOutput?: import('../domain/conversation-artifacts').ConversationArtifactDirectory
  originalFiles?: ReadonlyMap<string, import('../domain/attachment-input').BoundOriginalFile>
  readableDeliveryPaths?: readonly string[]
  /** Exact host-verified attachment snapshots; read-only grants only. */
  readableAttachmentPaths?: readonly string[]
  attachmentVersionsByPath?: ReadonlyMap<string, string>
  /** Display names keyed by canonical attachment snapshot path; metadata only. */
  attachmentNamesByPath?: ReadonlyMap<string, string>
}

export interface EmployeeRuntimeConfig {
  subscriptionId: string
  modelId: string
  modelDisplayName?: string
  /** Null or absent means the platform has not declared vision support. */
  vision?: boolean | null
  gatewayUrl: string

  additionalSkillPaths?: string[]
  systemPrompt?: string
  media?: unknown
  video?: import('../../src/shared/video-media').VideoRuntime
  runtimeSnapshot?: import('../common/platform/employee-runtime-contract').EmployeeRuntimeSnapshot
  employeeProfile?: EmployeeProfile
}

export type SessionRecoveryMode = 'strict' | 'confirm_rebuild' | 'auto_rebuild_from_task_history'

export type ControlIntent = 'none' | 'pause' | 'cancel' | 'stop' | 'interrupt' | 'priority-interrupt' | 'discard-interrupt'

export interface TaskWorkerPort {
  run(prompt: string): Promise<void>
  abort(): Promise<void>
  discardCurrentTurnFromContext?(): Promise<void>
  preserveInterruptedTurnInContext?(partialText?: string): Promise<void>
  dispose(): Promise<void>
}

export interface ScheduledNativeAdmission {
  owner: import('../data/scope-path').TaskOwnerScope
  taskId: string
  planHash: string
}

export interface QueuedRun {
  scheduledNativeAdmission?: ScheduledNativeAdmission
  remainingScheduledTime?: () => number
  fullFileAccess?: boolean
  wechatTurn?: import('../domain/wechat-inbox').WechatConversationTurn
  wecomTurn?: { group: boolean; assertCurrent(): void }
  /** Host-only admission guard for a verified connector binding. */
  wechatBinding?: { id: string; assertCurrent: () => void; image?: { data: string; mimeType: string };
    workspace?: import('../domain/wechat-inbox').ActiveWechatWorkspace; approve?: (summary: string, signal: AbortSignal) => Promise<boolean> }
  signal?: AbortSignal
  taskId: string
  runId: string
  subscriptionId: string

  employee: EmployeeRuntimeConfig
  prompt: string
  messageId?: string
  messageReceivedAt?: number
  scheduleDraftAction?: import('../../src/shared/scheduled-creation').ConversationScheduleDraftAction
  conversation: boolean
  resumeSessionFile?: string

  workerPrompt?: string
  scriptSummary?: { jobId: string }
  degradedRecovery?: { originalSessionFile: string; mode: SessionRecoveryMode }
  arrangement?: WorkPlan
  attachmentRefs?: import('../../src/shared/attachment-contracts').AttachmentRef[]
  knowledge?: import('../../src/shared/knowledge-selection').KnowledgeSelection
}

export type QueuedTaskRun = QueuedRun | (Omit<QueuedRun, 'employee' | 'arrangement' | 'conversation'> & {
  employee: null
  arrangement: WorkPlan
  conversation: false
})

export interface ActiveRun {
  taskId: string
  runId: string
  subscriptionId: string
  releaseWorkspace: () => void
  worker: TaskWorkerPort
  abortController?: AbortController
  controlReason?: string
  control: ControlIntent
  completion: Promise<void>
}


