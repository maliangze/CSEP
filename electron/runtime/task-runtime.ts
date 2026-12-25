/**
 * 任务运行时的统一入口。
 *
 * 本类只负责入队、工作目录锁、运行状态和事件路由；对话上下文由
 * ConversationExecutor 维护，编排节点由 ArrangementExecutor 执行。
 * 这样任务生命周期的公共约束集中在这里，具体执行方式不会反向污染调度逻辑。
 */
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { SCHEDULED_CONNECTOR_PREPARE_MS, ScheduledConnectorError, type ConnectorBinding } from '../domain/connectors'
import type { ScheduledConnectorCatalog, ScheduledConnectorEntry } from '../../src/shared/scheduled-tasks'
import { TaskStatus, type TaskExecutionEvent, type ToolAuthorizationRequest } from '../../src/shared/types'
import type { InputSnapshotRef } from '../../src/shared/attachment-contracts'
import type { BrowserHandoffDetection } from '../domain/browser-handoff'
import { ToolApprovals } from './run-approvals'
import { NATIVE_FIXTURE_EXTERNAL_WRITE } from '../../src/shared/tool-approval'
import { PiTaskWorker, type PiTaskWorkerOptions } from '../pi/sdk/pi-task-worker'
import { TaskRunStore, type TaskRunStorePort } from '../data/task-run-store'
import { ConversationArtifactStore } from '../data/conversation-artifact-store'
import type { ConversationArtifactStorePort } from '../domain/conversation-artifacts'
import type { TaskManager } from './task-manager'
import { WorkspaceLockManager } from './workspace-lock-manager'
import { ScopedScriptJobs } from './scoped-script-jobs'
import { ConversationExecutor, type ConversationExecutorOptions } from './conversation-executor'
import { RunQueue } from './run-queue'
import { EventPipeline } from './run-events'
import { createRunCompletion, WorkerRegistry } from './run-workers'
import { cleanupRun } from './run-cleanup'
import type {
  EmployeeRuntimeConfig,
  QueuedTaskRun,
  QueuedRun,
  ScheduledNativeAdmission,
  SessionRecoveryMode,
  TaskWorkerPort,
  ControlIntent,
} from './run-types'
import { redactText } from '../common/redact'
import { logger } from '../common/logger'
import { AppError } from '../errors/app-error'
import { runtimeFeedback, runtimeFailureEvent, sanitizeRuntimeErrorEvent } from '../errors/runtime-feedback'
import { formatRuntimeRetryMessage, runtimeFailureNoticeSchema, selectRuntimeRetryData } from '../../src/shared/runtime-feedback'
import { ORIGINAL_DOCUMENT_REPLACE_TOOL } from '../../src/shared/python-tool'
import type { WorkPlanStorePort } from '../data/work-plan-store'
import type { ArrangementCheckpointStorePort } from '../data/arrangement-checkpoint-store'
import { ArrangementExecutor, type ArrangementExecutionOptions } from './arrangement-executor'
import { WriteChain } from '../data/write-chain'
import type { ArrangementReplacementSearchInput, ArrangementReplacementSearchResult } from '../domain/arrangement-planner'
import { createArrangementExecutionState, confirmArrangementNode, interruptArrangement, resumeArrangement, retryArrangementNode, retryArrangementEmployeeReplacement, markArrangementNodeWaitingForEmployee, stopArrangement, type ArrangementExecutionState } from '../domain/arrangement-execution'
import { arrangementInputReplySchema, type ArrangementInputReply } from '../../src/shared/arrangement-input'
import { shouldPushTaskEvent } from './task-event-visibility'
import { projectModelThinking } from '../common/model-thinking'
import { silentTaskMonitor, type MonitorTaskStartedInput, type MonitorTaskFinishedInput, type MonitorTaskContentInput, type MonitorTaskQueuedInput, type TaskMonitorPort } from '../domain/task-monitor'
import { monitorParticipationSchema, type MonitorParticipation } from '../common/platform/client-monitor-contract'
import type { MediaRunPort } from '../domain/media-tools'
import type { VideoRunPort } from '../domain/video-tools'
import type { ArrangementMediaPort } from '../domain/arrangement-media-runtime'
import type { ConversationMediaPort } from '../domain/conversation-media'
import type { KnowledgeSearchPort } from '../common/knowledge-context'
import type { AttachmentInputPort } from '../domain/attachment-input'
import type { TaskLifecycleRuntimeEvidence } from '../domain/task-lifecycle'
import type { ModelTraceFactory } from '../domain/model-trace'
import { readTaskSessionHistory } from '../data/task-session-history'
import { sessionContextUsage } from '../pi/sdk/pi-coding-agent-adapter'
import { wechatRunId, wechatText } from '../domain/wechat-inbox'

const log = logger.child('task-runtime')

type FileToolName = 'write' | 'edit'

interface ToolExecutionData {
  toolId?: unknown
  toolName?: unknown
  input?: unknown
  success?: unknown
  usesManagedFileRegistration?: unknown
}

interface PendingFileToolState {
  taskId: string
  parentRunId: string
  files: Map<string, string>
}

function isFileToolName(value: unknown): value is FileToolName {
  return value === 'write' || value === 'edit'
}

function filePathFromInput(input: unknown): string | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const path = (input as { path?: unknown }).path
  return typeof path === 'string' && path.trim() ? path : null
}

export interface TaskRuntimeOptions {
  wechatFullFileAccess?: ConversationExecutorOptions['wechatFullFileAccess']
  browserWorkspace?: ConversationExecutorOptions['browserWorkspace']
  wechatFiles?: ConversationExecutorOptions['wechatFiles']
  wechatOutbound?: ConversationExecutorOptions['wechatOutbound']
  wechatScheduledResults?: ConversationExecutorOptions['wechatScheduledResults']
  scheduledFollowupPaths?: ConversationExecutorOptions['scheduledFollowupPaths']
  scheduledOperations?: { bind: import('../domain/connectors').BindScheduledTools }
  beforeArtifact?: ConversationExecutorOptions['beforeArtifact']
  onArtifact?: ConversationExecutorOptions['onArtifact']
  beforeNodeCompletion?: ArrangementExecutionOptions['beforeNodeCompletion']
  connectorBinding?: (owner: import('../data/scope-path').TaskOwnerScope) => Promise<import('../domain/connectors').ConnectorBinding | undefined>
  connectorBindingFor?: (id: import('../../src/shared/connectors').ConnectorId, owner: import('../data/scope-path').TaskOwnerScope) => Promise<import('../domain/connectors').ConnectorBinding | undefined>
  scheduledConnectorBinding?: (owner: import('../data/scope-path').TaskOwnerScope, entry: ScheduledConnectorEntry, signal: AbortSignal) => Promise<ConnectorBinding>
  scheduledConnectorTools?: (owner: import('../data/scope-path').TaskOwnerScope, catalog: ScheduledConnectorCatalog) => Promise<ScheduledConnectorCatalog>
  onConversationSettled?: (taskId: string, runId: string, owner: { memberId: string; enterpriseId: string }, wechat?: true) => Promise<void>
  createModelTrace?: ModelTraceFactory
  taskManager: TaskManager
  getRefreshToken: () => string
  onAuthenticationRequired: () => void
  onEvent: (event: TaskExecutionEvent) => void
  onApprovalRequest: (request: ToolAuthorizationRequest) => void
  resolveEmployee: (subscriptionId: string) => EmployeeRuntimeConfig | null
  authorizeEmployee?: (subscriptionId: string, modelId?: string) => Promise<EmployeeRuntimeConfig | null>
  authorizeScheduledEmployee?: (subscriptionId: string, modelId: string) => Promise<EmployeeRuntimeConfig>
  authorizeScheduledModel?: (modelId: string, subscriptionId: string) => Promise<EmployeeRuntimeConfig>
  authorizeModel?: (modelId: string, preferredSubscriptionId?: string) => Promise<EmployeeRuntimeConfig | null>
  createWorker?: (options: PiTaskWorkerOptions) => TaskWorkerPort
  /** Synthetic runs only; deliberately not wired by application bootstrap. */
  nativeExecutionFixture?: ConversationExecutorOptions['nativeExecutionFixture']
  conversationPythonBackend?: ConversationExecutorOptions['conversationPythonBackend']
  conversationPowerShellBackend?: ConversationExecutorOptions['conversationPowerShellBackend']
  enableScriptJobs?: boolean
  onScriptJobsChanged?: () => void
  admitScriptSummary?: ConversationExecutorOptions['admitScriptSummary']
  /** Native backends are paired with an occurrence grant supplied by the host runner. */
  scheduledScriptBackends?: Pick<NonNullable<ArrangementExecutionOptions['scheduledScripts']>, 'python' | 'powershell'>
  taskRunStore?: TaskRunStorePort
  conversationArtifactStore?: ConversationArtifactStorePort
  localMedia?: import('./local-media-runtime').LocalMediaRuntime
  userDataDir?: string
  getTaskWorkspaceRoot?: () => string
  workPlanStore?: WorkPlanStorePort
  arrangementCheckpointStore?: ArrangementCheckpointStorePort
  monitor?: TaskMonitorPort
  media?: MediaRunPort
  video?: VideoRunPort
  conversationVideo?: VideoRunPort
  arrangementMedia?: ArrangementMediaPort
  arrangementDiagnostics?: import('../service/arrangement-diagnostic-service').WorkFailureCapture
  conversationMedia?: ConversationMediaPort
  submitConversationSchedule?: ConversationExecutorOptions['submitConversationSchedule']
  hasConversationScheduleDrafts?: ConversationExecutorOptions['hasConversationScheduleDrafts']
  scheduledTaskManagement?: ConversationExecutorOptions['scheduledTaskManagement']
  scheduledCreationManagement?: ConversationExecutorOptions['scheduledCreationManagement']
  knowledgeSearch?: KnowledgeSearchPort
  attachmentInputs?: AttachmentInputPort
  workspaceXlsx?: import('../domain/xlsx-analysis').RunXlsxQuery
  convertSpreadsheet?: import('../domain/xlsx-analysis').ConvertSpreadsheet
  findEmployeeReplacement?: (input: ArrangementReplacementSearchInput) => Promise<ArrangementReplacementSearchResult>
}

export class TaskRuntime {
  private readonly onConversationSettled: TaskRuntimeOptions['onConversationSettled']
  private readonly taskManager: TaskManager
  private readonly getRefreshToken: () => string
  private readonly onAuthenticationRequired: () => void
  private readonly onEvent: (event: TaskExecutionEvent) => void
  private readonly beforeNodeCompletion?: TaskRuntimeOptions['beforeNodeCompletion']
  private readonly resolveEmployee: (subscriptionId: string) => EmployeeRuntimeConfig | null
  private readonly authorizeEmployee: (subscriptionId: string, modelId?: string) => Promise<EmployeeRuntimeConfig | null>
  private readonly authorizeScheduledEmployee: (subscriptionId: string, modelId: string) => Promise<EmployeeRuntimeConfig>
  private readonly authorizeScheduledModel: NonNullable<TaskRuntimeOptions['authorizeScheduledModel']>
  private readonly scheduledOperations: TaskRuntimeOptions['scheduledOperations']
  private readonly scheduledScriptBackends: TaskRuntimeOptions['scheduledScriptBackends']
  private readonly conversationPythonBackend: TaskRuntimeOptions['conversationPythonBackend']
  private readonly conversationPowerShellBackend: TaskRuntimeOptions['conversationPowerShellBackend']
  private readonly scriptJobs?: ScopedScriptJobs
  private scheduledScriptFailure?: Error
  private readonly wechatOutbound: TaskRuntimeOptions['wechatOutbound']
  private readonly scheduledConnectorBinding: TaskRuntimeOptions['scheduledConnectorBinding']
  private readonly scheduledConnectorTools: TaskRuntimeOptions['scheduledConnectorTools']
  private readonly authorizeModel: TaskRuntimeOptions['authorizeModel']
  private readonly taskRunStore: TaskRunStorePort | null
  private readonly getTaskWorkspaceRoot: () => string
  private readonly workPlanStore: WorkPlanStorePort | null
  private readonly arrangementCheckpointStore: ArrangementCheckpointStorePort | null
  private readonly monitor: TaskMonitorPort
  private readonly media: MediaRunPort | undefined
  private readonly video: VideoRunPort | undefined
  private readonly arrangementMedia: ArrangementMediaPort | undefined
  private readonly arrangementDiagnostics: TaskRuntimeOptions['arrangementDiagnostics']
  private readonly knowledgeSearch: KnowledgeSearchPort | undefined
  private readonly attachmentInputs: AttachmentInputPort | undefined
  private readonly workspaceXlsx: TaskRuntimeOptions['workspaceXlsx']
  private readonly convertSpreadsheet: TaskRuntimeOptions['convertSpreadsheet']
  private readonly findEmployeeReplacement: TaskRuntimeOptions['findEmployeeReplacement']
  private readonly arrangementPreparations = new Map<string, AbortController>()
  private readonly arrangementPlanWrites = new WriteChain()
  private readonly activeArrangements = new Map<string, { taskId: string; runId: string; subscriptionId: string; executor: ArrangementExecutor; completion: Promise<void>; releaseWorkspace: () => void; control: ControlIntent; controlReason?: string }>()
  private readonly locks: WorkspaceLockManager
  private readonly approvals: ToolApprovals

  private readonly admission = new RunQueue()
  private pumping = false
  private pumpRequested = false

  private readonly workers = new WorkerRegistry()

  private readonly events: EventPipeline
  private readonly createWorker: (options: PiTaskWorkerOptions) => TaskWorkerPort
  private readonly createModelTrace: ModelTraceFactory | undefined
  private readonly conversationExecutor: ConversationExecutor
  private readonly browserWorkspace: TaskRuntimeOptions['browserWorkspace']
  private readonly pendingFileTools = new Map<string, PendingFileToolState>()
  private readonly nodeParticipations = new Map<string, { taskId: string; parentRunId: string; participation: MonitorParticipation }>()
  private readonly pendingArrangementApprovals = new Map<string, Set<string>>()
  private lifecycleAuditTimer: ReturnType<typeof setInterval> | null = null
  private lifecycleAuditRunning = false
  private readonly startingRuns = new Map<string, string>()

  constructor(options: TaskRuntimeOptions) {
    this.browserWorkspace = options.browserWorkspace
    this.scheduledScriptBackends = options.scheduledScriptBackends
    this.conversationPythonBackend = options.conversationPythonBackend
    this.conversationPowerShellBackend = options.conversationPowerShellBackend
    this.onConversationSettled = options.onConversationSettled
    this.createModelTrace = options.createModelTrace
    this.taskManager = options.taskManager
    this.getRefreshToken = options.getRefreshToken
    this.onAuthenticationRequired = options.onAuthenticationRequired
    this.onEvent = options.onEvent
    this.beforeNodeCompletion = options.beforeNodeCompletion
    this.scheduledOperations = options.scheduledOperations
    this.wechatOutbound = options.wechatOutbound
    this.scheduledConnectorBinding = options.scheduledConnectorBinding
    this.scheduledConnectorTools = options.scheduledConnectorTools
    this.resolveEmployee = options.resolveEmployee
    this.authorizeModel = options.authorizeModel
    this.authorizeScheduledModel = options.authorizeScheduledModel ?? (async () => { throw new AppError('MODEL_NOT_ALLOWED') })
    this.authorizeEmployee = options.authorizeEmployee ?? (async (subscriptionId, modelId) => {
      const employee = this.resolveEmployee(subscriptionId)
      return employee && (!modelId || employee.modelId === modelId) ? employee : null
    })
    this.authorizeScheduledEmployee = options.authorizeScheduledEmployee ?? (async (subscriptionId, modelId) => {
      const employee = await this.authorizeEmployee(subscriptionId, modelId)
      if (!employee) throw new AppError('EMPLOYEE_UNAVAILABLE')
      return employee
    })
    this.createWorker = workerOptions => {
      const context = workerOptions.context
      if (context.isolatedTextOnly) return options.createWorker?.(workerOptions) ?? new PiTaskWorker(workerOptions)
      const modelTrace = context.modelTrace ?? options.createModelTrace?.({ taskId: context.taskId, runId: context.runId,
        title: context.taskTitle ?? '对话任务', phase: context.tracePhase ?? (context.arrangementNodeId ? `节点：${context.nodeTitle ?? context.arrangementNodeId}` : '对话执行') })
      const owner = this.taskManager.getCurrentUserScope()
      const tracedOptions = { ...workerOptions, context: { ...context, modelTrace,
        resolveConnectorBinding: context.wecomOnly ? context.wecomOnly === 'single' && owner && options.connectorBindingFor
          ? () => options.connectorBindingFor!('wecom', owner) : undefined
          : context.toolPolicy?.unattended ? context.resolveConnectorBinding
          : owner && options.connectorBinding ? () => options.connectorBinding!(owner) : undefined,
      } }
      return options.createWorker?.(tracedOptions) ?? new PiTaskWorker(tracedOptions)
    }
    this.taskRunStore = options.taskRunStore ?? (options.userDataDir ? new TaskRunStore(options.userDataDir) : null)
    this.getTaskWorkspaceRoot = options.getTaskWorkspaceRoot ?? (() => process.cwd())
    this.workPlanStore = options.workPlanStore ?? null
    this.arrangementCheckpointStore = options.arrangementCheckpointStore ?? null
    this.monitor = options.monitor ?? silentTaskMonitor
    this.media = options.media
    this.video = options.video
    this.arrangementMedia = options.arrangementMedia
    this.arrangementDiagnostics = options.arrangementDiagnostics
    this.knowledgeSearch = options.knowledgeSearch
    this.attachmentInputs = options.attachmentInputs
    this.workspaceXlsx = options.workspaceXlsx
    this.convertSpreadsheet = options.convertSpreadsheet
    this.findEmployeeReplacement = options.findEmployeeReplacement
    this.locks = new WorkspaceLockManager(this.getTaskWorkspaceRoot())
    this.events = new EventPipeline({ handle: event => this.handleWorkerEvent(event) })
    this.approvals = new ToolApprovals({
      onRequest: async request => {
        await this.enqueueEvent({
          taskId: request.taskId,
          runId: request.runId,
          subscriptionId: request.subscriptionId,
          sequence: 0,
          type: 'approval_requested',
          occurredAt: request.timestamp,
          data: {
            requestId: request.requestId,
            toolName: request.toolName,
            ...(request.toolCallId ? { toolId: request.toolCallId } : {}),
            input: ['file_edit_once', 'file_select_original', 'file_save_as', ORIGINAL_DOCUMENT_REPLACE_TOOL, NATIVE_FIXTURE_EXTERNAL_WRITE].includes(request.toolName) ? undefined : request.input,
          },
        })
        options.onApprovalRequest(request)
      },
      onResolved: (request, approved, reason) => this.enqueueEvent({
        taskId: request.taskId,
        runId: request.runId,
        subscriptionId: request.subscriptionId,
        sequence: 0,
        type: 'approval_resolved',
        occurredAt: Date.now(),
        data: { requestId: request.requestId, toolName: request.toolName, approved, reason,
          ...(request.toolCallId ? { toolId: request.toolCallId } : {}) },
      }),
    })
    this.scriptJobs = options.enableScriptJobs && options.userDataDir ? new ScopedScriptJobs(options.userDataDir, this.taskManager, options.onScriptJobsChanged) : undefined
    this.scriptJobs?.enable()
    this.conversationExecutor = new ConversationExecutor({
      browserWorkspace: options.browserWorkspace,
      taskManager: this.taskManager,
      taskRunStore: this.taskRunStore,
      conversationArtifacts: options.conversationArtifactStore ?? new ConversationArtifactStore(),
      localMedia: options.localMedia,
      beforeArtifact: options.beforeArtifact,
      onArtifact: options.onArtifact,
      workPlanStore: this.workPlanStore,
      createWorker: this.createWorker,
      nativeExecutionFixture: options.createWorker ? options.nativeExecutionFixture : undefined,
      conversationPythonBackend: options.conversationPythonBackend,
      conversationPowerShellBackend: options.conversationPowerShellBackend,
      scriptJobs: this.scriptJobs,
      admitScriptSummary: options.admitScriptSummary,
      acquireScriptPublication: async (workspace, signal) => {
        const id = randomUUID()
        for (;;) {
          signal.throwIfAborted()
          const release = this.locks.acquire(id, workspace)
          if (release) return () => { release(); void this.pump() }
          await delay(100, undefined, { signal })
        }
      },
      getRefreshToken: this.getRefreshToken,
      onAuthenticationRequired: this.onAuthenticationRequired,
      authorizeEmployee: this.authorizeEmployee,
      authorizeModel: this.authorizeModel,
      workspaceRoot: this.getTaskWorkspaceRoot,
      approvals: this.approvals,
      events: this.events,
      workers: this.workers,
      enqueue: queued => this.admission.push(queued),
      requestPump: () => { void this.pump() },
      onQueued: input => {
        this.reportMonitorQueued(input)
        const queued = this.admission.find(input.runId)
        if (!queued?.scriptSummary) {
          this.reportMonitorInput({ taskId: input.taskId, runId: input.runId, content: queued?.workerPrompt ?? input.prompt })
        }
      },
      onOutput: input => this.reportMonitorOutput(input),
      onStarted: input => this.reportMonitorStarted(input),
      onFinished: input => this.reportMonitorFinished(input),
      onFailure: event => this.notifyRunFailure(event),
      media: this.media,
      video: options.conversationVideo ?? this.video,
      conversationMedia: options.conversationMedia,
      submitConversationSchedule: options.submitConversationSchedule,
      hasConversationScheduleDrafts: options.hasConversationScheduleDrafts,
      scheduledTaskManagement: options.scheduledTaskManagement,
      scheduledCreationManagement: options.scheduledCreationManagement,
      workDiagnostics: this.arrangementDiagnostics,
      createModelTrace: this.createModelTrace,
      knowledgeSearch: this.knowledgeSearch,
      attachmentInputs: this.attachmentInputs,
      workspaceXlsx: this.workspaceXlsx,
      convertSpreadsheet: this.convertSpreadsheet,
      wechatFullFileAccess: options.wechatFullFileAccess,
      wechatFiles: options.wechatFiles,
      wechatOutbound: options.wechatOutbound,
      wechatScheduledResults: options.wechatScheduledResults,
      scheduledFollowupPaths: options.scheduledFollowupPaths,
    })
    this.startLifecycleAudit()
  }

  /** Read-only current-process ownership snapshot for lifecycle auditing. */
  private snapshotLifecycleRuntime(): ReadonlyMap<string, TaskLifecycleRuntimeEvidence> {
    const snapshot = new Map<string, TaskLifecycleRuntimeEvidence>()
    for (const queued of this.admission.snapshot()) snapshot.set(queued.taskId, { runId: queued.runId, phase: 'queued' })
    for (const [taskId, runId] of this.startingRuns) snapshot.set(taskId, { runId, phase: 'starting' })
    for (const active of this.workers.list()) {
      snapshot.set(active.taskId, { runId: active.runId, phase: active.control === 'none' ? 'running' : 'finalizing' })
    }
    for (const arrangement of this.activeArrangements.values()) {
      snapshot.set(arrangement.taskId, { runId: arrangement.runId, phase: arrangement.control === 'none' ? 'running' : 'finalizing' })
    }
    return snapshot
  }

  private startLifecycleAudit(): void {
    if (this.lifecycleAuditTimer) return
    this.lifecycleAuditTimer = setInterval(() => { void this.runLifecycleAudit() }, 30_000)
    this.lifecycleAuditTimer.unref?.()
  }

  private async runLifecycleAudit(): Promise<void> {
    if (!this.taskManager.hasCurrentUser() || this.lifecycleAuditRunning) return
    this.lifecycleAuditRunning = true
    try {
      const report = await this.taskManager.auditTaskLifecycles({
        runtime: taskId => this.snapshotLifecycleRuntime().get(taskId) ?? null, limit: 50, missingGraceMs: 60_000,
        reconcile: process.env['SEP_TASK_LIFECYCLE_RECONCILE'] === '1',
      })
      const findings = report.findings.filter(item => item.finding.kind !== 'live' && item.finding.kind !== 'protected' && item.finding.kind !== 'not-started')
      if (findings.length > 0) {
        log.warn('task lifecycle audit found inconsistent records', {
          scanned: report.scanned, reconciled: report.reconciled,
          findings: findings.map(item => ({ taskId: item.taskId, status: item.taskStatus, kind: item.finding.kind, reason: item.finding.reason, reconciled: item.reconciled })),
        })
      }
    } catch (error) {
      log.warn('task lifecycle audit failed', { cause: redactText(error instanceof Error ? error.message : String(error)) })
    } finally {
      this.lifecycleAuditRunning = false
    }
  }

  async executeTask(taskId: string, options: { conversation?: boolean; knowledge?: import('../../src/shared/knowledge-selection').KnowledgeSelection; signal?: AbortSignal; beforeAdmission?: () => void; fullFileAccess?: boolean; scheduledNativeAdmission?: ScheduledNativeAdmission; remainingScheduledTime?: () => number } = {}): Promise<void> {
    options.beforeAdmission?.()
    this.startLifecycleAudit()
    options.signal?.throwIfAborted()
    const scope = this.taskManager.getCurrentUserScope()
    const assertCurrent = () => {
      options.signal?.throwIfAborted()
      const current = this.taskManager.getCurrentUserScope()
      if (!scope || scope.memberId !== current?.memberId || scope.enterpriseId !== current.enterpriseId) throw new AppError('AUTH_REQUIRED')
    }
    const task = await this.taskManager.getTask(taskId)
    assertCurrent()
    if (!task) throw new Error('Task not found.')
    if (task.wechatOrigin) throw new AppError('INVALID_STATE')
    if (task.status === TaskStatus.COMPLETED || task.status === TaskStatus.FAILED) {
      throw new Error('Terminal tasks cannot be executed.')
    }
    const arrangement = scope && this.workPlanStore ? await this.workPlanStore.get(scope, taskId) : null
    if (arrangement?.scheduledOrigin?.execution === 'empty-text') throw new AppError('INVALID_STATE')
    if (arrangement?.scheduledOrigin && (task.scheduledOrigin?.occurrenceId !== arrangement.scheduledOrigin.occurrenceId
      || task.scheduledOrigin.definitionId !== arrangement.scheduledOrigin.definitionId || !options.beforeAdmission)) throw new AppError('INVALID_STATE')
    const taskKnowledge = arrangement?.mode === 'conversation'
      ? options.knowledge ?? arrangement.knowledge
      : arrangement ? arrangement.knowledge : options.knowledge ?? await this.latestKnowledgeSelection(taskId)
    if (arrangement && arrangement.mode !== 'conversation') {
      const checkpoint = scope && this.arrangementCheckpointStore
        ? await this.arrangementCheckpointStore.get(scope, taskId)
        : null
      if (checkpoint?.state.status === 'waiting-user') {
        throw new Error('Arrangement is waiting for a failed node retry or stop.')
      }
      if (checkpoint?.state.status === 'interrupted') {
        throw new Error('Arrangement is interrupted. Resume it explicitly before execution.')
      }
      if (checkpoint?.state.status === 'stopped') {
        throw new Error('Stopped arrangements cannot be executed again.')
      }
      if (this.arrangementPreparations.has(taskId)) throw new AppError('INVALID_STATE')
      const controller = new AbortController()
      this.arrangementPreparations.set(taskId, controller)
      const check = () => {
        controller.signal.throwIfAborted()
        const owner = this.taskManager.getCurrentUserScope()
        if (!scope || owner?.memberId !== scope.memberId || owner.enterpriseId !== scope.enterpriseId) throw new AppError('AUTH_REQUIRED')
      }
      try {
        let activePlan = arrangement
        const primaryNode = activePlan.nodes.find(node => checkpoint?.state.nodes.find(item => item.nodeId === node.id)?.status === 'ready') ??
          activePlan.nodes.find(node => !checkpoint || !['completed', 'waiting-employee', 'blocked'].includes(checkpoint.state.nodes.find(item => item.nodeId === node.id)?.status ?? 'pending')) ??
          (checkpoint?.state.status === 'completed' ? activePlan.nodes[0] : undefined)
        let primarySubscriptionId = primaryNode?.subscriptionId ?? task.subscriptionId
        if (!primarySubscriptionId) throw new Error('Select a silicon employee before executing the task.')
        const general = arrangement.scheduledOrigin?.execution === 'general'
        let employee = general ? await this.authorizeScheduledModel(primaryNode?.modelId ?? '', primarySubscriptionId) : arrangement.scheduledOrigin
          ? await this.authorizeScheduledEmployee(primarySubscriptionId, primaryNode?.modelId ?? '')
          : await this.authorizeEmployee(primarySubscriptionId)
        check()
        if (!employee && primaryNode && !general) {
          const search = await this.findEmployeeReplacement?.({ taskId,
            planningId: randomUUID(), taskGoal: activePlan.goal, node: primaryNode, signal: controller.signal,
          })
          check()
          const replacement = search?.replacement
          const candidate = replacement && await this.authorizeEmployee(replacement.subscriptionId, primaryNode.modelId)
          check()
          if (replacement && candidate) {
            activePlan = { ...activePlan, nodes: activePlan.nodes.map(node => node.id === primaryNode.id
              ? { ...node, subscriptionId: replacement.subscriptionId } : node) }
            const state = checkpoint?.state ?? createArrangementExecutionState(activePlan.nodes)
            await this.saveArrangementCheckpoint(scope!, taskId, activePlan.planHash, null, { ...state, nodes: state.nodes.map(node => node.nodeId === primaryNode.id
              ? { ...node, employeeReplacement: { nodeId: primaryNode.id, originalSubscriptionId: primaryNode.subscriptionId,
                previousSubscriptionIds: [...new Set([...(node.employeeReplacement?.previousSubscriptionIds ?? []),
                  ...(node.employeeReplacement ? [node.employeeReplacement.originalSubscriptionId] : []), primaryNode.subscriptionId])],
                replacementSubscriptionId: replacement.subscriptionId, reason: replacement.rationale, status: 'replaced', updatedAt: Date.now() } } : node) })
            check()
            await this.workPlanStore!.save(scope!, activePlan)
            primarySubscriptionId = replacement.subscriptionId
            employee = candidate
            log.info('arrangement primary employee automatically replaced', {
              taskId, nodeId: primaryNode.id, replacementSubscriptionId: replacement.subscriptionId,
            })
          } else {
            if (!scope || !this.arrangementCheckpointStore) throw new AppError('INVALID_STATE')
            const baseState = checkpoint?.state ?? createArrangementExecutionState(activePlan.nodes)
            const waiting = markArrangementNodeWaitingForEmployee(baseState, activePlan.nodes, primaryNode.id, {
              originalSubscriptionId: primaryNode.subscriptionId, candidates: search?.candidates ?? [],
              reason: '原执行员工已不可用，暂未找到可直接执行的替代员工；已有工作和文件已保留。',
            })
            check()
            await this.saveArrangementCheckpoint(scope, taskId, activePlan.planHash, null, waiting)
            // A missing branch must not prevent independent ready nodes from running.
            for (const peer of activePlan.nodes.filter(node => waiting.nodes.some(item => item.nodeId === node.id && item.status === 'ready'))) {
              const authorized = await this.authorizeEmployee(peer.subscriptionId)
              check()
              if (authorized) { employee = authorized; primarySubscriptionId = peer.subscriptionId; break }
            }
            if (!employee) {
              if (task.status !== TaskStatus.PAUSED) await this.taskManager.updateTaskStatus(taskId, TaskStatus.PAUSED)
              return
            }
          }
        }
        if (!employee) throw new AppError('INVALID_STATE')
        check()
        if (task.status === TaskStatus.PAUSED || task.status === TaskStatus.INTERRUPTED) await this.taskManager.updateTaskStatus(taskId, TaskStatus.PENDING)
        const runId = randomUUID()
        await this.taskManager.admitTask(taskId, runId, options.beforeAdmission)
        const admittedTask = await this.taskManager.getTask(taskId)
        if (!admittedTask || admittedTask.activeRunId !== runId) return
        this.admission.push({ taskId, runId, subscriptionId: primarySubscriptionId, employee, prompt: activePlan.goal, conversation: false, arrangement: activePlan, knowledge: taskKnowledge, fullFileAccess: options.fullFileAccess,
          ...(activePlan.scheduledOrigin && options.scheduledNativeAdmission ? { scheduledNativeAdmission: options.scheduledNativeAdmission } : {}),
          remainingScheduledTime: activePlan.scheduledOrigin ? options.remainingScheduledTime : undefined,
          ...(activePlan.inputSnapshot?.attachments?.length ? { attachmentRefs: activePlan.inputSnapshot.attachments } : {}) })
        if (employee) {
          this.reportMonitorQueued({ taskId, runId, prompt: activePlan.goal, subscriptionId: primarySubscriptionId, title: task.title, modelId: employee.modelId, taskType: 'arrangement' })
          this.reportMonitorInput({ taskId, runId, content: activePlan.goal })
        }
        void this.pump()
        return
      } finally { if (this.arrangementPreparations.get(taskId) === controller) this.arrangementPreparations.delete(taskId) }
    }
    const general = arrangement?.mode === 'conversation' && arrangement.conversation?.kind === 'general'
    const selectedSubscriptionId = task.subscriptionId
    if (!selectedSubscriptionId && !general) throw new Error('Select a silicon employee before executing the task.')
    const modelId = general ? arrangement.conversation!.modelId : arrangement?.conversation?.participants.find(item => item.subscriptionId === selectedSubscriptionId)?.modelId
    const employee = general
      ? modelId ? await this.authorizeModel?.(modelId, selectedSubscriptionId ?? undefined) : null
      : await this.authorizeEmployee(selectedSubscriptionId!, modelId)
    assertCurrent()
    if (!employee) throw new Error('The selected employee is no longer available.')
    const subscriptionId = employee.subscriptionId
    if (general && selectedSubscriptionId !== subscriptionId) await this.taskManager.setTaskEmployee(taskId, subscriptionId)
    assertCurrent()

    if (task.status === TaskStatus.PAUSED || task.status === TaskStatus.INTERRUPTED) {
      await this.taskManager.updateTaskStatus(taskId, TaskStatus.PENDING)
    }

    const runId = randomUUID()
    assertCurrent()
    await this.taskManager.admitTask(taskId, runId, options.beforeAdmission)
    const admittedTask = await this.taskManager.getTask(taskId)
    if (!admittedTask || admittedTask.activeRunId !== runId) return
    const isConversation = arrangement?.mode === 'conversation' || options.conversation === true
    this.admission.push({ taskId, runId, subscriptionId, employee, prompt: task.prompt, conversation: isConversation, signal: options.signal, arrangement: arrangement ?? undefined, fullFileAccess: options.fullFileAccess,
      knowledge: taskKnowledge,
      ...(arrangement?.inputSnapshot?.attachments?.length ? { attachmentRefs: arrangement.inputSnapshot.attachments } : {}) })
    this.reportMonitorQueued({ taskId, runId, prompt: task.prompt, subscriptionId, title: task.title, modelId: employee.modelId, taskType: isConversation ? 'conversation' : 'arrangement',
      participation: { executionId: runId, subscriptionId, title: task.title, modelId: employee.modelId } })
    this.reportMonitorInput({ taskId, runId, content: task.prompt })
    void this.pump()
  }

  /** Only the host-side binding may start a connector-owned turn. Never exposed to the renderer. */
  async startWechatConversation(input: { taskId: string; bindingId: string; runId: string; text: string; receivedAt: number;
    signal: AbortSignal; assertBindingCurrent: () => void; image?: { data: string; mimeType: string };
    workspace?: NonNullable<QueuedRun['wechatBinding']>['workspace']; approve?: NonNullable<QueuedRun['wechatBinding']>['approve'] }): Promise<void> {
    const { taskId, bindingId, runId, workspace, approve } = input
    const signal = workspace ? AbortSignal.any([input.signal, workspace.signal]) : input.signal
    if (workspace && (!approve || input.image)) throw new AppError('INVALID_STATE')
    if (!wechatRunId.safeParse(runId).success || !this.taskRunStore) throw new AppError('INVALID_STATE')
    const parsed = wechatText.safeParse(input.text)
    if (!parsed.success) throw new AppError('INVALID_ARGUMENT')
    const scope = this.taskManager.getCurrentUserScope()
    const assertCurrent = () => {
      signal.throwIfAborted()
      input.assertBindingCurrent()
      const current = this.taskManager.getCurrentUserScope()
      if (!scope || current?.memberId !== scope.memberId || current.enterpriseId !== scope.enterpriseId) throw new AppError('AUTH_REQUIRED')
    }
    assertCurrent()
    const task = await this.taskManager.getTask(taskId)
    assertCurrent()
    if (!task?.wechatOrigin || task.wechatOrigin.bindingId !== bindingId || !task.subscriptionId) throw new AppError('INVALID_STATE')
    const employee = await this.authorizeModel?.(task.wechatOrigin.modelId, task.subscriptionId)
    assertCurrent()
    if (!employee || employee.subscriptionId !== task.subscriptionId || employee.modelId !== task.wechatOrigin.modelId) throw new AppError('MODEL_NOT_ALLOWED')
    if (input.image && employee.vision !== true) throw new AppError('MODEL_NOT_ALLOWED')
    if (task.lastRunId === runId || task.activeRunId === runId || await this.taskRunStore.get(scope!, taskId, runId)) throw new AppError('INVALID_STATE')
    await this.taskManager.admitTask(taskId, runId, assertCurrent, bindingId)
    this.admission.push({ taskId, runId, subscriptionId: employee.subscriptionId, employee, prompt: parsed.data,
      conversation: true, messageId: runId, messageReceivedAt: input.receivedAt, signal, wechatBinding: { id: bindingId, assertCurrent, image: input.image, workspace, approve } })
    void this.pump()
  }

  async getContextUsage(taskId: string): Promise<import('../../src/shared/context-usage').ContextUsage | null> {
    const scope = this.taskManager.getCurrentUserScope()
    if (!scope || !this.taskRunStore) return null
    const live = this.conversationExecutor.getContextUsage(taskId)
    if (live) return live
    const history = await readTaskSessionHistory(this.taskRunStore, scope, taskId)
    const current = this.taskManager.getCurrentUserScope()
    if (!current || current.memberId !== scope.memberId || current.enterpriseId !== scope.enterpriseId) return null
    if (!history) return null
    try {
      const usage = sessionContextUsage(history.content, history.sessionId)
      if (usage && history.usage?.tokens === usage.tokens && history.usage.contextWindow === usage.contextWindow) return history.usage
      return usage
    } catch { return null }
  }

  async continueConversation(
    taskId: string,
    prompt: string,
    recovery: { mode?: SessionRecoveryMode; confirmed?: boolean; inputSnapshot?: InputSnapshotRef; attachmentRefs?: import('../../src/shared/attachment-contracts').AttachmentRef[]; knowledge?: import('../../src/shared/knowledge-selection').KnowledgeSelection; runId?: string; signal?: AbortSignal; messageId?: string; messageReceivedAt?: number;
      scheduleDraftAction?: import('../../src/shared/scheduled-creation').ConversationScheduleDraftAction; wechatTurn?: QueuedRun['wechatTurn']; wecomTurn?: QueuedRun['wecomTurn'] } = {},
  ): Promise<void> {
    this.startLifecycleAudit()
    const knowledge = recovery.knowledge ?? await this.latestKnowledgeSelection(taskId)
    return this.conversationExecutor.continue(taskId, prompt, {
      ...recovery,
      ...(knowledge ? { knowledge } : {}),
      ...(recovery.inputSnapshot ? { attachmentRefs: recovery.inputSnapshot.attachments } : {}),
    })
  }

  /** Final task status can be published before worker disposal completes. */
  hasConversationRun(taskId: string): boolean {
    return this.startingRuns.has(taskId) || !!this.workers.active(taskId) || this.admission.runIdsFor(taskId).length > 0
  }

  async switchConversationEmployee(taskId: string, subscriptionId: string, authorization?: { owner: import('../data/scope-path').TaskOwnerScope; subscriptionId: string; modelId: string }): Promise<void> {
    return this.conversationExecutor.switchEmployee(taskId, subscriptionId, authorization)
  }

  async retryTask(taskId: string, options: { conversation?: boolean; nodeId?: string; inputReply?: ArrangementInputReply; signal?: AbortSignal } = {}): Promise<void> {
    options.signal?.throwIfAborted()
    const task = await this.taskManager.getTask(taskId)
    if (!task) throw new Error('Task not found.')
    if (task.wechatOrigin) throw new AppError('INVALID_STATE')
    const scope = this.taskManager.getCurrentUserScope()
    const arrangement = scope && this.workPlanStore ? await this.workPlanStore.get(scope, taskId) : null
    options.signal?.throwIfAborted()
    if (options.inputReply && (!options.nodeId || !arrangement || arrangement.mode === 'conversation' || !arrangementInputReplySchema.safeParse(options.inputReply).success)) throw new AppError('INVALID_ARGUMENT')
    if (task.status === TaskStatus.PENDING && task.executionHealth === 'start-failed' && !task.activeRunId) {
      await this.executeTask(taskId, { ...options, knowledge: await this.latestKnowledgeSelection(taskId) })
      return
    }
    if (arrangement && arrangement.mode !== 'conversation') {
      await this.retryArrangement(task, arrangement, options.nodeId, options.inputReply)
      return
    }
    const stoppedConversation = task.status === TaskStatus.PAUSED && (arrangement?.mode === 'conversation' || options.conversation === true)
    if (stoppedConversation && (task.activeRunId || this.hasConversationRun(taskId))) throw new AppError('INVALID_STATE')
    if (!stoppedConversation && task.status !== TaskStatus.FAILED && task.status !== TaskStatus.COMPLETED && task.status !== TaskStatus.INTERRUPTED) {
      throw new Error('Only terminal or interrupted tasks can be retried.')
    }
    await this.taskManager.updateTaskStatus(taskId, TaskStatus.PENDING)
    await this.executeTask(taskId, { ...options, knowledge: await this.latestKnowledgeSelection(taskId) })
  }

  private async latestKnowledgeSelection(taskId: string): Promise<import('../../src/shared/knowledge-selection').KnowledgeSelection | undefined> {
    const scope = this.taskManager.getCurrentUserScope()
    if (!scope || !this.taskRunStore) return undefined
    const runs = await this.taskRunStore.list(scope, taskId)
    const latest = [...runs].sort((a, b) => b.startedAt - a.startedAt)[0]
    return latest ? latest.knowledge ?? { mode: 'none', knowledgeBaseIds: [] } : undefined
  }

  async confirmArrangementNodes(taskId: string, nodeIds: string[]): Promise<void> {
    if (this.arrangementRetries.has(taskId) || this.activeArrangements.has(taskId)) throw new AppError('INVALID_STATE', { message: '这项编排正在执行，请稍后再确认。' })
    this.arrangementRetries.add(taskId)
    try {
      const scope = this.taskManager.getCurrentUserScope()
      if (!scope || !this.workPlanStore || !this.arrangementCheckpointStore) throw new Error('Arrangement storage is unavailable.')
      const task = await this.taskManager.getTask(taskId)
      const plan = await this.workPlanStore.get(scope, taskId)
      const checkpoint = await this.arrangementCheckpointStore.get(scope, taskId)
      if (!task || task.status !== TaskStatus.PAUSED || task.activeRunId || !plan || plan.mode === 'conversation' || !checkpoint ||
        checkpoint.planHash !== plan.planHash || checkpoint.activeRunId || checkpoint.state.status !== 'waiting-user') {
        throw new AppError('INVALID_STATE', { message: '编排状态已变化，无法确认。' })
      }
      const uniqueIds = [...new Set(nodeIds)]
      if (!uniqueIds.length || uniqueIds.length !== nodeIds.length) throw new AppError('INVALID_ARGUMENT')
      if (uniqueIds.some(id => !plan.nodes.some(node => node.id === id && node.requiresUserConfirmation) ||
        !checkpoint.state.nodes.some(node => node.nodeId === id && node.status === 'completed' && node.pendingConfirmation))) {
        throw new AppError('INVALID_STATE', { message: '存在不可确认的节点。' })
      }
      const currentScope = this.taskManager.getCurrentUserScope()
      const currentTask = await this.taskManager.getTask(taskId)
      const currentPlan = await this.workPlanStore.get(scope, taskId)
      const currentCheckpoint = await this.arrangementCheckpointStore.get(scope, taskId)
      if (!currentScope || currentScope.enterpriseId !== scope.enterpriseId || currentScope.memberId !== scope.memberId ||
        currentTask?.status !== TaskStatus.PAUSED || currentTask.activeRunId || currentPlan?.planHash !== plan.planHash ||
        JSON.stringify(currentCheckpoint) !== JSON.stringify(checkpoint)) throw new AppError('INVALID_STATE', { message: '编排状态已变化，请刷新后再确认。' })
      let state = checkpoint.state
      for (const nodeId of uniqueIds) state = confirmArrangementNode(state, plan.nodes, nodeId)
      try {
        await this.saveArrangementCheckpoint(scope, taskId, checkpoint.planHash, null, state)
        if (state.status === 'running' || state.status === 'completed') {
          await this.taskManager.updateTaskStatus(taskId, TaskStatus.PENDING)
          await this.executeTask(taskId, { conversation: false })
        }
      } catch (error) {
        const current = await this.taskManager.getTask(taskId)
        if (current && !current.activeRunId) {
          await this.arrangementCheckpointStore.save(scope, checkpoint)
          await this.taskManager.updateTaskStatus(taskId, task.status, task.error ?? undefined)
        }
        throw error
      }
    } finally { this.arrangementRetries.delete(taskId) }
  }

  async stopArrangement(taskId: string, reason?: string): Promise<void> {
    this.arrangementPreparations.get(taskId)?.abort()
    const activeArrangement = this.activeArrangements.get(taskId)
    if (activeArrangement) {
      activeArrangement.control = 'stop'
      await this.enqueueEvent({
        taskId, runId: activeArrangement.runId, subscriptionId: activeArrangement.subscriptionId, sequence: 0,
        type: 'stop_requested', occurredAt: Date.now(), data: reason ? { reason } : null,
      })
      this.denyTaskApprovals(taskId, activeArrangement.runId)
      await activeArrangement.executor.stop()
      await activeArrangement.completion
      return
    }
    const scope = this.taskManager.getCurrentUserScope()
    if (!scope || !this.workPlanStore || !this.arrangementCheckpointStore) throw new Error('Arrangement storage is unavailable.')
    const task = await this.taskManager.getTask(taskId)
    if (!task) throw new Error('Task not found.')
    const plan = await this.workPlanStore.get(scope, taskId)
    if (!plan || plan.mode === 'conversation') throw new Error('The task is not an arrangement.')
    this.removeQueuedTask(taskId)
    await Promise.all([this.media?.stopTask(taskId), this.video?.stopTask(taskId)])
    const checkpoint = await this.arrangementCheckpointStore.get(scope, taskId)
    const state = checkpoint?.state ?? createArrangementExecutionState(plan.nodes)
    const stopped = stopArrangement(state)
    await this.saveArrangementCheckpoint(scope, taskId, plan.planHash, null, stopped)
    const latest = await this.taskManager.getTask(taskId)
    if (!latest || latest.status === TaskStatus.COMPLETED || latest.status === TaskStatus.FAILED) return
    if (latest.activeRunId) {
      if (latest.status === TaskStatus.INTERRUPTED) await this.taskManager.updateTaskStatus(taskId, TaskStatus.PENDING)
      const pending = await this.taskManager.getTask(taskId)
      if (pending?.status !== TaskStatus.PAUSED) await this.taskManager.updateTaskStatus(taskId, TaskStatus.PAUSED, reason)
      await this.taskManager.clearTaskRun(taskId, latest.activeRunId)
      this.reportMonitorFinished({ taskId, runId: latest.activeRunId, status: 'PAUSED', error: reason, completedAt: Date.now() })
      return
    }
    if (latest.status === TaskStatus.INTERRUPTED) await this.taskManager.updateTaskStatus(taskId, TaskStatus.PENDING)
    const current = await this.taskManager.getTask(taskId)
    if (current?.status === TaskStatus.PENDING) await this.taskManager.updateTaskStatus(taskId, TaskStatus.PAUSED, reason)
  }

  private readonly arrangementRetries = new Set<string>()

  private async retryArrangement(
    task: NonNullable<Awaited<ReturnType<TaskManager['getTask']>>>,
    plan: NonNullable<Awaited<ReturnType<WorkPlanStorePort['get']>>>,
    nodeId?: string,
    inputReply?: ArrangementInputReply,
  ): Promise<void> {
    const scope = this.taskManager.getCurrentUserScope()
    if (this.arrangementRetries.has(task.id)) {
      throw new AppError('INVALID_STATE', { message: '这项编排正在执行或提交重试，请等待当前操作完成。' })
    }
    this.arrangementRetries.add(task.id)
    try {
      const active = this.activeArrangements.get(task.id)
      if (active) {
        if (!nodeId || active.control !== 'none') throw new AppError('INVALID_STATE', { message: '当前编排仍在执行，只能重试已失败的指定节点。' })
        if (await active.executor.retryFailedNode(nodeId, inputReply)) return
        const liveCheckpoint = scope && this.arrangementCheckpointStore
          ? await this.arrangementCheckpointStore.get(scope, task.id)
          : null
        const waitingNode = liveCheckpoint?.state.nodes.find(node => node.nodeId === nodeId)
        if (waitingNode?.status !== 'failed' && waitingNode?.status !== 'waiting-employee' && !waitingNode?.inputRequest) {
          throw new AppError('INVALID_STATE', { message: '只能重试当前失败的节点。' })
        }
        await active.completion
        const latest = await this.taskManager.getTask(task.id)
        if (!latest) throw new Error('Task not found.')
        await this.prepareArrangementRetry(latest, plan, nodeId, inputReply)
        return
      }
      if (task.activeRunId) throw new AppError('INVALID_STATE', { message: '这项编排正在执行或提交重试，请等待当前操作完成。' })
      await this.prepareArrangementRetry(task, plan, nodeId, inputReply)
    }
    finally { this.arrangementRetries.delete(task.id) }
  }

  private async prepareArrangementRetry(
    task: NonNullable<Awaited<ReturnType<TaskManager['getTask']>>>,
    plan: NonNullable<Awaited<ReturnType<WorkPlanStorePort['get']>>>,
    nodeId?: string,
    inputReply?: ArrangementInputReply,
  ): Promise<void> {
    const scope = this.taskManager.getCurrentUserScope()
    if (!scope || !this.arrangementCheckpointStore) throw new Error('Arrangement checkpoint storage is unavailable.')
    const checkpoint = await this.arrangementCheckpointStore.get(scope, task.id)
    if (!checkpoint) throw new Error('Arrangement has no recoverable checkpoint.')
    if (checkpoint.planHash !== plan.planHash) throw new AppError('INVALID_STATE', { message: '编排计划与恢复进度不一致，无法重试。' })
    if (checkpoint.state.status === 'stopped' || checkpoint.state.status === 'completed') throw new AppError('INVALID_STATE', { message: '这项编排已终止或完成，不能重试。' })
    let nextState: ArrangementExecutionState
    if (checkpoint.state.nodes.some(node => node.status === 'waiting-employee' && (!nodeId || node.nodeId === nodeId))) {
      nextState = checkpoint.state
      for (const node of checkpoint.state.nodes.filter(node => node.status === 'waiting-employee' && (!nodeId || node.nodeId === nodeId))) {
        nextState = retryArrangementEmployeeReplacement(nextState, plan.nodes, node.nodeId)
      }
      if (nextState === checkpoint.state) throw new AppError('INVALID_STATE', { feedback: { reason: 'replacement-state-changed' } })
    } else if (checkpoint.state.status === 'waiting-user' || checkpoint.state.status === 'waiting-employee' || checkpoint.state.status === 'failed') {
      nextState = retryArrangementNode(checkpoint.state, plan.nodes, nodeId, inputReply)
      if (nextState === checkpoint.state) throw new AppError('INVALID_STATE', { feedback: { reason: inputReply ? 'reply-question-changed' : 'no-retryable-node' } })
    } else {
      // A failed admission/write can leave an inactive checkpoint with its pre-execution status.
      const stale = !checkpoint.activeRunId &&
        (task.status === TaskStatus.FAILED || task.status === TaskStatus.INTERRUPTED) &&
        (checkpoint.state.status === 'running' || checkpoint.state.status === 'queued')
      const interrupted = stale ? interruptArrangement(checkpoint.state, 'runtime-error') : checkpoint.state
      if (interrupted.status !== 'interrupted' || (nodeId && !interrupted.nodes.some(node =>
        node.nodeId === nodeId && (node.status === 'interrupted' || node.status === 'ready')))) {
        throw new AppError('INVALID_STATE', { message: '当前编排状态不支持重试。' })
      }
      nextState = resumeArrangement(interrupted)
    }
    // Authorization must not consume the failed checkpoint before admission.
    const primary = plan.nodes[0]
    if (!primary) throw new Error('Arrangement plan has no executable nodes.')
    try {
      await this.saveArrangementCheckpoint(scope, task.id, checkpoint.planHash, null, nextState)
      if (task.status !== TaskStatus.PENDING) await this.taskManager.updateTaskStatus(task.id, TaskStatus.PENDING)
      await this.executeTask(task.id, { conversation: false })
    } catch (error) {
      const current = await this.taskManager.getTask(task.id)
      const latestCheckpoint = await this.arrangementCheckpointStore.get(scope, task.id)
      if (current && !current.activeRunId && latestCheckpoint?.state.status !== 'stopped' &&
        !latestCheckpoint?.state.nodes.some(node => node.status === 'waiting-employee') &&
        this.taskManager.getCurrentUserScope()?.memberId === scope.memberId && this.taskManager.getCurrentUserScope()?.enterpriseId === scope.enterpriseId) {
        await this.arrangementCheckpointStore.save(scope, checkpoint)
        await this.taskManager.updateTaskStatus(task.id, task.status, task.error ?? undefined)
      }
      throw error
    }
  }

  private async saveArrangementCheckpoint(
    scope: NonNullable<ReturnType<TaskManager['getCurrentUserScope']>>,
    taskId: string,
    planHash: string,
    activeRunId: string | null,
    state: ArrangementExecutionState,
    lastRunId?: string,
  ): Promise<void> {
    if (!this.arrangementCheckpointStore) throw new Error('Arrangement checkpoint storage is unavailable.')
    await this.arrangementCheckpointStore.save(scope, {
      version: 1, taskId, owner: { ...scope }, planHash, activeRunId,
      ...(lastRunId ? { lastRunId } : {}),
      state: structuredClone(state), updatedAt: Date.now(),
    })
  }

  async pauseTask(taskId: string): Promise<void> {
    this.arrangementPreparations.get(taskId)?.abort()
    const activeArrangement = this.activeArrangements.get(taskId)
    if (activeArrangement) {
      activeArrangement.control = 'pause'
      this.denyTaskApprovals(taskId, activeArrangement.runId)
      await activeArrangement.executor.abort()
      await activeArrangement.completion
      return
    }
    const active = this.workers.active(taskId)
    if (!active) {
      this.removeQueuedTask(taskId)
      await Promise.all([this.media?.stopTask(taskId), this.video?.stopTask(taskId), this.conversationExecutor.closeBrowser(taskId)])
      const task = await this.taskManager.getTask(taskId)
      if (task?.status === TaskStatus.PENDING && task.activeRunId) {
        await this.taskManager.pauseTask(taskId)
        await this.taskManager.clearTaskRun(taskId, task.activeRunId)
        this.reportMonitorFinished({ taskId, runId: task.activeRunId, status: 'PAUSED', completedAt: Date.now() })
      }
      return
    }
    active.control = 'pause'
    active.abortController?.abort()
    this.approvals.denyRun(active.runId)
    await Promise.all([active.worker.abort(), this.media?.stopTask(taskId), this.video?.stopTask(taskId), this.conversationExecutor.closeBrowser(taskId)])
    await active.completion
  }

  async interruptConversation(taskId: string, expectedRunId: string, mode: 'steer' | 'discard' = 'steer'): Promise<void> {
    const abortActive = async (active: NonNullable<ReturnType<WorkerRegistry['active']>>) => {
      active.control = mode === 'discard' ? 'discard-interrupt' : 'priority-interrupt'
      active.abortController?.abort()
      this.approvals.denyRun(active.runId)
      await Promise.all([active.worker.abort(), this.media?.stopTask(taskId), this.video?.stopTask(taskId), this.conversationExecutor.closeBrowser(taskId)])
      await active.completion
      if (this.startingRuns.get(taskId) === expectedRunId) this.startingRuns.delete(taskId)
      this.clearPendingFileTools(taskId, expectedRunId)
    }
    const active = this.workers.active(taskId)
    if (active && active.runId === expectedRunId) {
      await abortActive(active)
      return
    }
    if (this.admission.take(expectedRunId)) {
      if (this.startingRuns.get(taskId) === expectedRunId) this.startingRuns.delete(taskId)
      const task = await this.taskManager.getTask(taskId)
      if (task?.activeRunId === expectedRunId) {
        await this.taskManager.settleTaskRun(taskId, expectedRunId, TaskStatus.INTERRUPTED)
      }
      return
    }
    const deadline = Date.now() + 2_000
    while (this.startingRuns.get(taskId) === expectedRunId && Date.now() < deadline) {
      const started = this.workers.active(taskId)
      if (started && started.runId === expectedRunId) {
        await abortActive(started)
        return
      }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  async cancelTask(taskId: string, reason?: string): Promise<void> {
    const owner = this.taskManager.getCurrentUserScope()
    const stoppingJobs = owner ? this.scriptJobs?.stopWork(owner, taskId) : undefined
    try { await this.cancelTaskRun(taskId, reason) } finally { await stoppingJobs }
  }

  private async cancelTaskRun(taskId: string, reason?: string): Promise<void> {
    this.arrangementPreparations.get(taskId)?.abort()
    const stopReason = redactText(reason?.trim() || '用户终止了这项工作')
    const activeArrangement = this.activeArrangements.get(taskId)
    if (activeArrangement) {
      activeArrangement.control = 'cancel'
      activeArrangement.controlReason = stopReason
      await this.enqueueEvent({
        taskId,
        runId: activeArrangement.runId,
        subscriptionId: activeArrangement.subscriptionId,
        sequence: 0,
        type: 'cancel_requested',
        occurredAt: Date.now(),
        data: null,
      })
      this.denyTaskApprovals(taskId, activeArrangement.runId)
      await activeArrangement.executor.abort()
      await activeArrangement.completion
      return
    }
    const active = this.workers.active(taskId)
    if (!active) {
      this.removeQueuedTask(taskId)
      await Promise.all([this.media?.stopTask(taskId), this.video?.stopTask(taskId), this.conversationExecutor.closeBrowser(taskId)])
      const task = await this.taskManager.getTask(taskId)
      if (task?.activeRunId && task.status !== TaskStatus.COMPLETED && task.status !== TaskStatus.FAILED) {
        await this.taskManager.settleTaskRun(taskId, task.activeRunId, TaskStatus.PAUSED, stopReason)
        this.reportMonitorFinished({ taskId, runId: task.activeRunId, status: 'CANCELLED', error: stopReason, completedAt: Date.now() })
        await this.taskManager.addTaskLog(taskId, `工作已终止：${stopReason}`, 'warning')
      } else if (task?.status === TaskStatus.PENDING) {
        await this.taskManager.updateTaskStatus(taskId, TaskStatus.PAUSED, stopReason)
      }
      return
    }
    active.control = 'cancel'
    active.controlReason = stopReason
    active.abortController?.abort()
    const closingBrowser = this.conversationExecutor.closeBrowser(taskId)
    await this.enqueueEvent({
      taskId,
      runId: active.runId,
      subscriptionId: active.subscriptionId,
      sequence: 0,
      type: 'cancel_requested',
      occurredAt: Date.now(),
      data: null,
    })
    this.approvals.denyRun(active.runId)
    await Promise.all([active.worker.abort(), this.media?.stopTask(taskId), this.video?.stopTask(taskId), closingBrowser])
    await active.completion
  }

  async stopAll(): Promise<void> {
    const closingBrowsers = this.conversationExecutor.closeBrowsers()
    const stoppingJobs = this.scriptJobs?.stopAll()
    for (const controller of this.arrangementPreparations.values()) controller.abort()
    if (this.lifecycleAuditTimer) clearInterval(this.lifecycleAuditTimer)
    this.lifecycleAuditTimer = null
    this.approvals.denyAll()
    const arrangementStops = Array.from(this.activeArrangements.values()).map(async activeArrangement => {
      activeArrangement.control = 'interrupt'
      await this.enqueueEvent({
        taskId: activeArrangement.taskId,
        runId: activeArrangement.runId,
        subscriptionId: activeArrangement.subscriptionId,
        sequence: 0,
        type: 'shutdown_requested',
        occurredAt: Date.now(),
        data: null,
      })
      await activeArrangement.executor.abort({ preserveDeferredDownloads: true })
      await activeArrangement.completion
    })
    await Promise.all([Promise.all(arrangementStops), Promise.all(this.workers.list().map(async active => {
      active.control = 'interrupt'
      active.abortController?.abort()
      await this.enqueueEvent({
        taskId: active.taskId,
        runId: active.runId,
        subscriptionId: active.subscriptionId,
        sequence: 0,
        type: 'shutdown_requested',
        occurredAt: Date.now(),
        data: null,
      })
      await Promise.all([active.worker.abort(), this.media?.stopTask(active.taskId, { preserveDeferredDownloads: true }), this.video?.stopTask(active.taskId)])
      await active.completion
    }))])
    await Promise.all([closingBrowsers, stoppingJobs])
    await this.conversationExecutor.disposeSessions()
  }

  resumeScriptJobs(): void { this.scriptJobs?.enable() }

  async scriptJobView() { return await this.scriptJobs?.view() ?? [] }

  hasActiveScriptJobs(): boolean { return this.scriptJobs?.hasActiveBackground() ?? false }

  async controlScriptJob(taskId: string, jobId: string, action: 'promote' | 'stop'): Promise<boolean> {
    const jobs = await this.scriptJobs?.forWork(taskId)
    return jobs ? action === 'promote' ? jobs.promote(jobId) : jobs.cancel(jobId) : false
  }

  async stopScriptJobs(taskId: string, scope: import('../data/scope-path').TaskOwnerScope): Promise<void> {
    if (!this.scriptJobs) return
    await this.scriptJobs.stopWork(scope, taskId)
    if ((await this.scriptJobs.view()).some(job => job.taskId === taskId && job.state === 'unknown')) {
      throw new AppError('INVALID_STATE', { feedback: { reason: 'scripts-stop-unconfirmed' } })
    }
  }

  releaseTaskResources(taskId: string, scope: import('../data/scope-path').TaskOwnerScope): Promise<void> {
    return this.conversationExecutor.releaseTaskResources(taskId, scope)
  }

  respondToApproval(response: { requestId: string; approved: boolean; reason?: string }): boolean {
    return this.approvals.respond(response)
  }

  requestTaskToolApproval(request: Omit<ToolAuthorizationRequest, 'requestId' | 'timestamp'>, detection?: BrowserHandoffDetection,
    signal?: AbortSignal): Promise<boolean> {
    return this.approvals.requestTaskTool(request, detection, false, undefined, signal, 'discussion')
  }

  pendingApproval(requestId: string): ToolAuthorizationRequest | undefined {
    return this.approvals.getPending(requestId)
  }

  readonly requestMediaApproval = (input: Omit<ToolAuthorizationRequest, 'requestId' | 'timestamp'>, signal?: AbortSignal): Promise<boolean> => {
    return this.approvals.request(input, undefined, signal)
  }

  readonly requestMediaApprovalDecision = (input: Omit<ToolAuthorizationRequest, 'requestId' | 'timestamp'>, signal: AbortSignal) =>
    this.approvals.requestDecision(input, undefined, signal)

  private denyTaskApprovals(taskId: string, runId: string): void {
    this.approvals.denyRun(runId)
    for (const [nodeRunId, node] of this.nodeParticipations) {
      if (node.taskId === taskId && node.parentRunId === runId) this.approvals.denyRun(nodeRunId)
    }
  }

  private enqueueEvent(event: TaskExecutionEvent): Promise<void> {
    return this.events.enqueue(event)
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      this.pumpRequested = true
      return
    }
    this.pumping = true
    try {
      do {
        this.pumpRequested = false
        for (const snapshot of this.admission.snapshot()) {
          const queued = this.admission.find(snapshot.runId)
          if (!queued) continue
          const task = await this.taskManager.getTask(queued.taskId)
          if (!task || task.activeRunId !== queued.runId) {
            if (this.admission.take(queued.runId)) {
              log.warn('dropped queued run', {
                taskId: queued.taskId,
                runId: queued.runId,
                reason: task ? 'run_no_longer_admitted' : 'task_missing',
              })
            }
            continue
          }
          if (queued.signal?.aborted) {
            if (!this.admission.take(queued.runId)) continue
            await this.taskManager.settleTaskRun(queued.taskId, queued.runId, TaskStatus.INTERRUPTED)
            await this.conversationSettled(queued, task)
            continue
          }
          if (!queued.wechatBinding && !queued.arrangement?.scheduledOrigin?.execution && !this.resolveEmployee(queued.subscriptionId)) {
            if (!this.admission.take(queued.runId)) continue
            log.warn('dropped queued run', {
              taskId: queued.taskId,
              runId: queued.runId,
              reason: 'employee_unavailable',
            })
            const error = runtimeFeedback(new Error('Selected employee is unavailable.')).message
            await cleanupRun(queued.taskId, queued.runId, [['reject-admission', () =>
              this.taskManager.settleTaskRun(queued.taskId, queued.runId, TaskStatus.FAILED, error)]])
            this.reportMonitorFinished({ taskId: queued.taskId, runId: queued.runId, status: 'FAILED', error, completedAt: Date.now() })
            const owner = this.taskManager.getCurrentUserScope()
            if (owner) this.notifyRunFailure(runtimeFailureEvent({ taskId: queued.taskId, runId: queued.runId, subscriptionId: queued.subscriptionId, owner }, new Error(error)))
            await this.conversationSettled(queued, task)
            continue
          }
          const releaseWorkspace = this.locks.acquire(queued.runId, queued.wechatBinding?.workspace?.path ?? task.workDir)
          if (!releaseWorkspace) continue
          if (!this.admission.take(queued.runId)) {
            releaseWorkspace()
            continue
          }
          this.startingRuns.set(queued.taskId, queued.runId)
          void this.startRun(queued, task, releaseWorkspace)
        }
      } while (this.pumpRequested)
    } catch (error) {
      log.warn('task queue pump failed', { cause: redactText(error instanceof Error ? error.message : String(error)) })
    } finally {
      this.pumping = false
    }
  }

  private async startRun(
    queued: QueuedTaskRun,
    task: NonNullable<Awaited<ReturnType<TaskManager['getTask']>>>,
    releaseWorkspace: () => void,
  ): Promise<void> {
    try {
      if (queued.arrangement && queued.arrangement.mode !== 'conversation' && !task.wechatOrigin) {
        await this.startArrangementRun(queued, task, releaseWorkspace)
        return
      }
      if (!queued.employee) throw new AppError('INVALID_STATE')
      await this.conversationExecutor.execute({ ...queued, employee: queued.employee }, task, releaseWorkspace)
    } catch (error) {
      log.warn('task run escaped its executor', { taskId: queued.taskId, runId: queued.runId,
        cause: redactText(error instanceof Error ? error.message : String(error)) })
    } finally {
      if (this.startingRuns.get(queued.taskId) === queued.runId) this.startingRuns.delete(queued.taskId)
      this.clearPendingFileTools(queued.taskId, queued.runId)
      await this.conversationSettled(queued, task)
    }
  }

  private async conversationSettled(queued: QueuedTaskRun, task: NonNullable<Awaited<ReturnType<TaskManager['getTask']>>>): Promise<void> {
    if (!queued.conversation) return
    const owner = { memberId: task.ownerId, enterpriseId: task.ownerEnterpriseId }
    if (task.wechatOrigin) await this.onConversationSettled?.(queued.taskId, queued.runId, owner, true)
    else await this.onConversationSettled?.(queued.taskId, queued.runId, owner)
      .catch(error => log.warn('conversation queue settlement failed', { taskId: queued.taskId, error }))
  }

  private async startArrangementRun(
    queued: QueuedTaskRun,
    task: NonNullable<Awaited<ReturnType<TaskManager['getTask']>>>,
    releaseWorkspace: () => void,
  ): Promise<void> {
    const plan = queued.arrangement
    if (!plan) {
      releaseWorkspace()
      return
    }
    const taskId = queued.taskId
    const runId = queued.runId
    const scope = this.taskManager.getCurrentUserScope()
    const completion = createRunCompletion()
    let parentCreated = false
    let arrangement: ArrangementExecutor | null = null
    try {
      const grant = queued.scheduledNativeAdmission
      const backends = this.scheduledScriptBackends
      const origin = plan.scheduledOrigin
      const interactiveScripts = (this.conversationPythonBackend || this.conversationPowerShellBackend) && !origin && !task.scheduledOrigin && !task.wechatOrigin &&
        scope && plan.owner.memberId === scope.memberId && plan.owner.enterpriseId === scope.enterpriseId ? {
          python: this.conversationPythonBackend,
          powershell: this.conversationPowerShellBackend,
          assertCurrent: this.taskManager.captureCurrentScopeAssertion(),
        } : undefined
      const scheduledScripts = backends && origin && !origin.localOnly && grant && grant.taskId === taskId && grant.planHash === plan.planHash &&
        plan.planHash.startsWith(`${origin.occurrenceId}:`) && task.scheduledOrigin?.occurrenceId === origin.occurrenceId &&
        task.scheduledOrigin.definitionId === origin.definitionId && scope?.memberId === grant.owner.memberId && scope.enterpriseId === grant.owner.enterpriseId &&
        plan.owner.memberId === scope.memberId && plan.owner.enterpriseId === scope.enterpriseId ? {
          ...backends,
          assertCurrent: this.taskManager.captureCurrentScopeAssertion(),
          invalidate: (error: Error) => { this.scheduledScriptFailure ??= error },
        } : undefined
      if (scheduledScripts) {
        const assertOwner = scheduledScripts.assertCurrent
        scheduledScripts.assertCurrent = () => {
          assertOwner()
          if (this.scheduledScriptFailure) throw this.scheduledScriptFailure
        }
      }
      if (scope && this.taskRunStore) {
        const modelId = queued.employee?.modelId ?? 'local'
        await this.taskRunStore.create(scope, {
          taskId,
          runId,
          subscriptionId: queued.subscriptionId,
          modelId,
          runtimeKey: `${queued.subscriptionId}:${modelId}`,
          workspaceDir: task.workDir ?? this.getTaskWorkspaceRoot(),
          prompt: plan.goal,
          executionKind: 'arrangement',
          ...(queued.knowledge ? { knowledge: queued.knowledge } : {}),
        })
        parentCreated = true
      }
      const scheduledTools = scope && origin
        ? this.scheduledOperations?.bind(scope, origin, taskId, plan.planHash) : undefined
      const savedCatalog = scheduledTools && !origin?.localOnly ? origin?.connectorCatalog : undefined
      const catalog = scope && savedCatalog ? (await this.scheduledConnectorTools?.(scope, savedCatalog) ?? savedCatalog) : undefined
      const connectorEntries = new Map(catalog?.connectors.filter(entry => entry.authorization).map(entry => [entry.id, entry]))
      const runBindings = new Map<ScheduledConnectorEntry['id'], Promise<ConnectorBinding>>()
      const wechatOutbound = scope && this.wechatOutbound && scheduledTools
        ? this.wechatOutbound(scope, queued.signal) : undefined
      arrangement = new ArrangementExecutor({
        browserWorkspace: this.browserWorkspace,
        scheduledScripts,
        interactiveScripts,
        remainingScheduledTime: queued.remainingScheduledTime,
        fullFileAccess: queued.fullFileAccess,
        scheduledTools,
        wechatOutbound,
        resolveConnectorBindingFor: catalog && scope && this.scheduledConnectorBinding ? (id, signal) => {
          const entry = connectorEntries.get(id)
          if (!entry) return Promise.reject(new ScheduledConnectorError('authorization-changed'))
          const cached = runBindings.get(id)
          if (cached) return cached
          const bounded = AbortSignal.any([AbortSignal.timeout(SCHEDULED_CONNECTOR_PREPARE_MS), ...(queued.signal ? [queued.signal] : []), ...(signal ? [signal] : [])])
          const pending = this.scheduledConnectorBinding!(scope, entry, bounded).then(binding => {
            bounded.throwIfAborted()
            return binding
          }).catch(error => { if (runBindings.get(id) === pending) runBindings.delete(id); throw error })
          runBindings.set(id, pending)
          return pending
        } : undefined,
        scheduledConnectorCatalog: catalog,
        createModelTrace: this.createModelTrace,
        scope,
        taskManager: this.taskManager,
        taskRunStore: this.taskRunStore,
        checkpointStore: this.arrangementCheckpointStore,
        createWorker: this.createWorker,
        getRefreshToken: this.getRefreshToken,
        onAuthenticationRequired: this.onAuthenticationRequired,
        onApprovalRequest: (request, detection) => {
          if (!plan.scheduledOrigin) return this.approvals.requestTaskTool(request, detection)
          return Promise.resolve(false)
        },
        onEvent: event => this.enqueueEvent(event),
        beforeNodeCompletion: this.beforeNodeCompletion,
        authorizeEmployee: (subscriptionId, modelId) => plan.scheduledOrigin?.execution === 'general'
          ? this.authorizeScheduledModel(modelId ?? '', subscriptionId)
          : plan.scheduledOrigin
          ? this.authorizeScheduledEmployee(subscriptionId, modelId ?? '')
          : this.authorizeEmployee(subscriptionId, modelId),
        workspaceRoot: task.workDir ?? this.getTaskWorkspaceRoot(),
        arrangementSubscriptionId: queued.subscriptionId,
        media: this.media,
        video: this.video,
        arrangementMedia: this.arrangementMedia,
        arrangementDiagnostics: this.arrangementDiagnostics,
        knowledgeSearch: this.knowledgeSearch,
        attachmentInputs: this.attachmentInputs,
        workspaceXlsx: origin ? this.workspaceXlsx : undefined,
        convertSpreadsheet: origin ? this.convertSpreadsheet : undefined,
        findReplacement: plan.scheduledOrigin?.execution ? undefined : this.findEmployeeReplacement,
        replacePlanEmployee: (taskId, nodeId, subscriptionId) => this.arrangementPlanWrites.run(taskId, async () => {
          const owner = scope
          const currentScope = this.taskManager.getCurrentUserScope()
          if (currentScope?.memberId !== owner?.memberId || currentScope?.enterpriseId !== owner?.enterpriseId) throw new AppError('AUTH_REQUIRED')
          const currentPlan = owner && this.workPlanStore ? await this.workPlanStore.get(owner, taskId) : null
          if (!owner || !currentPlan || currentPlan.planHash !== plan.planHash || !currentPlan.nodes.some(node => node.id === nodeId)) throw new AppError('INVALID_STATE', { message: '替代员工无法绑定到原编排节点。' })
          await this.workPlanStore!.save(owner, { ...currentPlan, nodes: currentPlan.nodes.map(node => node.id === nodeId ? { ...node, subscriptionId } : node) })
        }),
      })
      this.activeArrangements.set(taskId, {
        taskId,
        runId,
        subscriptionId: queued.subscriptionId,
        executor: arrangement,
        completion: completion.promise,
        releaseWorkspace,
        control: 'none',
      })
      await this.taskManager.updateTaskStatus(taskId, TaskStatus.RUNNING)
      this.reportMonitorStarted({ taskId, runId, startedAt: Date.now() })
      let result = await arrangement.execute(plan, taskId, runId)
      // Tool outcomes belong to the execution log. Only diagnose an already failed run.
      if (origin && result.status === 'failed') {
        const issue = await scheduledTools?.issue()
        if (issue?.outcomeUncertain) {
          result = { ...result, status: 'interrupted', error: issue.message }
        }
      }
      await this.events.drain(taskId)
      if (scope && this.arrangementCheckpointStore) await this.saveArrangementCheckpoint(scope, taskId, plan.planHash, null, result.state, runId)
      const arrangementOutput = this.arrangementOutput(plan, result.state)
      if (arrangementOutput) this.reportMonitorOutput({ taskId, runId, content: arrangementOutput, completeness: result.status === 'completed' ? 'complete' : 'partial' })
      const activeArrangement = this.activeArrangements.get(taskId)
      const control = activeArrangement?.runId === runId ? activeArrangement.control : 'none'
      const error = control === 'cancel' ? activeArrangement?.controlReason : result.error
      const outcome = control === 'cancel'
        ? 'cancelled'
        : control === 'interrupt'
          ? 'interrupted'
          : control === 'pause' || control === 'stop'
            ? 'stopped'
            : result.status === 'completed'
              ? 'completed'
              : result.status === 'interrupted'
                ? 'interrupted'
                : result.status === 'stopped' || result.status === 'waiting-user' || result.status === 'waiting-employee'
                  ? 'stopped'
                  : 'failed'
      if (parentCreated && scope && this.taskRunStore) {
        await this.taskRunStore.finish(scope, taskId, runId, outcome, error)
      }
      if (activeArrangement?.runId === runId) {
        const status = control === 'cancel'
          ? TaskStatus.PAUSED
          : control === 'interrupt'
            ? TaskStatus.INTERRUPTED
            : control === 'pause' || control === 'stop'
              ? TaskStatus.PAUSED
              : result.status === 'interrupted'
                ? TaskStatus.INTERRUPTED
                : result.status === 'stopped' || result.status === 'waiting-user' || result.status === 'waiting-employee'
                  ? TaskStatus.PAUSED
                  : result.status === 'completed'
                    ? TaskStatus.COMPLETED
                    : TaskStatus.FAILED
        await this.taskManager.settleTaskRun(taskId, runId, status, error)
        if (control === 'none' && error && scope && (outcome === 'failed' || result.state.nodes.some(node => node.status === 'failed'))) {
          this.notifyRunFailure(runtimeFailureEvent({ taskId, runId, subscriptionId: queued.subscriptionId, owner: scope }, new Error(error)))
        }
        this.reportMonitorFinished({ taskId, runId, status: outcome === 'cancelled' ? 'CANCELLED' : outcome === 'completed' ? 'COMPLETED' : outcome === 'failed' ? 'FAILED' : outcome === 'interrupted' ? 'INTERRUPTED' : 'PAUSED', error, completedAt: Date.now() })
      }
    } catch (error) {
      log.error('arrangement run failed', { taskId, runId, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) })
      const message = runtimeFeedback(error).message
      if (scope && this.arrangementCheckpointStore) {
        try {
          const checkpoint = await this.arrangementCheckpointStore.get(scope, taskId)
          if (checkpoint?.planHash === plan.planHash && (!checkpoint.activeRunId || checkpoint.activeRunId === runId)
            && (checkpoint.state.status === 'running' || checkpoint.state.status === 'queued')) {
            await this.saveArrangementCheckpoint(scope, taskId, plan.planHash, null,
              interruptArrangement(checkpoint.state, 'runtime-error'))
          }
        } catch (persistenceError) {
          log.warn('failed to persist arrangement interruption', { taskId, runId,
            cause: redactText(persistenceError instanceof Error ? persistenceError.message : String(persistenceError)) })
        }
      }
      await cleanupRun(taskId, runId, [['settle-failure', async () => {
        let status: typeof TaskStatus[keyof typeof TaskStatus] = TaskStatus.FAILED
        if (parentCreated && scope && this.taskRunStore) {
          await cleanupRun(taskId, runId, [['run-finish', () => this.taskRunStore!.finish(scope, taskId, runId, 'failed', message)]])
          const persisted = await this.taskRunStore.get(scope, taskId, runId).catch(() => null)
          if (persisted && persisted.outcome !== 'running') {
            status = persisted.outcome === 'completed' ? TaskStatus.COMPLETED
              : persisted.outcome === 'interrupted' ? TaskStatus.INTERRUPTED
                : persisted.outcome === 'stopped' || persisted.outcome === 'cancelled' ? TaskStatus.PAUSED : TaskStatus.FAILED
          }
        }
        await this.taskManager.settleTaskRun(taskId, runId, status, status === TaskStatus.FAILED ? message : undefined)
        const active = this.activeArrangements.get(taskId)
        if (status === TaskStatus.FAILED && active?.runId === runId && active.control === 'none' && scope) {
          this.notifyRunFailure(runtimeFailureEvent({ taskId, runId, subscriptionId: queued.subscriptionId, owner: scope }, new Error(message)))
        }
        this.reportMonitorFinished({ taskId, runId, status: status === TaskStatus.COMPLETED ? 'COMPLETED'
          : status === TaskStatus.INTERRUPTED ? 'INTERRUPTED' : status === TaskStatus.PAUSED ? 'PAUSED' : 'FAILED',
        error: status === TaskStatus.FAILED ? message : undefined, completedAt: Date.now() })
      }]])
    } finally {
      await cleanupRun(taskId, runId, [
        ['events', () => this.events.forgetRun(runId)],
        ['approvals', () => this.pendingArrangementApprovals.delete(runId)],
        ['nodes', () => {
          for (const [nodeRunId, node] of this.nodeParticipations) {
            if (node.taskId === taskId && node.parentRunId === runId) this.nodeParticipations.delete(nodeRunId)
          }
        }],
        ['registry', () => { if (this.activeArrangements.get(taskId)?.runId === runId) this.activeArrangements.delete(taskId) }],
        ['workspace', releaseWorkspace],
        ['completion', () => completion.settle()],
        ['queue', () => this.pump()],
      ])
    }
  }

  private async handleWorkerEvent(event: TaskExecutionEvent): Promise<void> {
    const active = this.workers.active(event.taskId)
    const arrangement = this.activeArrangements.get(event.taskId)
    if (active && active.runId !== event.runId) return
    if (!active && !arrangement) return

    const scope = this.taskManager.getCurrentUserScope()
    if (!active && arrangement && event.runId !== arrangement.runId) {
      const nodeRun = scope && this.taskRunStore
        ? await this.taskRunStore.get(scope, event.taskId, event.runId)
        : null
      if (!nodeRun && this.nodeParticipations.get(event.runId)?.parentRunId !== arrangement.runId) return
    }
    const safeEvent = sanitizeRuntimeErrorEvent(event)
    if (safeEvent !== event) log.debug('model runtime diagnostic', { taskId: event.taskId, runId: event.runId, type: event.type, data: event.data })
    event = safeEvent
    const persistedEvent = scope && this.taskRunStore
      ? await this.taskRunStore.events.appendEvent(scope, event)
      : event

    if (arrangement && event.runId === arrangement.runId && ['arrangement_node_started', 'arrangement_node_completed', 'arrangement_node_failed'].includes(event.type)) {
      const data = event.data as Record<string, unknown> | null
      if (data) {
        const startedAt = typeof data.startedAt === 'string' && !Number.isNaN(Date.parse(data.startedAt))
        const parsed = startedAt ? monitorParticipationSchema.safeParse({ executionId: data.nodeRunId, subscriptionId: data.subscriptionId,
          nodeId: data.nodeId, title: data.title, modelId: data.modelId, status: data.status,
          startedAt: data.startedAt, completedAt: data.completedAt }) : null
        if (parsed?.success) {
          const participation = { ...parsed.data }
          if (participation.status === 'PAUSED' && (arrangement.control === 'cancel' || arrangement.control === 'stop')) participation.status = 'CANCELLED'
          this.nodeParticipations.set(participation.executionId, { taskId: event.taskId, parentRunId: arrangement.runId, participation })
          this.reportMonitorParticipation(persistedEvent, participation)
          if (event.type === 'arrangement_node_started' && typeof data.prompt === 'string') {
            this.reportMonitorInput({ taskId: event.taskId, runId: arrangement.runId, content: data.prompt, participation, occurredAt: event.occurredAt })
          }
          if (event.type !== 'arrangement_node_started' && typeof data.output === 'string') {
            this.reportMonitorOutput({ taskId: event.taskId, runId: arrangement.runId, content: data.output, participation, occurredAt: event.occurredAt })
          }
        }
      }
    }

    this.events.applyResponseEvent(persistedEvent)

    if (event.type === 'approval_requested' || event.type === 'approval_resolved') {
      const node = this.nodeParticipations.get(event.runId)
      if (node && node.parentRunId === arrangement?.runId) {
        const data = event.data as { requestId?: unknown } | null
        const requestId = typeof data?.requestId === 'string' && data.requestId.length > 0
          ? data.requestId
          : event.runId
        const pending = this.pendingArrangementApprovals.get(node.parentRunId) ?? new Set<string>()
        const wasWaiting = pending.size > 0
        if (event.type === 'approval_requested') pending.add(requestId)
        else pending.delete(requestId)
        const isWaiting = pending.size > 0
        if (isWaiting) this.pendingArrangementApprovals.set(node.parentRunId, pending)
        else this.pendingArrangementApprovals.delete(node.parentRunId)
        await this.taskManager.updateTaskStatus(event.taskId, isWaiting ? TaskStatus.WAITING_APPROVAL : TaskStatus.RUNNING)
        if (wasWaiting !== isWaiting) {
          this.reportMonitorParticipation({ ...persistedEvent, runId: node.parentRunId })
        }
      } else {
        await this.taskManager.updateTaskStatus(event.taskId,
          event.type === 'approval_requested' ? TaskStatus.WAITING_APPROVAL : TaskStatus.RUNNING)
      }
    } else if (event.type === 'tool_execution_start') {
      this.events.markResponseBoundary(persistedEvent.runId)
      const data = event.data as ToolExecutionData
      if (typeof data.toolId === 'string' && typeof data.toolName === 'string') {
        this.events.sideEffectStarted(event.runId, data.toolId, data.toolName, event.occurredAt)
        const filePath = isFileToolName(data.toolName) && data.usesManagedFileRegistration !== true ? filePathFromInput(data.input) : null
        if (filePath) {
          const pending = this.pendingFileTools.get(event.runId) ?? {
            taskId: event.taskId,
            parentRunId: this.activeArrangements.get(event.taskId)?.runId ?? event.runId,
            files: new Map<string, string>(),
          }
          pending.files.set(data.toolId, filePath)
          this.pendingFileTools.set(event.runId, pending)
        }
      }
      await this.taskManager.addTaskLog(event.taskId, `Executing tool: ${typeof data.toolName === 'string' ? data.toolName : 'unknown'}`)
    } else if (event.type === 'tool_execution_end') {
      const data = event.data as ToolExecutionData
      if (typeof data.toolId === 'string') this.events.sideEffectEnded(event.runId, data.toolId)
      const pending = this.pendingFileTools.get(event.runId)
      const filePath = typeof data.toolId === 'string' ? pending?.files.get(data.toolId) : undefined
      if (data.success === true && filePath) await this.taskManager.addTaskFile(event.taskId, filePath)
      if (typeof data.toolId === 'string') pending?.files.delete(data.toolId)
      if (pending?.files.size === 0) this.pendingFileTools.delete(event.runId)
      await this.taskManager.addTaskLog(event.taskId, `${data.success === false ? 'Tool failed' : 'Tool completed'}: ${typeof data.toolName === 'string' ? data.toolName : 'unknown'}`, data.success === false ? 'warning' : 'info')
    } else if (event.type === 'auto_retry_start') {
      await this.taskManager.addTaskLog(event.taskId, formatRuntimeRetryMessage({ ...selectRuntimeRetryData(event.data), historical: true }), 'warning')
    } else if (event.type === 'retry_budget_exhausted') {
      await this.taskManager.addTaskLog(event.taskId, '本轮自动重试达到上限，已停止执行。', 'error')
    }
    if (event.type === 'approval_requested' || event.type === 'approval_resolved') {
      const node = this.nodeParticipations.get(event.runId)
      if (node && node.parentRunId === arrangement?.runId) {
        this.reportMonitorParticipation({ ...persistedEvent, runId: node.parentRunId }, { ...node.participation,
          status: event.type === 'approval_requested' ? 'WAITING_APPROVAL' : 'RUNNING' })
      } else if (!arrangement) this.reportMonitorParticipation(persistedEvent)
    }
    const rendererEvent = (active && projectModelThinking(persistedEvent)) || persistedEvent
    if (shouldPushTaskEvent(rendererEvent)) this.onEvent(rendererEvent)
  }

  private reportMonitorQueued(input: MonitorTaskQueuedInput): void {
    void this.monitor.taskQueued({ ...input, protocolVersion: 2, queuedAt: Date.now(),
      participation: input.participation ?? (input.taskType === 'conversation' ? {
        executionId: input.runId, subscriptionId: input.subscriptionId, title: input.title, modelId: input.modelId,
      } : undefined) }).catch(() => {
      log.warn('client monitor queued report failed', { taskId: input.taskId, runId: input.runId })
    })
  }

  private reportMonitorParticipation(event: TaskExecutionEvent, participation?: MonitorParticipation): void {
    void this.monitor.taskEvent(event, participation).catch(() => {
      log.warn('client monitor participation report failed', { taskId: event.taskId, runId: event.runId })
    })
  }

  private arrangementOutput(plan: { nodes: readonly { id: string }[] }, state: ArrangementExecutionState): string | null {
    const outputs = plan.nodes
      .map(node => state.nodes.find(checkpoint => checkpoint.nodeId === node.id)?.output?.trim() ?? '')
      .filter(Boolean)
    return outputs.length > 0 ? outputs.join('\n\n') : null
  }

  private reportMonitorInput(input: MonitorTaskContentInput): void {
    void this.monitor.taskInput({ ...input, messageId: input.messageId ?? (input.participation?.nodeId
      ? `${input.runId}:${input.participation.executionId}:user_input` : `${input.runId}-user`) }).catch(() => {
      log.warn('client monitor input report failed', { taskId: input.taskId, runId: input.runId })
    })
  }

  private reportMonitorOutput(input: MonitorTaskContentInput): void {
    void this.monitor.taskOutput({ ...input, messageId: input.messageId ?? (input.participation?.nodeId
      ? `${input.runId}:${input.participation.executionId}:model_output` : `${input.runId}-assistant`) }).catch(() => {
      log.warn('client monitor output report failed', { taskId: input.taskId, runId: input.runId })
    })
  }

  private reportMonitorStarted(input: MonitorTaskStartedInput): void {
    void this.monitor.taskStarted(input).catch(() => {
      log.warn('client monitor started report failed', { taskId: input.taskId, runId: input.runId })
    })
  }

  private notifyRunFailure(event: TaskExecutionEvent): void {
    const notice = runtimeFailureNoticeSchema.safeParse(event.data)
    const scope = this.taskManager.getCurrentUserScope()
    if (!notice.success || !scope || notice.data.owner.memberId !== scope.memberId || notice.data.owner.enterpriseId !== scope.enterpriseId) return
    try { this.onEvent(event) } catch {
      log.warn('runtime failure notification could not be delivered', { taskId: event.taskId, runId: event.runId })
    }
  }

  private reportMonitorFinished(input: MonitorTaskFinishedInput): void {
    void this.monitor.taskFinished(input).catch(() => {
      log.warn('client monitor finished report failed', { taskId: input.taskId, runId: input.runId })
    })
  }

  private removeQueuedTask(taskId: string): string[] {
    const removed = this.admission.runIdsFor(taskId).filter(runId => this.admission.take(runId))
    if (removed.length > 0) {
      log.warn('dropped queued run', {
        taskId,
        runId: removed.join(','),
        reason: 'task_paused_or_cancelled',
      })
    }
    return removed
  }

  private clearPendingFileTools(taskId: string, parentRunId: string): void {
    for (const [runId, pending] of this.pendingFileTools) {
      if (pending.taskId === taskId && pending.parentRunId === parentRunId) this.pendingFileTools.delete(runId)
    }
  }

}
