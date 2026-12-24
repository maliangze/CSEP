import { NotificationService } from '../service/notification-service'
import type { BrowserWorkspace } from './browser-workspace'
import { BrowserWorkspaceService } from '../service/browser-workspace-service'
import { NotificationSocket } from '../common/platform/notification-socket'
import { SkillSubmissionStore } from '../data/skill-submission-store'
import { SkillLibraryService } from '../service/skill-library-service'
import type { SkillImportService } from '../service/skill-import-service'
import { KnowledgeService } from '../service/knowledge-service'
import { KnowledgeApi } from '../common/platform/knowledge-api'
import { ResultFileService } from '../service/result-file-service'
import { describeConversationResult, ResultFileStore } from '../data/result-file-store'
import { ResultArchiveStore, type GeneratedMediaOutput } from '../data/result-archive-store'
import { ResultArchiveService } from '../service/result-archive-service'
import { LocalMediaSettingsStore } from '../data/local-media-settings-store'
import { StorageLayout } from '../data/storage-layout'
import { FileStorageService } from '../service/file-storage-service'
import { MediaQuotePreferenceStore } from '../data/media-quote-preference-store'
import { MediaQuoteApproval } from '../service/media-quote-approval'
import { LocalMediaSettingsService } from '../service/local-media-settings-service'
import { localMediaTarget } from '../domain/local-media-platform'
import { finalDeliveryFileSchema } from '../domain/arrangement-delivery'
import { WindowsWechatShareService } from '../service/windows-wechat-share-service'
import { createWindowsWechatShareInstaller } from './create-windows-wechat-share-installer'
import { createWindowsShareProtocolClient } from './windows-share-protocol-client'
/**
 * 后端组合根。
 *
 * 所有存储、服务和运行时依赖都在这里绑定。除运行时的惰性加载外，业务模块不创建
 * 隐藏单例，因此入口、生命周期和依赖方向都能从这个文件追踪。
 */
import { basename, dirname, isAbsolute, join } from 'node:path'
import { app, safeStorage, shell, systemPreferences } from 'electron'
import { ConnectorService } from '../service/connector-service'
import { WechatBindingService } from '../service/wechat-binding-service'
import { WechatBindingStore } from '../data/wechat-binding-store'
import { WechatInboxStore } from '../data/wechat-inbox-store'
import { WechatMediaStore } from '../data/wechat-media-store'
import { captureWechatWorkspace } from '../data/wechat-workspace'
import type { ConnectorRegistryPort } from '../domain/connectors'
import { SpeechSystemAccess } from './speech-system-access'
import { AuthSessionManager } from '../common/platform/auth-session-manager'
import { EmploymentTokenManager } from '../common/platform/employment-token-manager'
import { getSubscriptions, getEmployeeRuntime, getEnabledModels, getEnterpriseOverview, getAllPlatformEmployees, createEmployeeAccessRequest, getEmployeeAccessRequest, getEmployeeSkills, listSkillVersions, previewSkill, createPersonalSkillVersion } from '../common/platform/platform-api'
import { config } from '../common/config'
import { loadOnce, type LazyAsync } from '../common/load-once'
import { logger } from '../common/logger'
import { describeError } from '../common/redact'
import { settleWithTimeout } from '../common/with-timeout'
import { SkillVersionStore } from '../data/skill-version-store'
import { ModelTraceStore } from '../data/model-trace-store'
import type { ModelTraceFactory } from '../domain/model-trace'
import { TaskMetadataStore } from '../data/task-metadata-store'
import { TaskRunStore } from '../data/task-run-store'
import { WorkPlanStore } from '../data/work-plan-store'
import { ArrangementCheckpointStore } from '../data/arrangement-checkpoint-store'
import { SkillStore } from '../pi/sdk/pi-skill-packages'
// 必须是 import type：静态加载运行时会把 pi SDK 拉到兼容层之前，
// Electron 33 上以 `markAsUncloneable is not a function` 崩在启动路径。
import type { TaskRuntime } from '../runtime/task-runtime'
import { TaskManager } from '../runtime/task-manager'
import type { RendererPort } from '../runtime/task-notifier'
import type { ArrangementPlannerPort } from '../domain/arrangement-planner'
import type { TaskOwnerScope } from '../data/scope-path'
import { EmployeeAuthorizer } from '../service/employee-authorizer'
import { EmployeeDirectory } from '../service/employee-directory'
import { ConversationService } from '../service/conversation-service'
import { ConversationQueueService } from '../service/conversation-queue-service'
import { ConversationQueueStore } from '../data/conversation-queue-store'
import { ArrangementDiscussionStore } from '../data/arrangement-discussion-store'
import { runtimeFailureEvent } from '../errors/runtime-feedback'
import { TaskService } from '../service/task-service'
import { TaskCreationGate } from '../service/task-creation-gate'
import { ArrangementService } from '../service/arrangement-service'
import { ArrangementDiagnosticService } from '../service/arrangement-diagnostic-service'
import { ArrangementDiagnosticStore } from '../data/arrangement-diagnostic-store'
import { summarizeArrangementMediaTools } from '../domain/arrangement-media-availability'
import { parseMediaCapabilities } from '../common/platform/media-contract'
import { ArrangementDraftStore } from '../data/arrangement-draft-store'
import { ArrangementProgressStore } from '../data/arrangement-progress-store'
import { ArrangementConfirmationStore } from '../data/arrangement-confirmation-store'
import { ClientMonitorApi } from '../common/platform/client-monitor-api'
import { ClientMonitorStore } from '../data/client-monitor-store'
import { ConversationContextStore } from '../domain/conversation-context'
import { ClientMonitorHistoryService } from '../service/client-monitor-history-service'
import { ClientMonitorService } from '../service/client-monitor-service'
import { SessionRecovery } from '../service/session-recovery'
import { MediaStore } from '../data/media-store'
import { ArrangementMediaLinkStore } from '../data/arrangement-media-link-store'
import { ArrangementMediaAssets } from '../data/arrangement-media-assets'
import { ArrangementMediaService } from '../service/arrangement-media-service'
import { MediaService } from '../service/media-service'
import { SpeechService } from '../service/speech-service'
import { SpeechSettingsStore } from '../data/speech-settings-store'
import type { SpeechRuntimePort } from '../domain/speech'
import { SepRealMediaGateway } from '../data/sep-real-media-gateway'
import type { MediaGatewayPort } from '../domain/media'
import { VideoStore } from '../data/video-store'
import { VideoReferenceStore } from '../data/video-reference-store'
import { SepMockVideoGateway, SepRealVideoGateway } from '../data/sep-video-media-gateway'
import { createVideoScopeAdapter } from '../data/video-scope-adapter'
import { MockVideoHostService, type MockVideoHostOptions } from '../service/mock-video-host-service'
import { VideoRunService } from '../service/video-run-service'
import { ConversationVideoRunService } from '../service/conversation-video-run-service'
import { ConversationMediaService } from '../service/conversation-media-service'
import { AppError } from '../errors/app-error'
import { videoSubmissionRejected } from '../domain/video-media'
import { isMediaSubmissionUnconfirmed, mediaReplayJobs } from '../../src/shared/media-retry'
import { mediaGenerationState } from '../../src/shared/media-execution'
import { prepareUserDataDirectory, ScopePath } from '../data/scope-path'
import { registerMacProfile } from '../data/mac-direct-profiles'
import { DocumentPreviewService } from '../service/document-preview-service'
import { DocumentPreviewStore, writeWordCopy } from '../data/document-preview-store'
import type { DocumentPreviewRuntime } from '../runtime/document-preview-runtime'
import { AttachmentStore } from '../data/attachment-store'
import { isTaskTerminal } from '../domain/task-state-machine'
import { AttachmentService } from '../service/attachment-service'
import type { AttachmentExtractionRuntime } from '../runtime/attachment-extraction-runtime'
import type { XlsxAnalysisRuntime } from '../runtime/xlsx-analysis-runtime'
import type { PdfPageRuntime } from '../runtime/pdf-page-runtime'
import { randomUUID } from 'node:crypto'
import { ScheduledTaskStore } from '../data/scheduled-task-store'
import { ScheduledTaskService } from '../service/scheduled-task-service'
import { scheduledPlanningContext } from '../domain/scheduled-planning'
import { scheduleLoginPrefix } from '../../src/shared/browser-workspace'
import { ScheduledCreationService } from '../service/scheduled-creation-service'
import { ScheduledTaskRunner } from '../service/scheduled-task-runner'
import { ScheduledOperations } from '../service/scheduled-operations'
import { runtimeFileToolPolicy } from '../runtime/file-tool-policy'
import { ScheduledWorkSource } from '../service/scheduled-work-source'
import { validateArrangementNodes, type ArrangementDraft, type RequestedTaskPermissionPolicy } from '../domain/arrangement-plan'
import type { ArrangementWorkPlan, ScheduledNativeScriptPolicy } from '../../src/shared/scheduled-tasks'
import { developmentNativeScriptTarget, macNativePythonAdmitted, nativeScriptAdmission, nativeScriptJobsAdmitted, newScheduleScriptPolicy } from './native-script-admission'

declare const __SEP_NATIVE_CHAT_SCRIPT_IMAGES__: unknown
declare const __SEP_STANDARD_SCRIPT_IMAGES__: unknown
declare const __SEP_ISOLATED_NATIVE_CANDIDATE__: boolean
const isolatedNativeCandidate = typeof __SEP_ISOLATED_NATIVE_CANDIDATE__ !== 'undefined' && __SEP_ISOLATED_NATIVE_CANDIDATE__

function packagedNativeScripts() {
  return nativeScriptAdmission({
    packaged: app.isPackaged, platform: process.platform, arch: process.arch, candidate: isolatedNativeCandidate,
    candidateOptIn: process.env.SEP_NATIVE_CHAT_SANDBOX,
    candidatePins: typeof __SEP_NATIVE_CHAT_SCRIPT_IMAGES__ === 'undefined' ? null : __SEP_NATIVE_CHAT_SCRIPT_IMAGES__,
    standardPins: typeof __SEP_STANDARD_SCRIPT_IMAGES__ === 'undefined' ? null : __SEP_STANDARD_SCRIPT_IMAGES__,
  })
}

const log = logger.child('build-backend')

/** 认证失效清理的预算。stopAll 内部要等 worker.abort() 与在途事件落盘（C7）。 */
export const AUTH_CLEANUP_BUDGET_MS = 5_000

export interface BackendOptions {
  browserWorkspace?: BrowserWorkspace
  skillImport?: SkillImportService
  /** Electron 的 userData 目录。所有持久化路径都从它派生。 */
  userDataDir: string
  /** 推给渲染进程的唯一出口，由 bootstrap/renderer-bridge.ts 实现。 */
  renderer: RendererPort
  /** safeStorage 可用性。注入而非直接 import electron，组装根才能脱离 Electron 单测。 */
  isEncryptionAvailable?: () => boolean
  /** Explicit local/test adapter until SEP media HTTP schemas are finalized. */
  mediaGateway?: MediaGatewayPort
  mediaCapabilities?: import('../service/media-service').MediaServiceOptions['capabilities']
}

/**
 * 装配好的后端。IPC 处理器只跟它打交道，不再有模块级可变状态。
 * 用 `createBackend()` 创建——这个类不导出，避免出现第二个装配入口。
 */
class BackendRuntime {
  readonly browserWorkspace?: BrowserWorkspaceService
  private readonly browserWorkspaceHost?: BrowserWorkspace
  private arrangementDiscussionLifetime = new AbortController()
  readonly connectors: ConnectorService
  readonly wechat: WechatBindingService
  private readonly scheduledOperations: ScheduledOperations
  private readonly connectorRuntime: LazyAsync<ConnectorRegistryPort>
  readonly skillImport?: SkillImportService
  readonly knowledge: KnowledgeService
  readonly authSession: AuthSessionManager
  readonly taskManager: TaskManager
  readonly taskRunStore: TaskRunStore
  readonly taskMetadataStore: TaskMetadataStore
  readonly employees: EmployeeAuthorizer
  readonly tasks: TaskService
  readonly conversations: ConversationService
  readonly conversationQueue: ConversationQueueService
  private wecomChannel?: import('../service/wecom-channel-service').WecomChannelService
  readonly arrangements: ArrangementService
  readonly arrangementDiagnostics: ArrangementDiagnosticService
  readonly attachments: AttachmentService
  private readonly attachmentStore: AttachmentStore
  private readonly attachmentExtractionRuntime: LazyAsync<AttachmentExtractionRuntime>
  private readonly xlsxAnalysisRuntime: LazyAsync<XlsxAnalysisRuntime>
  private readonly pdfPageRuntime: LazyAsync<PdfPageRuntime>
  readonly documentPreviews: DocumentPreviewService
  readonly resultFiles: ResultFileService
  readonly resultArchive: ResultArchiveService
  readonly localMediaSettings: LocalMediaSettingsService
  readonly fileStorage: FileStorageService
  private readonly documentPreviewRuntime: LazyAsync<DocumentPreviewRuntime>
  readonly skills: SkillLibraryService
  readonly clientMonitor: ClientMonitorService
  readonly notifications: NotificationService
  readonly scheduledTasks: ScheduledTaskService
  readonly scheduledCreations: ScheduledCreationService
  readonly media: MediaService
  readonly mediaQuoteApproval: MediaQuoteApproval
  readonly speech: SpeechService
  readonly windowsWechatShare: WindowsWechatShareService
  private readonly speechRuntime: LazyAsync<SpeechRuntimePort>
  readonly video?: MockVideoHostService
  private readonly videoRuns?: VideoRunService
  private readonly conversationVideo?: ConversationVideoRunService
  private readonly arrangementMedia: ArrangementMediaService
  private readonly conversationMedia: ConversationMediaService

  private readonly workPlans: WorkPlanStore
  private readonly arrangementCheckpoints: ArrangementCheckpointStore
  private readonly previewFiles: DocumentPreviewStore
  private readonly userDataDir: string
  private readonly modelTraces: ModelTraceStore
  private readonly createModelTrace: ModelTraceFactory = context => {
    const scope = this.currentScope()
    return scope ? this.modelTraces.recorder(scope, context.taskId, context.title, context.phase) : undefined
  }
  private readonly renderer: RendererPort
  private readonly isEncryptionAvailable: () => boolean
  private readonly runtime: LazyAsync<TaskRuntime>
  private readonly scriptBackends = loadOnce(() => this.loadScriptBackends())
  private readonly arrangementPlanner: LazyAsync<ArrangementPlannerPort>
  private readonly employmentTokens = new Map<string, { manager: EmploymentTokenManager; initialized: Promise<void> }>()
  private authenticationCleanup: Promise<void> | null = null
  private readonly sessionRecovery: SessionRecovery

  constructor({ userDataDir, renderer, isEncryptionAvailable = () => true, mediaGateway, mediaCapabilities, skillImport, browserWorkspace }: BackendOptions) {
    this.browserWorkspaceHost = browserWorkspace
    this.skillImport = skillImport
    this.userDataDir = userDataDir
    const devShareResources = app.isPackaged ? '' : process.env.SEP_WINDOWS_SHARE_TARGET_DEV_RESOURCES?.trim() ?? ''
    const devShareEnabled = process.defaultApp === true && isAbsolute(devShareResources)
    const shareResourcesRoot = devShareEnabled ? devShareResources : process.resourcesPath
    const shareMode = process.platform !== 'win32' || process.arch !== 'x64' ? 'unsupported'
      : app.isPackaged ? 'manage' : devShareEnabled ? 'develop' : process.defaultApp === true ? 'inspect' : 'unsupported'
    const profileArgument = app.isPackaged ? process.argv.find(argument => argument.startsWith('--user-data-dir=')) : undefined
    const shareProtocolClient = devShareEnabled || profileArgument
      ? createWindowsShareProtocolClient(app, process.execPath, devShareEnabled ? [app.getAppPath()] : profileArgument ? [profileArgument] : [])
      : app
    this.windowsWechatShare = new WindowsWechatShareService(this, createWindowsWechatShareInstaller(shareProtocolClient, shareResourcesRoot, shareMode, path => shell.openPath(path)))
    this.modelTraces = new ModelTraceStore(join(userDataDir, 'model-logs'))
    this.renderer = renderer
    this.isEncryptionAvailable = isEncryptionAvailable
    this.connectorRuntime = loadOnce(async () => {
      const { createConnectorRegistry } = await import('./create-connectors')
      const { createWecomChannel } = await import('./create-wecom-channel')
      this.wecomChannel = createWecomChannel({ userDataDir, encryption: wechatEncryption, scope: this,
        employees: this.employees, tasks: this.tasks, queue: this.conversationQueue, runs: this.taskRunStore,
        attachments: this.attachmentStore })
      return createConnectorRegistry({
        userDataDir, packaged: app.isPackaged, resourcesPath: process.resourcesPath,
        encryption: {
          available: () => safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'),
          encrypt: (value: string) => safeStorage.encryptString(value).toString('base64'),
          decrypt: (value: string) => safeStorage.decryptString(Buffer.from(value, 'base64')),
        },
        currentScope: () => this.currentScope(), open: url => shell.openExternal(url), wecomChannel: this.wecomChannel,
      })
    })
    this.connectors = new ConnectorService(this, () => this.connectorRuntime.get())
    const wechatEncryption = {
      available: () => safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'),
      encrypt: (value: string) => safeStorage.encryptString(value).toString('base64'),
      decrypt: (value: string) => safeStorage.decryptString(Buffer.from(value, 'base64')),
    }
    const wechatInbox = new WechatInboxStore(userDataDir, wechatEncryption)
    const wechatMedia = new WechatMediaStore(userDataDir)
    this.wechat = new WechatBindingService({
      scope: this, storageAvailable: wechatEncryption.available, bindings: new WechatBindingStore(userDataDir, wechatEncryption), inbox: wechatInbox,
      scan: async signal => (await import('../runtime/wechat-ilink')).WechatIlinkScan.begin(app.getVersion(), signal),
      openBackup: url => shell.openExternal(url), authorizeModel: modelId => this.employees.authorizeModel(modelId),
      createConversation: (owner, taskId, model, assertCurrent, permissionPreset) => this.tasks.createEmptyConversation(owner, taskId, model,
        path => captureWechatWorkspace(path, userDataDir, taskId), assertCurrent, permissionPreset),
      open: async (owner, binding, isCurrent, onStatus, workspace) => {
        const { createWechatChannel } = await import('./create-wechat-channel')
        return createWechatChannel({ scope: this, owner, ...binding, workspace, isCurrent, onStatus, journal: wechatInbox, media: wechatMedia,
          tasks: this.taskManager, runs: this.taskRunStore, queueStore: new ConversationQueueStore(userDataDir),
          execution: () => this.runtime.get(), isBusy: taskId => this.runtime.peek()?.hasConversationRun(taskId) ?? false,
          ...(binding.conversation ? { shared: { taskId: binding.conversation.taskId, revision: binding.conversation.workspace.revision, queue: this.conversationQueue } } : {}),
        })
      },
    })
    this.runtime = loadOnce(() => this.loadTaskRuntime())
    this.arrangementPlanner = loadOnce(() => this.loadArrangementPlanner())
    this.documentPreviewRuntime = loadOnce(async () => (await import('./create-document-preview-runtime')).createDocumentPreviewRuntime())
    this.attachmentExtractionRuntime = loadOnce(async () => (await import('./create-document-preview-runtime')).createAttachmentExtractionRuntime())
    this.xlsxAnalysisRuntime = loadOnce(async () => (await import('./create-document-preview-runtime')).createXlsxAnalysisRuntime())
    this.pdfPageRuntime = loadOnce(async () => (await import('./create-document-preview-runtime')).createPdfPageRuntime())
    this.speechRuntime = loadOnce(async () => (await import('./create-speech-runtime')).createSpeechRuntime())
    this.speech = new SpeechService({
      scope: this, settings: new SpeechSettingsStore(userDataDir),
      microphone: new SpeechSystemAccess({
        platform: process.platform,
        status: () => systemPreferences.getMediaAccessStatus('microphone'),
        request: () => systemPreferences.askForMediaAccess('microphone'),
        open: url => shell.openExternal(url),
      }),
      runtime: () => this.speechRuntime.get(), stopRuntime: () => this.speechRuntime.peek()?.stop(),
    })
    this.authSession = new AuthSessionManager()
    this.knowledge = new KnowledgeService({
      scope: this,
      api: new KnowledgeApi({ getAccessToken: force => this.authSession.getValidAccessToken(force) }),
      onAuthenticationRequired: () => this.invalidateAuthentication(),
    })
    this.authSession.subscribeAccessToken(token => { if (token === null) this.knowledge.clear() })
    const realMediaGateway = mediaGateway ?? new SepRealMediaGateway({
      baseUrl: config.SEP_BASE_URL,
      token: (subscriptionId, signal) => this.getEmploymentToken(subscriptionId, signal),
    })
    this.notifications = new NotificationService({
      scope: this,
      getAccessToken: forceRefresh => this.authSession.getValidAccessToken(forceRefresh),
      onAuthenticationRequired: () => this.invalidateAuthentication(),
      onUpdate: event => this.renderer.notificationUpdated?.(event),
      createSocket: onMessage => new NotificationSocket({
        baseUrl: config.SEP_BASE_URL,
        origin: config.SEP_WEB_ORIGIN,
        getAccessToken: forceRefresh => this.authSession.getValidAccessToken(forceRefresh),
        subscribeAccessToken: callback => this.authSession.subscribeAccessToken(callback),
        onAuthenticationRequired: () => this.invalidateAuthentication(),
        onMessage,
      }),
    })
    const archiveStore = new ResultArchiveStore(userDataDir)
    this.taskManager = new TaskManager(userDataDir, renderer, undefined, undefined, undefined, undefined, archiveStore)
    this.attachmentStore = new AttachmentStore(userDataDir, undefined, async (mediaType: string, bytes: Uint8Array) => (await this.attachmentExtractionRuntime.get()).extract(mediaType, bytes),
      async (scope, taskId, hash) => {
        const task = await this.taskManager.getTask(taskId)
        return !task || task.ownerId !== scope.memberId || task.ownerEnterpriseId !== scope.enterpriseId ||
          !!task.activeRunId || !isTaskTerminal(task.status) || this.resultFiles.isPreviewing(hash)
      })
    this.attachments = new AttachmentService(this.attachmentStore, () => this.currentScope(), async (bytes, query, signal, validate, format) => {
      const runtime = await this.xlsxAnalysisRuntime.get()
      validate()
      return runtime.run(bytes, query, signal, format)
    }, async (bytes, page, signal, validate) => {
      const runtime = await this.pdfPageRuntime.get()
      validate()
      return runtime.run(bytes, page, signal)
    })
    this.taskRunStore = new TaskRunStore(userDataDir)
    this.clientMonitor = new ClientMonitorService({
      store: new ClientMonitorStore(userDataDir),
      api: new ClientMonitorApi({
        getAccessToken: forceRefresh => this.authSession.getValidAccessToken(forceRefresh),
        baseUrl: config.SEP_BASE_URL,
        scopeProvider: () => this.currentScope(),
      }),
      history: new ClientMonitorHistoryService({
        scopeProvider: () => this.currentScope(),
        listTasks: () => this.taskManager.getAllTasks(),
        listRuns: (scope, taskId) => this.taskRunStore.list(scope, taskId),
        listMessages: (scope, taskId) => new ConversationContextStore(this.taskRunStore.getTaskDir(scope, taskId)).listMessages(),
        getTimeline: (scope, taskId, runId) => this.taskRunStore.events.getTimeline(scope, taskId, runId),
        taskType: async (scope, taskId) => {
          const diagnostic = await this.workPlans.diagnose(scope, taskId)
          if (diagnostic.state === 'unavailable') throw new Error('Monitoring work plan is unavailable for inspection.')
          const plan = diagnostic.state === 'found' ? diagnostic.value : null
          return plan && plan.mode !== 'conversation' ? 'arrangement' : 'conversation'
        },
      }),
      scopeProvider: () => this.currentScope(),
      clientVersion: config.CLIENT_VERSION,
    })
    this.taskMetadataStore = new TaskMetadataStore(userDataDir)
    const arrangementDrafts = new ArrangementDraftStore(userDataDir)
    const arrangementConfirmations = new ArrangementConfirmationStore(userDataDir)
    this.workPlans = new WorkPlanStore(userDataDir)
    this.arrangementCheckpoints = new ArrangementCheckpointStore(userDataDir)
    const skillVersions = new SkillVersionStore(join(userDataDir, 'skill-data', 'v1'))
    this.employees = new EmployeeAuthorizer(
      this.authSession,
      // 全后端唯一的平台目录读取点：TTL 缓存 + 单飞，
      // 避免一个 run 打多次 /client/subscriptions（C4）。
      new EmployeeDirectory(getSubscriptions),
      // 技能准备经端口注入——B2 不允许 service/ 直接依赖 pi/。
      new SkillStore(join(userDataDir, 'runtime'), skillVersions),
      config.SEP_GATEWAY_URL,
      { getRuntime: getEmployeeRuntime },
      { list: getEnabledModels },
    )

    const generatedMedia: GeneratedMediaOutput = {
      prepare: async (owner, file, name, when, startedAt, runId, subscriptionId) => {
        const assert = this.resultArchive.assertOwner(owner)
        const [task, run] = await Promise.all([this.tasks.get(file.taskId), runId ? this.taskRunStore.get(owner, file.taskId, runId) : null])
        assert()
        if (task.ownerId !== owner.memberId || task.ownerEnterpriseId !== owner.enterpriseId) throw new AppError('AUTH_REQUIRED')
        return archiveStore.prepareGeneratedMedia(owner, file, { title: task.title, name, when, startedAt: run?.startedAt ?? startedAt, subscriptionId }, assert)
      },
      path: (owner, file, subscriptionId) => archiveStore.generatedMediaPath(owner, file, subscriptionId, this.resultArchive.assertOwner(owner)),
    }
    const mediaStore = new MediaStore(userDataDir, undefined, generatedMedia)
    this.mediaQuoteApproval = new MediaQuoteApproval({ source: this, revision: () => this.authSession.getSessionRevision(),
      store: new MediaQuotePreferenceStore(new ScopePath(userDataDir)),
      request: async (input, signal) => (await this.getTaskRuntime()).requestMediaApprovalDecision(input, signal) })
    this.media = new MediaService({
      confirmQuote: this.mediaQuoteApproval.confirm,
      scope: this,
      store: mediaStore,
      onOutputSaved: (owner, taskId, assetId) => { void this.resultFiles.saveQueuedArchive(owner, { taskId, assetId }) },
      gateway: realMediaGateway,
      capabilities: mediaCapabilities,
      getTask: taskId => this.taskManager.getTask(taskId),
      authorize: subscriptionId => this.employees.authorizeRuntime(subscriptionId),
      requestApproval: async input => (await this.getTaskRuntime()).requestMediaApproval(input),
      policy: async taskId => {
        const scope = this.currentScope()
        if (!scope) return undefined
        const plan = await this.workPlans.get(scope, taskId)
        if (!plan) return undefined
        const task = await this.taskManager.getTask(taskId)
        return runtimeFileToolPolicy(plan.permissions, task?.workDir ?? join(userDataDir, 'task-workspaces'), { unattended: !!plan.scheduledOrigin })
      },
    })

    const videoStore = config.SEP_VIDEO_MOCK_ENABLED || config.SEP_VIDEO_REAL_ENABLED ? new VideoStore(userDataDir, undefined, generatedMedia) : undefined
    const videoReferenceStore = videoStore ? new VideoReferenceStore(userDataDir, this.attachmentStore.pool) : undefined
    this.arrangementDiagnostics = new ArrangementDiagnosticService({
      scope: this, clientVersion: app.getVersion(),
      authorizationRevision: () => this.authSession.getSessionRevision(),
      store: new ArrangementDiagnosticStore(userDataDir),
      listImageJobs: (owner, taskId) => mediaStore.listJobs(owner, taskId),
      listVideoJobs: videoStore ? (owner, taskId, subscriptionId) => videoStore.listJobs({ ...owner, subscriptionId }, taskId) : undefined,
    })
    if (videoStore) {
      const store = videoStore
      const videoOptions: MockVideoHostOptions = {
        mock: !config.SEP_VIDEO_REAL_ENABLED, scope: this, store,
        confirmQuote: this.mediaQuoteApproval.confirm,
        onOutputSaved: (owner, taskId, jobId, outputId) => { void this.resultFiles.saveQueuedArchive(owner, { taskId, jobId, outputId }) },
        arrangementMediaLinks: new ArrangementMediaLinkStore(userDataDir),
        getTask: taskId => this.taskManager.getTask(taskId),
        authorize: async (subscriptionId, signal) => {
          signal.throwIfAborted()
          const employee = await this.employees.authorizeRuntime(subscriptionId)
          signal.throwIfAborted()
          return employee?.video
        },
        authorizationRevision: () => this.employees.getAuthorizationRevision(),
        localAuthorizationRevision: () => this.employees.getLocalAuthorizationRevision(),
        recoveryAuthorizationRevision: () => this.employees.getRecoveryAuthorizationRevision(),
        localRuntime: subscriptionId => this.employees.resolveVideo(subscriptionId),
        authorizeRecovery: async (subscriptionId, signal) => {
          signal.throwIfAborted()
          if (!await this.employees.authorizeRecovery(subscriptionId)) throw new AppError('PERMISSION_DENIED')
          signal.throwIfAborted()
        },
        gateway: scope => {
          const transport = { baseUrl: config.SEP_BASE_URL, subscriptionId: scope.subscriptionId,
            token: (subscriptionId: string, signal: AbortSignal) => this.getEmploymentToken(subscriptionId, signal) }
          return config.SEP_VIDEO_REAL_ENABLED ? new SepRealVideoGateway({ ...transport, mock: false }) : new SepMockVideoGateway({ ...transport, mock: true })
        },
        videoReferences: videoReferenceStore,
        ...createVideoScopeAdapter(userDataDir, mediaStore, store, async path => {
          const error = await shell.openPath(path)
          if (error) throw new Error('Local video player unavailable.')
        }),
        policy: async taskId => {
          const scope = this.currentScope()
          if (!scope) return undefined
          const plan = await this.workPlans.get(scope, taskId)
          if (!plan) return undefined
          const task = await this.taskManager.getTask(taskId)
          return runtimeFileToolPolicy(plan.permissions, task?.workDir ?? join(userDataDir, 'task-workspaces'), { unattended: !!plan.scheduledOrigin })
        },
      }
      this.video = new MockVideoHostService(videoOptions)
      this.videoRuns = new VideoRunService(videoOptions, this.video)
      this.conversationVideo = new ConversationVideoRunService(this.videoRuns, videoOptions)
    }
    this.sessionRecovery = new SessionRecovery(this, [
      { name: 'history', run: () => this.clientMonitor.resumePending() },
      { name: 'images', run: () => this.media.resumePending() },
      { name: 'videos', run: async signal => {
        if (!this.video) return
        const tasks = await this.taskManager.getAllTasks()
        signal.throwIfAborted()
        await this.video.resumePending(tasks.map(task => task.id))
      } },
      { name: 'result-files', run: async signal => {
        const owner = this.currentScope()
        if (!owner) return
        const tasks = await this.taskManager.getAllTasks()
        signal.throwIfAborted()
        await this.resultFiles.resumeArchives(owner, tasks.map(task => task.id), signal)
        signal.throwIfAborted()
        await this.attachmentStore.pool.maintain(owner)
      } },
    ])
    const mediaAssets = new ArrangementMediaAssets(userDataDir, mediaStore, videoStore, this.attachments)
    this.conversationMedia = new ConversationMediaService({ scope: this, images: mediaStore, videos: videoStore, videoReferences: videoReferenceStore, assets: mediaAssets, media: this.media,
      getTask: taskId => this.taskManager.getTask(taskId) })
    this.arrangementMedia = new ArrangementMediaService({
      scope: this, plans: this.workPlans, checkpoints: this.arrangementCheckpoints, runs: this.taskRunStore,
      links: new ArrangementMediaLinkStore(userDataDir), images: mediaStore, videos: videoStore, videoReferences: videoReferenceStore,
      assets: mediaAssets, media: this.media,
      getTask: taskId => this.taskManager.getTask(taskId),
    })

    this.skills = new SkillLibraryService({
      scope: this, token: () => this.authSession.getValidAccessToken(),
      subscriptions: () => this.employees.list(), versions: skillVersions,
      submissions: new SkillSubmissionStore(userDataDir),
      attachments: this.attachments,
      platform: { skills: getEmployeeSkills, list: listSkillVersions, preview: previewSkill, create: createPersonalSkillVersion },
      authorizeRewriteModel: modelId => this.employees.authorizeModel(modelId),
      rewriter: { rewrite: async (input, signal) => {
        const scope = this.currentScope()
        if (!scope) throw new AppError('AUTH_REQUIRED')
        const { PiSkillRewriter } = await import('../runtime/pi-skill-rewriter')
        return new PiSkillRewriter({ gatewayUrl: config.SEP_GATEWAY_URL,
          workspaceRoot: join(new ScopePath(userDataDir).ownerRoot(scope), 'skill-rewrites'),
          getRefreshToken: () => this.authSession.getRefreshToken(),
          onAuthenticationRequired: () => this.invalidateAuthentication(),
        }).rewrite(input, signal)
      } },
    })

    // 服务只拿到作用域、数据存取和执行端口；运行时实现继续由组合根延迟加载。
    const creationGate = new TaskCreationGate()
    const shared = {
      scope: this,
      taskManager: this.taskManager,
      taskMetadataStore: this.taskMetadataStore,
      employees: this.employees,
      execution: () => this.getTaskRuntime(),
      attachments: this.attachments,
    }
    this.conversationQueue = new ConversationQueueService({ scope: this, store: new ConversationQueueStore(userDataDir),
      getTask: taskId => this.taskManager.getTask(taskId),
      hasInitialAttachments: async (scope, taskId) => {
        const plan = await this.workPlans.get(scope, taskId)
        return plan?.mode === 'conversation' && !!plan.inputSnapshot?.attachments.length
      },
      isBusy: taskId => this.runtime.peek()?.hasConversationRun(taskId) ?? false,
      interruptCurrent: async (taskId, runId) => {
        const runtime = await this.getTaskRuntime()
        await runtime.interruptConversation(taskId, runId)
      },
      startInitial: async (taskId, signal, fullFileAccess) => {
        const runtime = await this.getTaskRuntime()
        signal.throwIfAborted()
        await runtime.executeTask(taskId, { conversation: true, signal, fullFileAccess })
      },
      onInitialFailure: async (taskId, error, owner, signal) => {
        signal.throwIfAborted()
        const changed = await this.taskManager.recordStartFailure(taskId, describeError(error))
        if (signal.aborted || !changed) return
        const task = await this.taskManager.getTask(taskId)
        if (!signal.aborted && task) this.renderer.taskEvent(runtimeFailureEvent({ taskId, runId: taskId, subscriptionId: task.subscriptionId ?? taskId, owner }, error))
      },
      start: async (taskId, entry, signal) => {
        const runtime = await this.getTaskRuntime()
        signal.throwIfAborted()
        const wechatTurn = entry.wechat ? await this.wechat.conversationTurn(taskId, entry.runId, entry.id, entry.wechat, signal) : undefined
        const wecom = entry.wecom
        const owner = this.currentScope()
        const wecomGuard = wecom && owner ? () => {
          if (!this.wecomChannel) throw new Error('企业微信会话不可用')
          return this.wecomChannel.assertTurn(owner, wecom.revision, taskId)
        } : undefined
        if (wecom && !wecomGuard) throw new Error('企业微信会话授权已变化')
        const wecomSignal = wecomGuard?.()
        await runtime.continueConversation(taskId, entry.prompt, { runId: entry.runId, messageId: entry.id, messageReceivedAt: entry.createdAt,
          signal: wechatTurn ? AbortSignal.any([signal, wechatTurn.workspace.signal]) : wecomSignal ? AbortSignal.any([signal, wecomSignal]) : signal, mode: entry.mode, confirmed: entry.confirmed,
          knowledge: entry.knowledge, attachmentRefs: entry.attachmentRefs, scheduleDraftAction: entry.scheduleDraftAction, wechatTurn,
          wecomTurn: wecom && wecomGuard ? { group: wecom.group, assertCurrent: () => { wecomGuard().throwIfAborted() } } : undefined })
      },
      retry: async (taskId, signal) => {
        const runtime = await this.getTaskRuntime()
        signal.throwIfAborted()
        await runtime.retryTask(taskId, { conversation: true, signal })
      },
      assertReplayAllowed: async (owner, task, runId) => {
        const unconfirmed = await Promise.all([
          mediaStore.listJobs(owner, task.id).then(jobs => mediaReplayJobs(jobs, runId).some(job => isMediaSubmissionUnconfirmed(job.generationStatus))),
          videoStore && task.subscriptionId
            ? videoStore.listJobs({ ...owner, subscriptionId: task.subscriptionId }, task.id).then(jobs => mediaReplayJobs(jobs, runId).some(job =>
              isMediaSubmissionUnconfirmed(job.receipt ? mediaGenerationState(job.receipt.status, job.receipt) : undefined) || !job.receipt && job.submission !== 'NOT_SENT' && !videoSubmissionRejected(job)))
            : false,
        ]).catch(cause => { throw new AppError('MEDIA_REPLAY_BLOCKED', { feedback: { reason: 'media-retry-state-unavailable' }, cause }) })
        if (unconfirmed.some(Boolean)) throw new AppError('MEDIA_REPLAY_BLOCKED', { feedback: { reason: 'media-replay-blocked' } })
      },
      onFailure: (taskId, entry, error, scope, subscriptionId) => this.renderer.taskEvent(runtimeFailureEvent({ taskId, runId: entry.runId, subscriptionId, owner: scope }, error)),
    })
    this.tasks = new TaskService({ ...shared, taskRunStore: this.taskRunStore, workPlans: this.workPlans, creationGate,
      conversationDrafts: arrangementDrafts,
      rerunScheduledRun: (runId, requestId, inputStrategy) => this.scheduledTasks.rerunScheduledRun(runId, requestId, inputStrategy),
      arrangementDiscussion: {
        store: new ArrangementDiscussionStore(userDataDir),
        readExecution: (id, planHash) => this.arrangements.getDiscussionExecution(id, planHash),
        readScheduledRun: async id => (await this.scheduledTasks.list()).occurrences.find(run => run.id === id),
        authorization: () => ({ revision: this.authSession.getSessionRevision(), signal: this.arrangementDiscussionLifetime.signal }),
        interpret: async (input, signal, toolAccess, owner, assertCurrent, files) => {
          const { PiEmployeePlanner } = await import('../runtime/pi-employee-planner')
          signal.throwIfAborted()
          assertCurrent()
          return new PiEmployeePlanner({ gatewayUrl: config.SEP_GATEWAY_URL, workspaceRoot: join(userDataDir, 'arrangement-discussion'),
            getRefreshToken: () => { signal.throwIfAborted(); assertCurrent(); return this.authSession.getRefreshToken() },
            onAuthenticationRequired: () => {
              try { signal.throwIfAborted(); assertCurrent() } catch { return }
              this.invalidateAuthentication()
            },
            requestToolApproval: async (request, detection, approvalSignal) => {
              const runtime = await this.getTaskRuntime()
              approvalSignal.throwIfAborted()
              assertCurrent()
              return runtime.requestTaskToolApproval(request, detection, approvalSignal)
            },
            discussionTools: { assertCurrent, resolveConnectorBinding: () => this.connectors.binding(owner),
              applicationDataRoot: userDataDir,
              attachmentInputs: files ? { store: files, scope: owner } : undefined,
              knowledgeSearch: Object.assign(
                (request: import('../common/knowledge-context').KnowledgeSearchRequest, signal?: AbortSignal) => {
                  assertCurrent()
                  return this.knowledge.searchForRuntime(request, signal)
                },
                { describe: (ids: string[], signal?: AbortSignal) => {
                  assertCurrent()
                  return this.knowledge.describeForRuntime(ids, signal)
                } },
              ),
              wechatOutbound: turnSignal => this.wechat.outbound(owner, turnSignal) } })
            .interpretArrangementDiscussion(input, signal, toolAccess)
        },
      },
      releaseTaskResources: async (taskId, scope) => {
        this.browserWorkspace?.revokeTask(scope, taskId)
        this.browserWorkspaceHost?.close(scope, taskId)
        await this.runtime.peek()?.releaseTaskResources(taskId, scope)
        await this.attachmentStore.pool.release(scope, { task: taskId })
      },
      scriptJobs: async () => {
        const runtime = this.runtime.peek() ?? (this.scriptJobsEnabled() ? await this.getTaskRuntime() : undefined)
        return await runtime?.scriptJobView() ?? []
      },
      controlScriptJob: async (taskId, jobId, action) => await this.runtime.peek()?.controlScriptJob(taskId, jobId, action) ?? false,
      beforeDeleteScriptJobs: async (taskId, scope) => {
        const runtime = this.runtime.peek() ?? (this.scriptJobsEnabled() ? await this.getTaskRuntime() : undefined)
        await runtime?.stopScriptJobs(taskId, scope)
      },
      media: this.media, runSnapshots: mediaStore, conversationQueue: this.conversationQueue })
    if (browserWorkspace) this.browserWorkspace = new BrowserWorkspaceService(browserWorkspace, () => {
      const scope = this.currentScope()
      const auth = this.authSession.getMeta()
      return scope && auth?.memberId === scope.memberId && auth.enterpriseId === scope.enterpriseId ? scope : null
    }, this.tasks, () => this.authSession.getSessionRevision(),
    async id => (await this.scheduledTasks.list()).definitions.some(definition => definition.id === id && !definition.deleted))
    this.conversations = new ConversationService({ ...shared, tasks: this.tasks, workPlans: this.workPlans, queue: this.conversationQueue, wechat: this.wechat })
    const previewFiles = this.previewFiles = new DocumentPreviewStore(userDataDir, this.workPlans, this.arrangementCheckpoints)
    this.resultArchive = new ResultArchiveService(archiveStore, this, () => app.getPath('documents'), () => this.authSession.getSessionRevision())
    const layout = new StorageLayout(new ScopePath(userDataDir))
    this.localMediaSettings = new LocalMediaSettingsService(new LocalMediaSettingsStore(userDataDir), join(userDataDir, 'local-media', 'scratch'), undefined, async () => {
      const owner = this.currentScope()
      if (!owner) return
      const assert = this.resultArchive.assertOwner(owner)
      const setting = await archiveStore.settingAt(owner, Date.now())
      assert()
      return setting?.root
    }, async () => {
      const owner = this.currentScope()
      if (!owner) return
      const assert = this.resultArchive.assertOwner(owner)
      const current = await layout.read(owner)
      assert()
      if (current) return { path: current.paths.temp, custom: !!current.overrides.temp }
    })
    this.fileStorage = new FileStorageService(this, layout, this.attachmentStore.pool, this.resultArchive, this.localMediaSettings,
      () => this.taskManager.getDefaultWorkspaceDirectory(), () => this.taskManager.getAllTasks(), userDataDir)
    this.resultFiles = new ResultFileService({
      scope: this,
      attachmentPath: async (scope, file) => {
        const task = await this.tasks.get(file.taskId)
        if (task.ownerId !== scope.memberId || task.ownerEnterpriseId !== scope.enterpriseId) throw new AppError('AUTH_REQUIRED')
        return this.attachments.externalFile(scope, file)
      },
      archive: this.resultArchive,
      openCadApp: async (...args) => {
        const { findUvx } = await import('../runtime/cadgen-environment')
        return (await import('../runtime/cadgen-inline-preview')).openCadgenInlinePreview(...args, () => findUvx(userDataDir))
      },
      store: new ResultFileStore(userDataDir, previewFiles, taskId => this.tasks.get(taskId), mediaStore, videoStore,
        (...args) => this.attachments.resolveTaskFile(...args), (...args) => this.attachments.resolveMediaPreview(...args)),
      reveal: path => shell.showItemInFolder(path),
    })
    this.documentPreviews = new DocumentPreviewService({
      scope: this,
      getDelivery: (...args) => previewFiles.getDelivery(...args),
      getDeliveryPath: (...args) => previewFiles.getDeliveryPath(...args),
      getConversationPath: async (scope, taskId, fileId) => previewFiles.getConversationPath(scope, await this.tasks.get(taskId), fileId),
      openFileDirectory: async filePath => {
        const error = await shell.openPath(dirname(filePath))
        if (error) throw new Error('OPEN_DIRECTORY_FAILED')
      },
      read: (...args) => previewFiles.read(...args),
      readConversation: async (scope, taskId, fileId) => previewFiles.readConversation(scope, await this.tasks.get(taskId), fileId),
      readAttachment: async (taskId, attachmentId, sha256) => {
        await this.tasks.get(taskId)
        return this.attachments.readTaskDocument(taskId, attachmentId, sha256)
      },
      readAttachmentPreview: async input => {
        if ('taskId' in input) await this.tasks.get(input.taskId)
        return this.attachments.readDocumentPreview(input)
      },
      writeCopy: writeWordCopy,
      render: (format, bytes, validate) => this.documentPreviewRuntime.get().then(runtime => { validate(); return runtime.render(format, bytes) }),
      stop: () => this.documentPreviewRuntime.peek()?.stop(),
    })
    const platformSession = this.authSession
    this.arrangements = new ArrangementService({
      scope: this,
      userDataDir,
      mediaToolAvailability: async subscriptionId => {
        const runtime = await this.employees.authorizeRuntime(subscriptionId)
        let image: import('../../src/shared/media').MediaCapabilities | null = null
        if (runtime && realMediaGateway) {
          try { image = parseMediaCapabilities(mediaCapabilities?.(runtime) ?? runtime.media) } catch { /* Invalid manifest is unavailable, never a grant. */ }
        }
        return summarizeArrangementMediaTools({ authorized: runtime !== null, image, imageHost: !!realMediaGateway,
          video: runtime?.video, videoHostMode: this.videoRuns ? config.SEP_VIDEO_REAL_ENABLED ? 'real' : 'mock' : undefined })
      },
      knowledgeCatalog: ids => this.knowledge.describeForRuntime([...ids]),
      drafts: arrangementDrafts,
      planningProgress: new ArrangementProgressStore(userDataDir),
      attachments: this.attachments,
      employees: this.employees,
      workPlans: this.workPlans,
      taskMetadata: this.taskMetadataStore,
      taskManager: this.taskManager,
      arrangementCheckpoints: this.arrangementCheckpoints,
      scheduledFollowupSource: taskId => this.scheduledTasks.followupSource(taskId),
      arrangementMediaLinks: new ArrangementMediaLinkStore(userDataDir),
      arrangementMediaAssets: new ArrangementMediaAssets(userDataDir, mediaStore, videoStore, this.attachments),
      mediaStore,
      videoStore,
      creationGate,
      confirmations: arrangementConfirmations,
      conversationQueue: this.conversationQueue,
      execution: () => this.getTaskRuntime(),
      planner: {
        plan: input => this.arrangementPlanner.get().then(planner => planner.plan(input)),
        findReplacement: input => this.arrangementPlanner.get().then(planner => planner.findReplacement?.(input) ?? null),
        cancel: planningId => { this.arrangementPlanner.peek()?.cancel?.(planningId) },
      },
      onPlanningEvent: event => this.renderer.arrangementPlanningEvent(event),
      onPlanningRecordChanged: change => this.renderer.planningRecordChanged?.(change),
      employeeAccessRequests: {
        async create(input, idempotencyKey) {
          const accessToken = await platformSession.getValidAccessToken()
          return createEmployeeAccessRequest(input, idempotencyKey, accessToken)
        },
        async get(requestId) {
          const accessToken = await platformSession.getValidAccessToken()
          return getEmployeeAccessRequest(requestId, accessToken)
        },
      },
      employeeCapabilities: {
        async list(employeeId) {
          const accessToken = await platformSession.getValidAccessToken()
          const response = await getEmployeeSkills(employeeId, accessToken)
          return response.skills.map(skill => ({
            id: skill.capability.id,
            name: skill.capability.name,
            description: skill.capability.description,
            type: skill.capability.type,
          }))
        },
      },
      candidateEmployees: {
        async listEnterprise() {
          const accessToken = await platformSession.getValidAccessToken()
          const overview = await getEnterpriseOverview(accessToken)
          const candidates = overview.employees
            .filter(employee => employee.status === 'ACTIVE' && employee.active && !employee.currentUserCanUse)
          return Promise.all(candidates.map(async employee => {
            let capabilities = employee.capabilities?.map(capability => ({ ...capability })) ?? []
            if (!employee.capabilities) {
              try {
                const response = await getEmployeeSkills(employee.employeeId, accessToken)
                capabilities = response.skills.map(skill => ({
                  id: skill.capability.id,
                  name: skill.capability.name,
                  description: skill.capability.description,
                  type: skill.capability.type,
                }))
              } catch (error) {
                log.warn('enterprise candidate capability summary unavailable', {
                  employeeId: employee.employeeId,
                  errorType: describeError(error).slice(0, 120),
                })
              }
            }
            return {
              subscriptionId: employee.subscriptionId,
              employeeId: employee.employeeId,
              name: employee.name,
              description: employee.description,
              position: employee.position,
              capabilities,
              allowedModels: [],
              status: employee.status,
              source: 'enterprise' as const,
              canExecute: false,
              canApply: true,
            }
          }))
        },
        async listPlatform() {
          const accessToken = await platformSession.getValidAccessToken()
          const employees = await getAllPlatformEmployees(accessToken)
          return employees
            .filter(employee => employee.employeeStatus === 'APPROVED' && employee.canApply && employee.availability === 'AVAILABLE')
            .map(employee => ({
              subscriptionId: `platform:${employee.employeeId}`,
              employeeId: employee.employeeId,
              name: employee.name,
              description: employee.description,
              position: employee.position,
              functionalCategory: employee.functionalCategory ?? undefined,
              capabilities: employee.capabilities,
              allowedModels: [],
              status: employee.employeeStatus,
              source: 'platform' as const,
              canExecute: false,
              canApply: employee.canApply,
            }))
        },
      },
    })

    const scheduledStorage = new ScheduledTaskStore(userDataDir, scope => {
      const current = this.currentScope()
      if (current?.memberId !== scope.memberId || current.enterpriseId !== scope.enterpriseId) return
      try { this.renderer.scheduledCreationsChanged?.() }
      catch { log.warn('scheduled creation notification could not be delivered') }
    })
    const scheduledWorkSource = new ScheduledWorkSource({ workPlans: this.workPlans, storage: scheduledStorage,
      tasks: this.taskManager, metadata: this.taskMetadataStore, attachments: this.attachments })
    const validateScheduledEmployee = (subscriptionId: string, modelId: string) => this.employees.validateScheduled(subscriptionId, modelId)
    const authorizeScheduledModel = (modelId: string) => this.employees.authorizeScheduledModel(modelId)
    const employeePlanner = async (input: import('../../src/shared/scheduled-tasks').ModelScheduledInput, employee: unknown, signal: AbortSignal, modelGrantId?: string, report?: import('../../src/shared/scheduled-creation').ReportCorrection) => {
      const { PiEmployeePlanner } = await import('../runtime/pi-employee-planner')
      return new PiEmployeePlanner({ gatewayUrl: config.SEP_GATEWAY_URL, workspaceRoot: join(userDataDir, 'scheduled-planning'),
        getRefreshToken: () => this.authSession.getRefreshToken(), onAuthenticationRequired: () => this.invalidateAuthentication() }).plan(input, employee, signal, modelGrantId, report)
    }
    const arrangeScheduledWork = async (input: import('../../src/shared/scheduled-tasks').ScheduleInput, signal: AbortSignal, report?: import('../../src/shared/scheduled-creation').ReportCorrection): Promise<ArrangementWorkPlan | { status: 'blocked'; reasons: string[] }> => {
      const scope = this.currentScope()
      if (!scope) throw new AppError('AUTH_REQUIRED')
      const authorized = (await this.employees.refresh()).filter(employee => employee.allowedModels.length > 0)
      if (!authorized.length) return { status: 'blocked', reasons: ['当前没有已授权的员工可用于自动编排。'] }
      const accessToken = await this.authSession.getValidAccessToken()
      const catalog = await Promise.all(authorized.map(async employee => {
        const response = await getEmployeeSkills(employee.employeeId, accessToken)
        return {
          subscriptionId: employee.subscriptionId, employeeId: employee.employeeId, name: employee.name,
          description: employee.description ?? '', position: employee.position ?? '', functionalCategory: employee.functionalCategory ?? '',
          capabilities: response.skills.map(skill => ({ id: skill.capability.id, name: skill.capability.name, description: skill.capability.description, type: skill.capability.type })),
          allowedModels: [...employee.allowedModels], status: employee.status, source: 'authorized' as const, canExecute: true, canApply: false,
        }
      }))
      const now = Date.now()
      const draft: ArrangementDraft = {
        id: randomUUID(), schemaVersion: 2, revision: 1, owner: scope, mode: 'auto', status: 'editing',
        title: input.name, goal: input.goal, confirmedInputs: [], sharedSkillIds: [], conversation: null, nodes: [],
        workspace: { mode: 'shared', path: input.workDir },
        permissions: { preset: input.permissions.preset, approvalMode: input.permissions.approvalMode } satisfies RequestedTaskPermissionPolicy,
        createdAt: now, updatedAt: now, lastPlanning: null, confirmedWorkPlanId: null,
      }
      const planner = await this.arrangementPlanner.get()
      const generated = await planner.plan({ planningId: randomUUID(), modelId: input.modelId, plannerModelId: input.modelId,
        draft, employees: catalog, plannerEmployees: catalog, signal, scheduledContext: scheduledPlanningContext(input), onProgress: () => undefined, onCorrection: report })
      if (generated.unresolvedSteps?.length || !generated.nodes.length) return {
        status: 'blocked', reasons: generated.unresolvedSteps?.map(step => step.reason) ?? ['规划没有生成可执行工作步骤。'],
      }
      validateArrangementNodes(generated.nodes, true)
      const bySubscription = new Map(catalog.map(employee => [employee.subscriptionId, employee]))
      for (const node of generated.nodes) {
        const employee = bySubscription.get(node.subscriptionId)
        if (!employee?.canExecute || !employee.allowedModels.includes(node.modelId)) throw new AppError('PERMISSION_DENIED')
      }
      return { status: 'ready', kind: 'arrangement', title: generated.title,
        nodes: generated.nodes.map(node => ({ ...node, deliverables: node.deliverables ?? [], requiresUserConfirmation: node.requiresUserConfirmation ?? false })),
        ...(generated.assessmentItems ? { assessmentItems: generated.assessmentItems } : {}),
        ...(generated.completionRequirements ? { completionRequirements: generated.completionRequirements } : {}),
        ...(generated.requiredConnectors ? { requiredConnectors: generated.requiredConnectors } : {}),
        intentAnalysis: generated.intentAnalysis ?? null }
    }
    this.scheduledOperations = new ScheduledOperations(scheduledStorage, () => this.currentScope())
    const nativeScriptPolicy = async (): Promise<ScheduledNativeScriptPolicy | undefined> => (await this.scriptBackends.get()).scheduledPolicy
    this.scheduledTasks = new ScheduledTaskService({
      closeWebsiteLogin: (scope, id) => {
        this.browserWorkspace?.revokeTask(scope, scheduleLoginPrefix + id)
        this.browserWorkspaceHost?.close(scope, scheduleLoginPrefix + id)
      },
      conversationFollowup: async taskId => (await this.taskManager.getTask(taskId))?.scheduledFollowup,
      nativeScriptsForNewDefinitions: async () => newScheduleScriptPolicy(await nativeScriptPolicy()),
      connectorSnapshot: (scope, workspaceDir) => this.connectors.scheduledCatalog(scope, workspaceDir),
      isolatedDevelopmentProfile: !app.isPackaged && basename(userDataDir) === 'CSEP-Native-Development',
      repository: scheduledStorage, scope: this, employee: validateScheduledEmployee, planner: employeePlanner, source: scheduledWorkSource,
      arrangementPlanner: arrangeScheduledWork, authorizeModel: authorizeScheduledModel,
      timeInterpreter: async (input, signal) => {
        const { PiEmployeePlanner } = await import('../runtime/pi-employee-planner')
        return new PiEmployeePlanner({ gatewayUrl: config.SEP_GATEWAY_URL, workspaceRoot: join(userDataDir, 'scheduled-planning'),
          getRefreshToken: () => this.authSession.getRefreshToken(), onAuthenticationRequired: () => this.invalidateAuthentication() }).interpretTime(input, signal)
      },
      runner: new ScheduledTaskRunner({ scope: this, tasks: this.taskManager, workPlans: this.workPlans, metadata: this.taskMetadataStore, source: scheduledWorkSource,
        desktopDirectory: () => app.getPath('desktop'),
        nativeScriptPolicy,
        checkpoints: this.arrangementCheckpoints, runs: this.taskRunStore, storage: scheduledStorage, authorize: validateScheduledEmployee, authorizeModel: authorizeScheduledModel,
        execution: () => this.getTaskRuntime(),
        resourcesConflict: async (left, right) => left.toLowerCase() === right.toLowerCase() }),
    })
    this.scheduledCreations = new ScheduledCreationService({
      repository: scheduledStorage, scope: this, schedules: this.scheduledTasks,
      attachments: this.attachments,
      catalog: async () => (await this.employees.refresh()).filter(employee => employee.status === 'ACTIVE').map(employee => ({
        subscriptionId: employee.subscriptionId, name: employee.name, position: employee.position ?? '',
        functionalCategory: employee.functionalCategory ?? '', description: employee.description ?? '', allowedModels: [...employee.allowedModels],
      })),
      authorize: validateScheduledEmployee,
      validateWorkspace: async workDir => { await scheduledStorage.validateWorkspace(workDir) },
      interpret: async (input, signal, report) => {
        const { PiEmployeePlanner } = await import('../runtime/pi-employee-planner')
        return new PiEmployeePlanner({ gatewayUrl: config.SEP_GATEWAY_URL, workspaceRoot: join(userDataDir, 'scheduled-planning'),
          getRefreshToken: () => this.authSession.getRefreshToken(), onAuthenticationRequired: () => this.invalidateAuthentication() }).interpretCreation(input, signal, report)
      },
    })
  }

  /**
   * 获取任务运行时。它必须保持异步：
   * pi SDK 自带的 undici 依赖 Electron 33 默认没有的 Node API，
   * 只有先跑完 `common/undici-polyfill` 才能加载 Pi 依赖。所以运行时只能在这里、
   * 在一个异步边界之后用动态 `import` 取，静态 import 会崩在启动路径上
   * （`markAsUncloneable is not a function`）。见 CLAUDE.md 的加载边界一节。
   *
   * 并发等待与失败重试的语义由 `common/load-once.ts` 唯一实现并单测覆盖——
   * 原来手写的两字段惰性单例在失败路径上会交给等待者一个 undefined。
   */
  getTaskRuntime(): Promise<TaskRuntime> {
    return this.runtime.get()
  }

  /**
   * 已加载的运行时，没加载过就是 null。
   * 停机、登出、认证失效都只关心"有没有 run 要收"，不能因为一次查询而触发加载。
   */
  peekTaskRuntime(): TaskRuntime | null {
    return this.runtime.peek()
  }

  /** 收干净所有在跑的 run。运行时没加载过就没有 run。 */
  async stopAll(options?: { forLogin: boolean }): Promise<void> {
    this.browserWorkspace?.suspend()
    this.browserWorkspaceHost?.clear()
    const discussionLifetime = this.arrangementDiscussionLifetime
    discussionLifetime.abort()
    this.attachments.wechatShares.changingWorkspace(options?.forLogin === true)
    this.connectorRuntime.peek()?.cancel()
    this.skills.cancelAllRewrites()
    this.conversationQueue.stop()
    this.scheduledCreations.stop()
    this.scheduledTasks.stop()
    this.arrangements.cancelAllPlanning()
    this.sessionRecovery.stop()
    await Promise.all([this.wechat.stop(), this.clientMonitor.stop()])
    this.attachmentExtractionRuntime.peek()?.stop()
    this.xlsxAnalysisRuntime.peek()?.stop()
    this.pdfPageRuntime.peek()?.stop()
    await this.attachments.stop()
    this.knowledge.clear()
    this.documentPreviews.clear()
    this.resultFiles.clear()
    this.speech.stop()
    this.notifications.stop()
    for (const entry of this.employmentTokens.values()) entry.manager.stop()
    this.employmentTokens.clear()
    await this.media.stopAll()
    await this.videoRuns?.stopAll()
    await this.runtime.peek()?.stopAll()
    if (this.arrangementDiscussionLifetime === discussionLifetime) this.arrangementDiscussionLifetime = new AbortController()
  }

  /** Application shutdown/update includes import cleanup; consumer logout remains independent. */
  async stopForApp(): Promise<void> {
    await Promise.all([this.stopAll(), this.skillImport?.cancelActive()])
  }

  resumeClientMonitor(): Promise<void> {
    this.runtime.peek()?.resumeScriptJobs()
    this.conversationQueue.start()
    return Promise.all([this.sessionRecovery.resume(), this.wechat.resume(), this.connectors.resumeWecom().catch(() => undefined)]).then(() => undefined)
  }

  async resumeScheduledTasks(): Promise<void> {
    await this.scheduledCreations.recover()
    await this.scheduledTasks.resume()
  }

  wakeScheduledTasks(): void {
    this.scheduledTasks.wake()
  }

  /**
   * 认证失效清理进行中。此时 token 已经作废、scope 还没清掉，是个半清理状态；
   * 任何任务操作都必须直接拒掉，不能在这个状态上继续写数据（C7）。
   *
   * 私有：外部只该问 `currentScope()`，这个判断是它的一部分——留成公开方法就等于
   * 邀请调用方自己拼"先判失效中、再取 scope"，那正是 12 处重复守卫的来路。
   */
  private authenticationInvalidating(): boolean {
    return this.authenticationCleanup !== null
  }

  /** 当前 scope；没有登录（或正在清理）时为 null。 */
  currentScope(): TaskOwnerScope | null {
    return this.authenticationInvalidating() ? null : this.taskManager.getCurrentUserScope()
  }

  /** 登出：停 run、清 scope、丢目录快照与令牌。 */
  async signOut(): Promise<void> {
    await this.stopAll()
    this.taskManager.clearCurrentUser()
    this.employees.clear()
    this.authSession.clear()
  }

  /**
   * 令牌失效（401）：中止在跑的 run、清空 scope 与目录，再让渲染进程回到登录页。
   * 幂等——清理进行中重复触发直接返回。
   */
  invalidateAuthentication(): void {
    if (this.authenticationCleanup) return
    this.knowledge.clear()
    this.authenticationCleanup = (async () => {
      // C7：必须有界。stopAll 会等每个 active run 的 abort 与 completion，
      // 无界等待会让"重新登录"这件事永远卡住，且清理只做了一半（scope 还在，token 已废）。
      const stopped = await settleWithTimeout(
        this.stopAll(),
        AUTH_CLEANUP_BUDGET_MS,
        'authentication-cleanup-stop-all',
      )
      if (!stopped.ok) {
        log.error('failed to stop Pi during authentication cleanup', {
          timedOut: stopped.timedOut,
          budgetMs: AUTH_CLEANUP_BUDGET_MS,
          cause: stopped.timedOut ? undefined : describeError(stopped.error),
        })
      }
      try {
        this.taskManager.clearCurrentUser()
      } catch (error) {
        log.error('failed to clear task scope during authentication cleanup', {
          cause: describeError(error),
        })
      } finally {
        this.employees.clear()
        this.authSession.clear()
        this.renderer.authenticationRequired()
        this.authenticationCleanup = null
      }
    })()
  }

  private async loadArrangementPlanner(): Promise<ArrangementPlannerPort> {
    const { PiArrangementPlanner } = await import('../runtime/pi-arrangement-planner')
    return new PiArrangementPlanner({
      createModelTrace: this.createModelTrace,
      development: !app.isPackaged,
      gatewayUrl: config.SEP_GATEWAY_URL,
      workspaceRoot: join(this.userDataDir, 'arrangement-planning'),
      getRefreshToken: () => this.authSession.getRefreshToken(),
      onAuthenticationRequired: () => this.invalidateAuthentication(),
    })
  }

  private async getEmploymentToken(subscriptionId: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    let entry = this.employmentTokens.get(subscriptionId)
    if (!entry) {
      const manager = new EmploymentTokenManager({ getRefreshToken: () => this.authSession.getRefreshToken() })
      entry = { manager, initialized: manager.initialize(subscriptionId) }
      this.employmentTokens.set(subscriptionId, entry)
    }
    try { await entry.initialized } catch (error) {
      if (this.employmentTokens.get(subscriptionId) === entry) this.employmentTokens.delete(subscriptionId)
      entry.manager.stop()
      throw error
    }
    signal.throwIfAborted()
    return entry.manager.getValidToken()
  }

  private scriptJobsEnabled(): boolean {
    return nativeScriptJobsAdmitted({ packaged: app.isPackaged, platform: process.platform, arch: process.arch,
      resourcesPath: process.env.SEP_NATIVE_SCRIPT_DEV_RESOURCES,
      jobsOptIn: process.env.SEP_INTERNAL_SCRIPT_JOBS })
  }

  private async loadScriptBackends() {
    const nativeScripts = packagedNativeScripts()
    const macPython = macNativePythonAdmitted({ packaged: app.isPackaged, platform: process.platform, arch: process.arch })
    const scriptRuntime = nativeScripts || macPython ? await import('../runtime/conversation-script-runtime') : undefined
    const brokerOptions = { imagePins: nativeScripts?.imagePins, systemRoot: process.env.SystemRoot,
      resourcesPath: process.resourcesPath, userDataDir: this.userDataDir }
    const scriptBackends = nativeScripts && scriptRuntime?.windowsScriptBackends(brokerOptions, this.taskManager, nativeScripts.scheduled)
    const macBackends = macPython ? await scriptRuntime?.verifiedMacScriptBackends(this.taskManager, process.resourcesPath).catch(() => {
      log.warn('no verified macOS native script resources; only eligible WASI calls remain available')
      return undefined
    }) : undefined
    const devBackends = await (async () => {
      const resourcesPath = process.env.SEP_NATIVE_SCRIPT_DEV_RESOURCES
      if (app.isPackaged || resourcesPath === undefined) return
      try {
        const target = developmentNativeScriptTarget({ packaged: app.isPackaged, platform: process.platform, arch: process.arch, resourcesPath })
        if (!target) return
        const { developmentScriptBackends } = await import('../runtime/conversation-script-runtime')
        const backends = await developmentScriptBackends(target, { ...brokerOptions, resourcesPath }, this.taskManager)
        log.info('development native script resources verified', { target })
        return backends
      } catch (error) {
        log.warn('development native script resources unavailable; using WASI for eligible Python calls', { cause: describeError(error) })
      }
    })()
    const scheduledScriptBackends = devBackends?.scheduled ?? scriptBackends?.scheduled ?? macBackends?.scheduled
    const scheduledPolicy: ScheduledNativeScriptPolicy | undefined = !scheduledScriptBackends ? undefined
      : process.platform === 'darwin' ? 'mac-staged-v1' : process.platform === 'win32' ? 'windows-v1' : undefined
    return {
      conversationPythonBackend: devBackends?.conversation.python ?? scriptBackends?.conversation.python ?? macBackends?.conversation.python,
      conversationPowerShellBackend: devBackends?.conversation.powershell ?? scriptBackends?.conversation.powershell ?? macBackends?.conversation.powershell,
      scheduledScriptBackends,
      scheduledPolicy,
    }
  }

  private async loadTaskRuntime(): Promise<TaskRuntime> {
    if (!this.isEncryptionAvailable()) {
      log.warn('safeStorage encryption is not available on this platform')
    }
    const { TaskRuntime } = await import('../runtime/task-runtime')
    const { conversationPythonBackend, conversationPowerShellBackend, scheduledScriptBackends } = await this.scriptBackends.get()
    const mediaTarget = localMediaTarget(process.platform, process.arch)
    const localMedia = mediaTarget ? await import('../runtime/local-media-runtime').then(({ LocalMediaRuntime }) => {
      const binDir = app.isPackaged ? join(process.resourcesPath, 'local-media') : process.env.SEP_LOCAL_MEDIA_DEV_DIR ?? join(app.getAppPath(), 'resources', 'local-media', mediaTarget)
      return new LocalMediaRuntime(binDir, () => this.localMediaSettings.prepare(),
        async () => (await import('./create-speech-runtime')).createSpeechRuntime(), () => this.currentScope())
    }) : undefined
    const runtime = new TaskRuntime({
      enableScriptJobs: this.scriptJobsEnabled(),
      onScriptJobsChanged: () => this.renderer.scriptJobsChanged?.(),
      admitScriptSummary: (taskId, start) => this.conversationQueue.admitScriptSummary(taskId, start),
      browserWorkspace: this.browserWorkspaceHost,
      conversationPythonBackend, conversationPowerShellBackend, scheduledScriptBackends,
      wechatFiles: (taskId, workspace, signal, wechatRunId) => this.wechat.conversationFiles(taskId, workspace, signal, wechatRunId),
      wechatFullFileAccess: (owner, taskId, workspace) => this.wechat.hasConversationFullFileAccess(owner, taskId, workspace),
      wechatOutbound: (scope, signal) => this.wechat.outbound(scope, signal),
      wechatScheduledResults: this.previewFiles,
      scheduledFollowupPaths: this.previewFiles.scheduledFollowupPaths.bind(this.previewFiles),
      localMedia,
      connectorBinding: owner => this.connectors.binding(owner),
      connectorBindingFor: (id, owner) => this.connectors.bindingFor(id, owner),
      scheduledConnectorBinding: (owner, entry, signal) => this.connectors.scheduledBinding(owner, entry, signal),
      scheduledConnectorTools: (owner, catalog) => this.connectors.withCachedTools(owner, catalog),
      scheduledOperations: this.scheduledOperations,
      onConversationSettled: async (taskId, runId, owner, wechat) => {
        if (wechat) await this.wechat.settled(taskId, runId, owner)
        else await this.conversationQueue.settled(taskId, runId, owner)
      },
      createModelTrace: this.createModelTrace,
      taskManager: this.taskManager,
      getRefreshToken: () => this.authSession.getRefreshToken(),
      onAuthenticationRequired: () => this.invalidateAuthentication(),
      onEvent: event => {
        this.renderer.taskEvent(event)
        if (event.type !== 'arrangement_node_completed') return
        const owner = this.currentScope()
        const data = event.data as { nodeId?: unknown; finalDeliverables?: unknown } | null
        if (!owner || typeof data?.nodeId !== 'string' || !Array.isArray(data.finalDeliverables)) return
        for (const candidate of data.finalDeliverables as unknown[]) {
          const result = finalDeliveryFileSchema.safeParse(candidate)
          if (result.success) void this.resultFiles.saveQueuedArchive(owner, { taskId: event.taskId, nodeId: data.nodeId, deliverableId: result.data.id })
        }
      },
      beforeNodeCompletion: async (owner, taskId, runId, completion) => {
        const data = completion.data as { completedAt?: unknown; finalDeliverables?: unknown } | null
        const nodeId = completion.nodeId
        if (!nodeId || !Array.isArray(data?.finalDeliverables)) return
        try {
          const assert = this.resultArchive.assertOwner(owner)
          const [task, run] = await Promise.all([this.taskManager.getTask(taskId), this.taskRunStore.get(owner, taskId, runId)])
          assert()
          if (!task || !run || task.ownerId !== owner.memberId || task.ownerEnterpriseId !== owner.enterpriseId) return
          const completedAt = typeof data.completedAt === 'string' ? Date.parse(data.completedAt) : NaN
          const intents = new Map<string, import('../../src/shared/result-files').ResultSaveIntent>()
          for (const candidate of data.finalDeliverables as unknown[]) {
            const result = finalDeliveryFileSchema.safeParse(candidate)
            if (!result.success) continue
            const file = result.data
            const intent = await this.resultFiles.queueArchive(owner, { taskId, nodeId, deliverableId: file.id }, task.title,
              Number.isFinite(completedAt) ? completedAt : Date.now(), run.startedAt, async () => ({
                name: basename(file.path.replaceAll('\\', '/')), version: `${file.nodeRunId}:${file.sha256}:${file.path}`,
              }))
            if (intent) intents.set(file.id, intent)
          }
          return intents
        } catch { log.warn('could not register result save', { taskId }) }
      },
      beforeArtifact: (owner, taskId, title, workspace, file, index, startedAt, finishedAt) => this.resultFiles.queueArchive(owner,
        { taskId, fileId: `${taskId}-file-${index}` }, title, finishedAt, startedAt, () => describeConversationResult(workspace, file, startedAt)),
      onArtifact: (owner, taskId, index) => { void this.resultFiles.saveQueuedArchive(owner, { taskId, fileId: `${taskId}-file-${index}` }) },
      onApprovalRequest: request => this.renderer.approvalRequest(request),
      resolveEmployee: subscriptionId => this.employees.resolve(subscriptionId),
      authorizeEmployee: (subscriptionId, modelId) => this.employees.authorize(subscriptionId, modelId),
      authorizeScheduledEmployee: (subscriptionId, modelId) => this.employees.authorizeScheduled(subscriptionId, modelId),
      authorizeScheduledModel: (modelId, subscriptionId) => this.employees.authorizeScheduledModel(modelId, subscriptionId),
      authorizeModel: (modelId, preferredSubscriptionId) => this.employees.authorizeModel(modelId, preferredSubscriptionId),
      findEmployeeReplacement: input => this.arrangements.findEmployeeReplacement(input),
      userDataDir: this.userDataDir,
      // 必须显式注入：运行时的默认值是 `process.cwd()`，打包后那是安装目录，
      // 而这个根被用作 workDir 为空时的兜底（workspaceDir 与 .pi-runs/.pi-sessions），
      // 也就是 pi 真正落文件的位置。指向 TaskManager 放默认工作区的同一棵树。
      getTaskWorkspaceRoot: () => join(this.userDataDir, 'task-workspaces'),
      workPlanStore: this.workPlans,
      arrangementCheckpointStore: this.arrangementCheckpoints,
      monitor: this.clientMonitor,
      knowledgeSearch: Object.assign(
        (request: import('../common/knowledge-context').KnowledgeSearchRequest, signal?: AbortSignal) => this.knowledge.searchForRuntime(request, signal),
        { describe: (ids: string[], signal?: AbortSignal) => this.knowledge.describeForRuntime(ids, signal) },
      ),
      media: this.media,
      video: this.videoRuns,
      conversationVideo: this.conversationVideo,
      arrangementMedia: this.arrangementMedia,
      arrangementDiagnostics: this.arrangementDiagnostics,
      conversationMedia: this.conversationMedia,
      submitConversationSchedule: (request, review) => this.scheduledCreations.submitConversation(request, review),
      hasConversationScheduleDrafts: (taskId, legacySources) => this.scheduledCreations.hasConversationDrafts(taskId, legacySources),
      scheduledTaskManagement: this.scheduledTasks,
      scheduledCreationManagement: this.scheduledCreations,
      attachmentInputs: this.attachments,
      workspaceXlsx: async (bytes, query, signal, format) => (await this.xlsxAnalysisRuntime.get()).run(bytes, query, signal, format),
      convertSpreadsheet: async (bytes, format, signal) => (await this.xlsxAnalysisRuntime.get()).convert(bytes, format, signal),
    })
    log.info('task runtime loaded')
    return runtime
  }

}

export type Backend = BackendRuntime

/**
 * 装配后端并完成需要 await 的初始化。窗口必须在它成功之后才创建——
 * 否则用户拿到的是一个"能打开但坏掉"的应用（C3）。
 */
export async function createBackend(options: BackendOptions): Promise<Backend> {
  const userDataDir = await prepareUserDataDirectory(options.userDataDir)
  if (process.platform === 'darwin') {
    await registerMacProfile(userDataDir).catch(() => log.warn('macOS direct script profile registration unavailable'))
  }
  const backend = new BackendRuntime({ ...options, userDataDir })
  await backend.taskManager.initialize()
  // 不记 userData 路径：里面有用户目录名（第 5.3 节）。
  log.info('backend assembled')
  return backend
}
