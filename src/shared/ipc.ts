import type { KnowledgeSelection } from './knowledge-selection'
import type { ArrangementDiscussionSend, ArrangementDiscussionView } from './arrangement-discussion'
import type { NotificationPage, NotificationQuery, NotificationCategoryQuery, NotificationUpdate } from './notification-contracts'
import type { AutoPlanningInput, PlanningRecordChange, PlanningRecordSnapshot, PlanningRecordSummary } from './auto-planning'
import type {
  AccountEmailChangeInput, AccountMessage, AccountNameInput, AccountPasswordInput, AccountPasswordResult, AccountProfile,
} from './account-settings-contracts'
import type { KnowledgeDownloadRequest, KnowledgeRequestInput, KnowledgeResult } from './knowledge-contracts'
import type { DocumentPreview, DocumentPreviewRequest, ReadableDocumentPreviewRequest } from './document-preview'
import type { CadPreviewToolRequest, CadPreviewToolResult, ResultArchiveSettings, ResultArchiveStatus, ResultFileAction, ResultFileRequest, ResultFilePreview, ResultMediaPreviewRequest } from './result-files'
import type { LocalMediaSettings, LocalMediaSettingsAction } from './local-media-settings'
import type { FileStorageCommand, FileStorageState } from './file-storage'
import type { WindowCloseBehavior, WindowCloseCommand } from './window-close'
import type { SpeechAudio, SpeechPermission, SpeechResult, SpeechStart } from './speech-contracts'
import type { MediaAssetView, MediaGenerationInput, MediaJobView, MediaPreview, MediaTaskView } from './media'
import type { VideoGenerationInput, VideoJobView, VideoTaskView } from './video-host'
import type { EnterpriseOrganization, PlatformEmployeeCatalogEntry } from './platform-supplement-contracts'
import type { ModelCatalogEntry } from './model-catalog-contracts'
import type { WechatConnectorState, WechatMediaInfo, WechatMediaKind, WechatPermissionPreset, WechatScanDisplay, WechatScanProgress } from './wechat-connector'
import type { MultimediaSettings } from './multimedia-settings'
import type { MediaQuotePreferenceAction } from './media-quote-confirmation'
import type { AttachmentFolderPreview, AttachmentImportSession, AttachmentImportTarget, AttachmentPreview, AttachmentPreviewRequest, AttachmentView } from './attachment-contracts'
import type { AttachmentStorageAction, AttachmentStorageState } from './attachment-contracts'
import type { WechatShareOwner, WechatShareState, WechatTranscriptPreview } from './attachment-contracts'
import type { WindowsWechatShareStatus } from './windows-wechat-share-contracts'
import type {
  ComputeAllowance,
  PersonalWallet,
  WalletTransactionsPage,
  ComputeUsageRecordsPage,
  ComputeUsageBreakdown,
  ComputePageQuery,
  ComputeUsageQuery,
  ComputeBreakdownDays,
} from './compute-credit-contracts'
import type { SaveSkillInput, SaveSkillResult, SkillLibraryItem, SkillLibraryQuery } from './skill-library'
import type { SkillRewriteInput, SkillRewriteResult } from './skill-rewrite'
import type {
  ClientProfile,
  EnterpriseLogoUploadResponse,
  PersonalRechargeOrder,
  PersonalRechargeRequest,
  PersonalRechargeReconcileResult,
  PersonalRechargeStatusResponse,
  UserAvatarUploadResponse,
} from './profile-wallet-contracts'
import type {
  ClientTask,
  TaskReadView,
  ClientTaskStats,
  CreateTaskRequest,
  Subscription,
  EmployeeStatus,
  EmployeeSkillsResponse,
  SkillPreviewResponse,
  ForgetAccountResult,
  LoginRequest,
  LoginResult,
  LogoutResult,
  PasswordAvailabilityResult,
  RememberedAccountsResult,
  RememberedPasswordResult,
  TaskError,
  TaskExecutionEvent,
  TaskListResult,
  TaskResult,
  RerunTaskOutcome,
  TaskRunListResult,
  TaskRunResult,
  TaskTimelineResult,
  ClientTaskMessage,
  ArrangementPlanResult,
  ArrangementExecutionResult,
  ArrangementDraftDocument,
  ArrangementExecutionSettings,
  ArrangementDraftListResult,
  ArrangementDraftPreflightResult,
  ArrangementPlanSnapshot,
  ArrangementDraftResult,
  ArrangementPlanningProgress,
  ToolAuthorizationRequest,
} from './types'

export interface IpcError {
  message: string
  statusCode?: number
  code?: string
  retryAfterMs?: number
  platformCode?: string
  requestId?: string
  maxBytes?: number
  limitScope?: 'file' | 'request'
  diagnostic?: import('./api-diagnostic').ApiDiagnostic
}

export interface IpcCommandResult {
  success: boolean
  error?: IpcError
}

export type UpdateState =
  | { status: 'idle'; currentVersion: string }
  | { status: 'checking'; currentVersion: string }
  | {
      status: 'available'
      currentVersion: string
      version: string
      releaseDate: string | null
      releaseNotes: string[]
      downloadMode?: 'external'
      downloadOpened?: boolean
    }
  | {
      status: 'downloading'
      currentVersion: string
      version: string
      percent: number
      transferred: number
      total: number
      bytesPerSecond: number
    }
  | { status: 'downloaded'; currentVersion: string; version: string }
  | { status: 'not-available'; currentVersion: string; checkedAt: string }
  | {
      status: 'error'
      currentVersion: string
      operation: 'check' | 'download' | 'cancel' | 'install'
      message: string
      retryable: boolean
    }

export interface UpdateStateResult extends IpcCommandResult {
  state?: UpdateState
}

export interface UploadInput {
  bytes: Uint8Array
  filename: string
  contentType: string
}

export interface ClientProfileResult extends IpcCommandResult {
  data?: ClientProfile
}

export type AccountSettingsResult<T> = IpcCommandResult & { data?: T }

export interface UserAvatarUploadResult extends IpcCommandResult {
  data?: UserAvatarUploadResponse
}

export interface EnterpriseLogoUploadResult extends IpcCommandResult {
  data?: EnterpriseLogoUploadResponse
}

export interface PersonalRechargeOrderResult extends IpcCommandResult {
  data?: PersonalRechargeOrder
}

export interface PersonalRechargeStatusResult extends IpcCommandResult {
  data?: PersonalRechargeStatusResponse
}

export interface PersonalRechargeReconcileIpcResult extends IpcCommandResult {
  data?: PersonalRechargeReconcileResult
}

export interface TaskCommandResult {
  success: boolean
  error?: TaskError
}

export interface InstanceListResult extends IpcCommandResult {
  data?: Subscription[]
}

export interface EmployeeStatusResult extends IpcCommandResult {
  data?: EmployeeStatus[]
}

export interface OrganizationResult extends IpcCommandResult {
  data?: EnterpriseOrganization
}

export interface ModelCatalogResult extends IpcCommandResult {
  data?: ModelCatalogEntry[]
}

export interface EnterpriseModelConfigResult extends IpcCommandResult {
  data?: { defaultChatModel: string }
}

export interface ComputeCenterOverview {
  allowance: ComputeAllowance
  wallet: PersonalWallet
  breakdown: ComputeUsageBreakdown
}

export interface ComputeCenterOverviewResult extends IpcCommandResult {
  data?: ComputeCenterOverview
}

export interface WalletTransactionsResult extends IpcCommandResult {
  data?: WalletTransactionsPage
}

export interface ComputeUsageRecordsResult extends IpcCommandResult {
  data?: ComputeUsageRecordsPage
}

export interface ComputeUsageBreakdownResult extends IpcCommandResult {
  data?: ComputeUsageBreakdown
}

export interface EmployeeSkillsResult extends IpcCommandResult {
  data?: EmployeeSkillsResponse
}

export interface SkillPreviewResult extends IpcCommandResult {
  data?: SkillPreviewResponse
}

export interface TaskStatsResult extends IpcCommandResult {
  stats?: ClientTaskStats
}

export interface SelectDirectoryResult extends IpcCommandResult {
  path?: string | null
}

export interface DefaultWorkspaceDirectoryResult extends IpcCommandResult {
  path?: string | null
}

export interface CreateTaskInput extends CreateTaskRequest {
  subscriptionId: string
}

export interface ExecuteTaskInput {
  taskId: string
}

export interface ContinueTaskInput {
  messageId?: string
  approveConversationFullFileAccess?: true
  scheduleDraftAction?: import('./scheduled-creation').ConversationScheduleDraftAction
  knowledge?: KnowledgeSelection
  taskId: string
  prompt: string
  attachmentSessionId?: string
  recoveryMode?: 'strict' | 'confirm_rebuild' | 'auto_rebuild_from_task_history'
  confirmRecovery?: boolean
  attachmentRefs?: import('./attachment-contracts').AttachmentRef[]
}

export interface CreateConversationInput {
  knowledge?: KnowledgeSelection
  title: string
  prompt: string
  workDir?: string
  subscriptionId: string
  attachmentRefs?: import('./attachment-contracts').AttachmentRef[]
  attachmentSessionId?: string
}

export type SwitchConversationEmployeeInput = {
  taskId: string
} & ({ kind: 'general'; modelId: string } | { kind?: 'employee'; subscriptionId: string })

export interface SwitchConversationModelInput {
  taskId: string
  modelId: string
}

export interface RetryTaskInput {
  taskId: string
  nodeId?: string
  inputReply?: import('./arrangement-input').ArrangementInputReply
}

export interface TaskMessagesResult {
  success: boolean
  messages?: ClientTaskMessage[]
  error?: TaskError
}

export interface PlanArrangementDraftInput {
  probeSubmission?: boolean
  draftId: string
  expectedRevision: number
  modelId: string
}

export interface CancelArrangementPlanningInput {
  draftId: string
  planningId: string
}

export interface RequestEmployeeAccessInput {
  draftId: string
  expectedRevision: number
  stepId: string
  employeeId: string
}

export interface GetEmployeeAccessRequestInput {
  draftId: string
  requestId: string
}

export interface ArrangementPlanningStartResult extends IpcCommandResult {
  draftId?: string
  planningId?: string
  status?: 'planning'
}

export interface ArrangementPlanningCancelResult extends IpcCommandResult {
  cancelled?: boolean
}

export interface ToolApprovalResponse {
  /** Approval responses are matched by requestId only. */
  requestId: string
  approved: boolean
  reason?: string
}

export type RuntimePlatform = 'darwin' | 'win32' | 'linux' | 'unknown'
export type WindowTheme = 'light' | 'dark'

export interface WindowChromeRuntime {
  height: number
  rightInset: number
}

export interface ElectronAPI {
  browserWorkspaceCommand?(input: import('./browser-workspace').BrowserWorkspaceCommand): Promise<IpcCommandResult & { data?: import('./browser-workspace').BrowserWorkspaceState }>
  browserWorkspaceViewport?(input: import('./browser-workspace').BrowserWorkspaceViewport): void
  onBrowserWorkspaceChanged?(callback: (taskId: string) => void): () => void
  getConnectorState(id: import('./connectors').ConnectorId): Promise<{ success: boolean; data?: import('./connectors').ConnectorState; error?: IpcError }>
  getWechatState(): Promise<IpcCommandResult & { data?: WechatConnectorState }>
  configureWechatWorkspace(taskId: string, enable: boolean): Promise<IpcCommandResult & { data?: WechatConnectorState }>
  listWechatMedia(taskId: string): Promise<IpcCommandResult & { data?: WechatMediaInfo[] }>
  saveWechatMedia(taskId: string, id: string): Promise<IpcCommandResult & { cancelled?: boolean }>
  sendWechatMedia(taskId: string, kind: WechatMediaKind): Promise<IpcCommandResult & { cancelled?: boolean }>
  beginWechatScan(scanId: string): Promise<IpcCommandResult & { data?: WechatScanDisplay }>
  pollWechatScan(scanId: string, pin?: string): Promise<IpcCommandResult & { data?: WechatScanProgress }>
  openWechatBackup(scanId: string): Promise<IpcCommandResult>
  cancelWechatScan(scanId: string): Promise<IpcCommandResult>
  confirmWechatBinding(scanId: string, modelId: string, allowScannedAccount: true, permissionPreset?: WechatPermissionPreset, allowFullFileAccess?: true): Promise<IpcCommandResult & { data?: WechatConnectorState }>
  disconnectWechat(): Promise<IpcCommandResult>
  connectConnector(id: import('./connectors').ConnectorId): Promise<{ success: boolean; error?: IpcError }>
  configureWecomChannel(input: import('./wecom-channel').WecomChannelAction): Promise<{ success: boolean; data?: import('./connectors').ConnectorState; error?: IpcError }>
  connectQQMail(credentials: import('./connectors').QQMailCredentials): Promise<{ success: boolean; error?: IpcError }>
  connectMailAssistant(credentials: import('./mail-assistant').MailAssistantCredentials): Promise<{ success: boolean; error?: IpcError }>
  connectGitHub(credentials: import('./connectors').GitHubCredentials): Promise<{ success: boolean; error?: IpcError }>
  connectDatabase(credentials: import('./connectors').DatabaseCredentials): Promise<{ success: boolean; error?: IpcError }>
  pickDatabaseFile(): Promise<{ success: boolean; data?: string; error?: IpcError }>
  connectYutong(credentials: import('./connectors').YutongCredentials): Promise<{ success: boolean; error?: IpcError }>
  connectWangdiantong(credentials: import('./connectors').WangdiantongCredentials): Promise<{ success: boolean; error?: IpcError }>
  disconnectConnector(id: import('./connectors').ConnectorId): Promise<{ success: boolean; error?: IpcError }>
  resolveDouyinShare(url: string): Promise<IpcCommandResult & { data?: { id: string } }>
  getSkillImportState: () => Promise<IpcCommandResult & { data?: import('./skill-import-contracts').SkillImportStateView }>
  confirmSkillImportConsent: (input: { pairingId: string; rememberDevice: boolean; scope: 'user' | 'project' | 'all'; rootIds: string[] }) => Promise<IpcCommandResult>
  selectSkillImportRoot: () => Promise<IpcCommandResult>
  removeSkillImportRoot: (input: { rootId: string }) => Promise<IpcCommandResult>
  cancelSkillImport: (input: { sessionId: string }) => Promise<IpcCommandResult>
  revokeSkillImportDevice: (input: { deviceId: string; instanceId: string }) => Promise<IpcCommandResult>
  setSkillImportVisible: (input: { visible: boolean }) => Promise<IpcCommandResult>
  onSkillImportStateChanged: (callback: (state: import('./skill-import-contracts').SkillImportStateView) => void) => () => void
  getScheduledWorkSource: (taskId: string) => Promise<IpcCommandResult & { data?: import('./scheduled-tasks').WorkScheduleContext }>
  createScheduledTaskFromWork: (value: import('./scheduled-tasks').CreateWorkSchedule) => Promise<IpcCommandResult & { data?: import('./scheduled-tasks').ScheduledDefinition }>
  editScheduledTaskFromWork: (value: import('./scheduled-tasks').EditWorkSchedule) => Promise<IpcCommandResult & { data?: import('./scheduled-tasks').ScheduledDefinition }>
  submitScheduledCreation: (value: import('./scheduled-creation').ScheduledCreationRequest) => Promise<IpcCommandResult & { data?: import('./scheduled-creation').ScheduledCreation }>
  cancelScheduledCreation: (value: { id: string; expectedRevision: number }) => Promise<IpcCommandResult & { data?: import('./scheduled-creation').ScheduledCreation }>
  deleteScheduledCreation: (value: { id: string; expectedRevision: number }) => Promise<IpcCommandResult & { data?: import('./scheduled-creation').ScheduledCreation }>
  listScheduledTasks: () => Promise<IpcCommandResult & { data?: import('./scheduled-tasks').ScheduledSnapshot }>
  onScheduledCreationsChanged: (callback: () => void) => () => void
  interpretScheduleTime: (value: import('./scheduled-tasks').ScheduleTimeRequest) => Promise<IpcCommandResult & { data?: import('./scheduled-tasks').ScheduleTimeResult }>
  createScheduledTask: (value: { requestId: string; input: import('./scheduled-tasks').ScheduleInput }) => Promise<IpcCommandResult & { data?: import('./scheduled-tasks').ScheduledDefinition }>
  editScheduledTask: (value: import('./scheduled-tasks').ScheduleMutation & { input: import('./scheduled-tasks').ScheduleInput }) => Promise<IpcCommandResult & { data?: import('./scheduled-tasks').ScheduledDefinition }>
  applyScheduledOutputRequirements: (value: import('./scheduled-output-requirements').ApplyScheduledOutputRequirements) => Promise<IpcCommandResult & { data?: import('./scheduled-tasks').ScheduledDefinition }>
  planScheduledTask: (value: import('./scheduled-tasks').ScheduleMutation) => Promise<IpcCommandResult & { data?: import('./scheduled-tasks').ScheduledDefinition }>
  confirmScheduledTask: (value: import('./scheduled-tasks').ScheduleMutation) => Promise<IpcCommandResult & { data?: import('./scheduled-tasks').ScheduledDefinition }>
  pauseScheduledTask: (value: import('./scheduled-tasks').ScheduleMutation) => Promise<IpcCommandResult & { data?: import('./scheduled-tasks').ScheduledDefinition }>
  deleteScheduledTask: (value: import('./scheduled-tasks').ScheduleMutation) => Promise<IpcCommandResult & { data?: import('./scheduled-tasks').ScheduledDefinition }>
  checkScheduledRun: (id: string) => Promise<IpcCommandResult>
  retryFailedScheduledRun: (id: string) => Promise<IpcCommandResult & { data?: { runId: string } }>
  runScheduledTaskNow: (value: import('./scheduled-tasks').ScheduledRunNowRequest) => Promise<IpcCommandResult & { data?: { runId: string } }>
  cancelScheduledRun: (id: string) => Promise<IpcCommandResult>
  resumeScheduledTasks: () => Promise<IpcCommandResult>
  requestKnowledge: <R extends KnowledgeRequestInput>(input: R) => Promise<KnowledgeResult<R['action']>>
  downloadKnowledgeDocument: (input: KnowledgeDownloadRequest) => Promise<IpcCommandResult & { cancelled?: boolean }>
  cancelKnowledgeRequests: (requestIds: string[]) => Promise<IpcCommandResult>
  getSpeechPermission: () => Promise<IpcCommandResult & { data?: { permission: SpeechPermission } }>
  openSpeechSystemSettings: () => Promise<IpcCommandResult>
  setSpeechEnabled: (input: { enabled: boolean; consent?: boolean }) => Promise<IpcCommandResult & { data?: { permission: SpeechPermission } }>
  beginSpeechRecording: (input: { recordingId: string; consent?: boolean }) => Promise<IpcCommandResult & { data?: SpeechStart }>
  recognizeSpeech: (input: SpeechAudio) => Promise<IpcCommandResult & { data?: SpeechResult }>
  cancelSpeechRecording: (input: { recordingId: string }) => Promise<IpcCommandResult>
  getTaskVideo: (taskId: string) => Promise<IpcCommandResult & { data?: VideoTaskView | null }>
  importVideoReferences: (taskId: string) => Promise<IpcCommandResult & { data?: MediaAssetView[] }>
  importReferenceVideos: (input: { taskId: string; profileId: string }) => Promise<IpcCommandResult & { data?: import('./video-references').VideoReferenceView[] }>
  uploadReferenceVideo: (input: { taskId: string; profileId: string; localAssetId: string }) => Promise<IpcCommandResult>
  cancelReferenceVideoUpload: (input: { taskId: string; localAssetId: string }) => Promise<IpcCommandResult>
  removeReferenceVideo: (input: { taskId: string; localAssetId: string }) => Promise<IpcCommandResult>
  getVideoReferences: (taskId: string) => Promise<IpcCommandResult & { data?: MediaAssetView[] }>
  generateTaskVideo: (input: { taskId: string; input: VideoGenerationInput }) => Promise<IpcCommandResult & { data?: VideoJobView; cancelled?: boolean }>
  previewVideoOutput: (input: { taskId: string; jobId: string; outputId: string }) => Promise<IpcCommandResult & { data?: { mime: 'video/mp4' | 'video/webm'; bytes: Uint8Array } | { mime: 'video/mp4' | 'video/webm'; opened: true } }>
  exportVideoOutput: (input: { taskId: string; jobId: string; outputId: string }) => Promise<IpcCommandResult & { cancelled?: boolean }>
  resumeVideoTracking: (input: { taskId: string; jobId: string }) => Promise<IpcCommandResult>
  retryVideoSave: (input: { taskId: string; jobId: string }) => Promise<IpcCommandResult>
  getTaskMedia: (taskId: string, options?: { refreshCapabilities?: boolean }) => Promise<IpcCommandResult & { data?: MediaTaskView }>
  setMediaReferenceSelection: (input: { taskId: string; assetIds: string[] }) => Promise<IpcCommandResult>
  importMediaReferences: (taskId: string) => Promise<IpcCommandResult & { data?: MediaAssetView[] }>
  generateTaskMedia: (input: { taskId: string; input: MediaGenerationInput }) => Promise<IpcCommandResult & { data?: MediaJobView }>
  previewMediaAsset: (input: { taskId: string; assetId: string }) => Promise<IpcCommandResult & { data?: MediaPreview }>
  exportMediaAsset: (input: { taskId: string; assetId: string }) => Promise<IpcCommandResult & { cancelled?: boolean }>
  retryMediaSave: (input: { taskId: string; jobId: string }) => Promise<IpcCommandResult>
  cancelMediaJob: (input: { taskId: string; jobId: string; cancelUpstream: boolean }) => Promise<IpcCommandResult>
  resumeMediaTracking: (input: { taskId: string; jobId: string }) => Promise<IpcCommandResult>
  redoMediaJob: (input: { taskId: string; jobId: string }) => Promise<IpcCommandResult & { data?: MediaJobView; cancelled?: boolean }>
  getUpdateState: () => Promise<UpdateStateResult>
  checkForUpdate: () => Promise<IpcCommandResult>
  downloadUpdate: () => Promise<IpcCommandResult>
  cancelUpdateDownload: () => Promise<IpcCommandResult>
  installUpdate: () => Promise<IpcCommandResult>
  onUpdateStateChanged: (callback: (state: UpdateState) => void) => () => void
  listNotifications: (query?: NotificationQuery) => Promise<IpcCommandResult & { data?: NotificationPage }>
  getUnreadNotificationCount: (query?: NotificationCategoryQuery) => Promise<IpcCommandResult & { data?: { count: number } }>
  markNotificationRead: (id: string) => Promise<IpcCommandResult>
  markAllNotificationsRead: (query?: NotificationCategoryQuery) => Promise<IpcCommandResult>
  deleteNotification: (id: string) => Promise<IpcCommandResult>
  clearReadNotifications: (query?: NotificationCategoryQuery) => Promise<IpcCommandResult>
  openNotificationAction: (url: string) => Promise<IpcCommandResult>
  openMarketplace: () => Promise<IpcCommandResult>
  onNotificationUpdate: (callback: (event: NotificationUpdate) => void) => () => void
  platform: RuntimePlatform
  windowChrome: WindowChromeRuntime
  onWindowExpandedChanged: (callback: (expanded: boolean) => void) => () => void
  setWindowTheme: (theme: WindowTheme) => Promise<IpcCommandResult>
  reportRenderFailure?: (kind: 'TypeError' | 'RangeError' | 'ReferenceError' | 'Error') => Promise<IpcCommandResult>
  windowClose: (command: WindowCloseCommand) => Promise<IpcCommandResult & { data?: WindowCloseBehavior }>
  pasteIntoFocusedEditor: () => Promise<IpcCommandResult>
  onWindowCloseRequested: (callback: (requestId: number) => void) => () => void
  listSkillLibrary: (input?: SkillLibraryQuery) => Promise<IpcCommandResult & { data?: SkillLibraryItem[]; skippedCount?: number; updatedAt?: number; retryAt?: number }>
  previewLibrarySkill: (input: { capabilityId: string; versionId: string }) => Promise<IpcCommandResult & { data?: string }>
  rewriteLibrarySkill: (input: SkillRewriteInput) => Promise<IpcCommandResult & { data?: SkillRewriteResult }>
  cancelSkillRewrite: (input: { requestId: string }) => Promise<IpcCommandResult>
  selectSkillVersion: (input: { capabilityId: string; versionId: string }) => Promise<IpcCommandResult & { data?: SkillLibraryItem }>
  savePersonalSkill: (input: SaveSkillInput) => Promise<IpcCommandResult & { data?: SaveSkillResult }>
  retryPersonalSkillUpload: (input: { capabilityId: string; idempotencyKey: string }) => Promise<IpcCommandResult & { data?: SaveSkillResult }>
  deleteLocalSkillCopy: (input: { capabilityId: string; idempotencyKey: string }) => Promise<IpcCommandResult & { data?: SkillLibraryItem }>
  beginAttachmentImport: (input: { target: AttachmentImportTarget; idempotencyKey?: string }) => Promise<IpcCommandResult & { data?: AttachmentImportSession }>
  getWechatShareState: (input: WechatShareOwner) => Promise<IpcCommandResult & { data?: WechatShareState }>
  onWechatShareAvailable: (handler: () => void) => () => void
  openWechatShare: (input: WechatShareOwner & { shareId: string; sessionId: string; composerId: string }) => Promise<IpcCommandResult & { data?: WechatTranscriptPreview & { expiresAt: number } }>
  dismissWechatShare: (input: WechatShareOwner & { shareId: string }) => Promise<IpcCommandResult>
  finishWechatShare: (input: WechatShareOwner & { sessionId: string; composerId: string; previewId: string; add: boolean }) => Promise<IpcCommandResult & { data?: AttachmentImportSession }>
  getWindowsWechatShareStatus: () => Promise<IpcCommandResult & { data?: WindowsWechatShareStatus }>
  enableWindowsWechatShare: (finishLocalSigning?: boolean) => Promise<IpcCommandResult & { data?: WindowsWechatShareStatus }>
  disableWindowsWechatShare: () => Promise<IpcCommandResult & { data?: WindowsWechatShareStatus }>
  openWindowsWechatShareCertificate: () => Promise<IpcCommandResult & { data?: boolean }>
  cancelWindowsWechatShareSigning: () => Promise<IpcCommandResult & { data?: WindowsWechatShareStatus }>
  selectAttachments: (input: { sessionId: string; operationId?: string; single?: boolean }) => Promise<IpcCommandResult & { cancelled?: boolean; skippedEmpty?: string[]; data?: AttachmentImportSession | AttachmentView[] }>
  previewAttachmentFolder: (input: { sessionId: string; composerId: string; pasteId: string }) => Promise<IpcCommandResult & { data?: AttachmentFolderPreview }>
  importAttachmentFolder: (input: { sessionId: string; previewId: string; candidateIds: string[] }) => Promise<IpcCommandResult & { data?: AttachmentImportSession }>
  listAttachments: (input: { sessionId: string }) => Promise<IpcCommandResult & { data?: AttachmentImportSession | AttachmentView[] }>
  removeAttachment: (input: { sessionId: string; attachmentId: string; expectedRevision?: number }) => Promise<IpcCommandResult>
  cancelAttachmentImport: (input: { sessionId: string }) => Promise<IpcCommandResult>
  attachmentStorage: (input: AttachmentStorageAction) => Promise<IpcCommandResult & { data?: AttachmentStorageState }>
  previewAttachment: (input: AttachmentPreviewRequest) => Promise<IpcCommandResult & { data?: AttachmentPreview }>
  bindAttachmentPaste: (input: { composerId: string; sessionId: string; target: AttachmentImportTarget; isEnabled?: () => boolean; onFolderPaste?: (pasteId: string | null) => void; onPasteEdit?: (input: { operationId: string; composerId: string; text: string; selectionStart: number; selectionEnd: number; editorVersion: number }) => boolean }) => () => void
  onAttachmentPaste: (callback: (event: { composerId: string; sessionId: string; operationId: string; source?: 'paste' | 'drop'; text?: string; status?: 'started' | 'completed' | 'failed'; error?: string; skippedEmpty?: string[] }) => void) => () => void
  login: (credentials: LoginRequest) => Promise<LoginResult>
  listRememberedAccounts: () => Promise<RememberedAccountsResult>
  getRememberedPassword: (email: string) => Promise<PasswordAvailabilityResult>
  /** Only invoked by an explicit password reveal gesture; never cache this response. */
  revealRememberedPassword: (email: string) => Promise<RememberedPasswordResult>
  forgetAccount: (email: string) => Promise<ForgetAccountResult>
  openForgotPassword: () => Promise<IpcCommandResult>
  logout: () => Promise<LogoutResult>
  getSubscriptions: () => Promise<InstanceListResult>
  getPlatformEmployeeCatalog: () => Promise<IpcCommandResult & { data?: PlatformEmployeeCatalogEntry[] }>
  getMultimediaSettings: (input: { subscriptionId: string }) => Promise<IpcCommandResult & { data?: MultimediaSettings }>
  mediaQuotePreference: (input: MediaQuotePreferenceAction) => Promise<IpcCommandResult & { data?: { enabled: boolean } }>
  getEmployeeStatus: () => Promise<EmployeeStatusResult>
  getEnterpriseOrganization: () => Promise<OrganizationResult>
  getEnabledModels: (scope?: 'general') => Promise<ModelCatalogResult>
  getEnterpriseModelConfig: () => Promise<EnterpriseModelConfigResult>
  getClientProfile: () => Promise<ClientProfileResult>
  getAccountProfile: () => Promise<AccountSettingsResult<AccountProfile>>
  updateAccountName: (input: AccountNameInput) => Promise<AccountSettingsResult<AccountProfile>>
  verifyAccountEmail: () => Promise<AccountSettingsResult<AccountMessage>>
  changeAccountEmail: (input: AccountEmailChangeInput) => Promise<AccountSettingsResult<AccountMessage>>
  changeAccountPassword: (input: AccountPasswordInput) => Promise<AccountSettingsResult<AccountPasswordResult>>
  uploadUserAvatar: (input: UploadInput) => Promise<UserAvatarUploadResult>
  uploadEnterpriseLogo: (input: UploadInput) => Promise<EnterpriseLogoUploadResult>
  createPersonalRecharge: (input: PersonalRechargeRequest) => Promise<PersonalRechargeOrderResult>
  getPersonalRecharge: (orderNo: string) => Promise<PersonalRechargeStatusResult>
  reconcilePersonalRecharge: (orderNo: string) => Promise<PersonalRechargeReconcileIpcResult>
  getComputeCenterOverview: () => Promise<ComputeCenterOverviewResult>
  getPersonalWalletTransactions: (query: ComputePageQuery) => Promise<WalletTransactionsResult>
  getComputeUsageRecords: (query: ComputeUsageQuery) => Promise<ComputeUsageRecordsResult>
  getComputeUsageBreakdown: (days: ComputeBreakdownDays) => Promise<ComputeUsageBreakdownResult>
  getEmployeeSkills: (employeeId: string) => Promise<EmployeeSkillsResult>
  previewSkill: (versionId: string) => Promise<SkillPreviewResult>
  createTask: (data: CreateTaskInput) => Promise<TaskResult>
  createConversation: (data: CreateConversationInput) => Promise<TaskResult>
  executeTask: (task: string | ExecuteTaskInput) => Promise<IpcCommandResult>
  continueTask: (input: ContinueTaskInput) => Promise<IpcCommandResult & { queued?: boolean }>
  conversationQueue: (input: import('./conversation-queue').ConversationQueueInput) => Promise<IpcCommandResult & { queue?: import('./conversation-queue').ConversationQueueView }>
  switchConversationEmployee: (input: SwitchConversationEmployeeInput) => Promise<IpcCommandResult & { plan?: ArrangementPlanSnapshot }>
  switchConversationModel: (input: SwitchConversationModelInput) => Promise<IpcCommandResult & { plan?: ArrangementPlanSnapshot }>
  getTaskMessages: (taskId: string) => Promise<TaskMessagesResult>
  retryTask: (input: string | RetryTaskInput) => Promise<IpcCommandResult>
  rerunTask: (input: { taskId: string; requestId: string; inputStrategy?: 'current' | 'snapshot' }) => Promise<({ success: true } & RerunTaskOutcome) | { success: false; error: IpcError }>
  getArrangementDiscussion: (taskId: string) => Promise<IpcCommandResult & { discussion?: ArrangementDiscussionView }>
  sendArrangementDiscussion: (input: ArrangementDiscussionSend) => Promise<IpcCommandResult & { discussion?: ArrangementDiscussionView }>
  getTask: (taskId: string) => Promise<TaskResult>
  getAllTasks: () => Promise<TaskListResult>
  listScriptJobs?: () => Promise<{ success: boolean; jobs?: import('./script-jobs').ScriptJobView[] }>
  controlScriptJob?: (input: { taskId: string; jobId: string; action: 'promote' | 'stop' }) => Promise<{ success: boolean; accepted?: boolean }>
  onScriptJobsChanged?: (callback: () => void) => () => void
  listTaskRuns: (taskId: string) => Promise<TaskRunListResult>
  getTaskContextUsage: (taskId: string) => Promise<IpcCommandResult & { usage?: import('./context-usage').ContextUsage | null }>
  getTaskRun: (taskId: string, runId: string) => Promise<TaskRunResult>
  getTaskTimeline: (taskId: string, runId: string) => Promise<TaskTimelineResult>
  pauseTask: (taskId: string) => Promise<IpcCommandResult>
  cancelTask: (taskId: string, reason?: string, confirmationToken?: string | null) => Promise<IpcCommandResult & { confirmation?: import('./conversation-queue').ConversationStopConfirmation }>
  getArrangementContext: () => Promise<unknown>
  getArrangementPlan: (taskId: string) => Promise<ArrangementPlanResult>
  getArrangementExecution: (taskId: string) => Promise<ArrangementExecutionResult>
  exportWorkDiagnostic: (input: { taskId: string; nodeId: string; nodeRunId: string } | { taskId: string; runId: string }) => Promise<IpcCommandResult & { cancelled?: boolean }>
  previewArrangementDocument: (input: ReadableDocumentPreviewRequest) => Promise<IpcCommandResult & { data?: DocumentPreview }>
  saveWordCopy: (input: DocumentPreviewRequest) => Promise<IpcCommandResult & { cancelled?: boolean }>
  previewResultFile: (input: ResultMediaPreviewRequest) => Promise<IpcCommandResult & { data?: ResultFilePreview }>
  requestCadPreviewTool: (input: CadPreviewToolRequest) => Promise<IpcCommandResult & { data?: CadPreviewToolResult }>
  releaseResultFilePreview: (input: { url: string }) => Promise<IpcCommandResult>
  revealResultFile: (input: ResultFileRequest) => Promise<IpcCommandResult & { archiveFailed?: boolean; attachmentCopy?: boolean }>
  getResultFileSaveStatus: (input: ResultFileRequest) => Promise<IpcCommandResult & { data?: ResultArchiveStatus }>
  runResultFileAction: (input: ResultFileAction) => Promise<IpcCommandResult & { cancelled?: boolean; data?: AttachmentImportSession; attachmentCopy?: boolean }>
  openWorkDeliverable: (input: DocumentPreviewRequest) => Promise<IpcCommandResult>
  confirmArrangementNodes: (input: { taskId: string; nodeIds: string[] }) => Promise<IpcCommandResult>
  listArrangementDrafts: () => Promise<ArrangementDraftListResult>
  listPlanningRecords: () => Promise<IpcCommandResult & { records?: PlanningRecordSummary[] }>
  getPlanningRecord: (draftId: string) => Promise<IpcCommandResult & { snapshot?: PlanningRecordSnapshot }>
  createAndPlanArrangement: (input: AutoPlanningInput) => Promise<IpcCommandResult & { snapshot?: PlanningRecordSnapshot }>
  onPlanningRecordChanged: (callback: (change: PlanningRecordChange) => void) => () => void
  createArrangementDraft: (input: ArrangementDraftDocument) => Promise<ArrangementDraftResult>
  getArrangementDraft: (draftId: string) => Promise<ArrangementDraftResult>
  updateArrangementExecutionSettings: (input: { draftId: string; expectedRevision: number; settings: ArrangementExecutionSettings }) => Promise<ArrangementDraftResult>
  updateArrangementInputs: (input: { draftId: string; expectedRevision: number; inputs: { attachmentSessionId?: string; attachmentCandidates: import('./attachment-contracts').DraftAttachmentCandidate[]; nodes?: Array<{ nodeId: string; inputRefs: import('./attachment-contracts').NodeInputRef[] }> } }) => Promise<ArrangementDraftResult>
  deleteArrangementDraft: (draftId: string) => Promise<unknown>
  validateArrangementDraft: (draftId: string) => Promise<unknown>
  preflightArrangementDraft: (input: { draftId: string; expectedRevision: number }) => Promise<ArrangementDraftPreflightResult>
  confirmArrangementDraft: (input: { draftId: string; expectedRevision: number; idempotencyKey: string }) => Promise<unknown>
  confirmAndStartArrangement: (input: { draftId: string; expectedRevision: number; idempotencyKey: string; fullFileAccess?: true; approveConversationFullFileAccess?: true; scheduledSourceTaskId?: string }) => Promise<{ success: boolean; plan?: ArrangementPlanSnapshot; task?: TaskReadView; execution?: { id: string; status: 'queued' | 'running' }; error?: TaskError }>
  planArrangementDraft: (input: PlanArrangementDraftInput) => Promise<ArrangementPlanningStartResult>
  cancelArrangementPlanning: (input: CancelArrangementPlanningInput) => Promise<ArrangementPlanningCancelResult>
  requestEmployeeAccess: (input: RequestEmployeeAccessInput) => Promise<ArrangementDraftResult>
  getEmployeeAccessRequest: (input: GetEmployeeAccessRequestInput) => Promise<ArrangementDraftResult>
  deleteTask: (input: string | { taskId: string; includeExecutions: true }) => Promise<IpcCommandResult>
  requestReplacementEmployeeAccess: (input: { taskId: string; nodeId: string; employeeId: string }) => Promise<ArrangementExecutionResult>
  refreshReplacementEmployeeAccess: (input: { taskId: string }) => Promise<ArrangementExecutionResult>
  updateTaskDetails: (input: { taskId: string; title?: string; pinned?: boolean }) => Promise<TaskResult>
  getTaskStats: () => Promise<TaskStatsResult>
  selectDirectory: (currentPath?: string) => Promise<SelectDirectoryResult>
  getDefaultWorkspaceDirectory: () => Promise<DefaultWorkspaceDirectoryResult>
  prepareDefaultWorkspaceDirectory: () => Promise<DefaultWorkspaceDirectoryResult>
  resultArchiveSettings: (action: 'get' | 'choose' | 'use-default' | 'open') => Promise<IpcCommandResult & { data?: ResultArchiveSettings }>
  localMediaSettings: (action: LocalMediaSettingsAction) => Promise<IpcCommandResult & { data?: LocalMediaSettings }>
  fileStorage: (input: FileStorageCommand) => Promise<IpcCommandResult & { data?: FileStorageState }>
  selectDefaultWorkspaceDirectory: () => Promise<DefaultWorkspaceDirectoryResult>
  clearDefaultWorkspaceDirectory: () => Promise<DefaultWorkspaceDirectoryResult>
  onPiEvent: (callback: (event: TaskExecutionEvent) => void) => () => void
  onToolApprovalRequest: (callback: (request: ToolAuthorizationRequest) => void) => () => void
  onTaskUpdated: (callback: (task: ClientTask) => void) => () => void
  onTaskListUpdated: (callback: (tasks: ClientTask[]) => void) => () => void
  onTaskNotificationOpened: (callback: (taskId: string) => void) => () => void
  onAuthenticationRequired: (callback: () => void) => () => void
  onArrangementPlanningEvent: (callback: (event: ArrangementPlanningProgress) => void) => () => void
  sendToolApprovalResponse: (response: ToolApprovalResponse) => void
}
