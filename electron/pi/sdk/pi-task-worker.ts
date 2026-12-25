import type { TaskExecutionEvent, ToolAuthorizationRequest } from '../../../src/shared/types'
import { EmploymentTokenManager } from '../../common/platform/employment-token-manager'
import { MAX_RUN_AUTO_RETRIES } from './pi-agent-runtime'
import type { PiAgentRuntime, PiAgentSession, PiAgentSessionConfig } from './pi-agent-runtime'
import { PiCodingAgentAdapter } from './pi-coding-agent-adapter'
import { SharedPiSession } from './pi-shared-session'
import { logger } from '../../common/logger'
import type { ModelRequestKind, ModelRequestProgress } from '../../domain/model-request-progress'

const log = logger.child('pi-task-worker')

function isHandoffAbort(message: string | undefined): boolean {
  return message === 'Gateway retry cancelled.' || message === 'Request was aborted' || message === 'Agent run was aborted.'
}

export function createDefaultSharedPiSession(): SharedPiSession {
  return new SharedPiSession(new PiCodingAgentAdapter())
}

export interface PiTaskWorkerContext {
  resolveConnectorBinding?: () => Promise<import('../../domain/connectors').ConnectorBinding | undefined>
  wecomOnly?: 'single' | 'group'
  resolveConnectorBindingFor?: PiAgentSessionConfig['resolveConnectorBindingFor']
  scheduledConnectorCatalog?: PiAgentSessionConfig['scheduledConnectorCatalog']
  modelTrace?: PiAgentSessionConfig['modelTrace']
  taskTitle?: string
  tracePhase?: string
  conversationProgress?: boolean
  nodeTitle?: string
  taskId: string
  runId: string
  subscriptionId: string
  enterpriseId?: string
  modelId: string
  gatewayProtocol?: PiAgentSessionConfig['gatewayProtocol']
  gatewayProtocols?: PiAgentSessionConfig['gatewayProtocols']
  vision?: boolean | null
  gatewayUrl: string
  workspaceDir: string
  agentDir: string
  sessionDir: string
  resumeSessionFile?: string
  additionalSkillPaths?: string[]
  systemPrompt?: string
  useNativeSystemPrompt?: boolean
  disableSkills?: boolean
  modelRequestAwareness?: boolean
  transformSystemPrompt?: PiAgentSessionConfig['transformSystemPrompt']
  enableCommonTools?: PiAgentSessionConfig['enableCommonTools']
  mediaTools?: PiAgentSessionConfig['mediaTools']
  videoTools?: PiAgentSessionConfig['videoTools']
  conversationAttachments?: PiAgentSessionConfig['conversationAttachments']
  workspaceXlsx?: PiAgentSessionConfig['workspaceXlsx']
  convertSpreadsheet?: PiAgentSessionConfig['convertSpreadsheet']
  conversationSchedule?: PiAgentSessionConfig['conversationSchedule']
  conversationScheduleManagement?: PiAgentSessionConfig['conversationScheduleManagement']
  localMedia?: PiAgentSessionConfig['localMedia']
  browserArtifactTaskId?: PiAgentSessionConfig['browserArtifactTaskId']
  browserProfileScopeDir?: PiAgentSessionConfig['browserProfileScopeDir']
  browserWorkspace?: PiAgentSessionConfig['browserWorkspace']
  employeeProfile?: PiAgentSessionConfig['employeeProfile']
  fixedSystemPrompt?: string
  arrangementNodeId?: string
  toolPolicy?: PiAgentSessionConfig['toolPolicy']
  scheduledTextDeliverables?: PiAgentSessionConfig['scheduledTextDeliverables']
  scheduledConnectorDeliverables?: PiAgentSessionConfig['scheduledConnectorDeliverables']
  scheduledBrowserPaths?: PiAgentSessionConfig['scheduledBrowserPaths']
  registerWrittenFile?: PiAgentSessionConfig['registerWrittenFile']
  registerCloudDocument?: PiAgentSessionConfig['registerCloudDocument']
  beginNativeDelivery?: PiAgentSessionConfig['beginNativeDelivery']
  nativeExecutionFixture?: PiAgentSessionConfig['nativeExecutionFixture']
  executePython?: PiAgentSessionConfig['executePython']
  executePowerShell?: PiAgentSessionConfig['executePowerShell']
  scriptLifetime?: PiAgentSessionConfig['scriptLifetime']
  scriptTimeout?: PiAgentSessionConfig['scriptTimeout']
  scriptJobs?: PiAgentSessionConfig['scriptJobs']
  scriptPublication?: PiAgentSessionConfig['scriptPublication']
  summarizeScriptJob?: PiAgentSessionConfig['summarizeScriptJob']
  scriptSummary?: { jobId: string }
  pythonExportStateDir?: PiAgentSessionConfig['pythonExportStateDir']
  disableTools?: boolean
  jsonObjectResponse?: PiAgentSessionConfig['jsonObjectResponse']
  onPlanSubmission?: PiAgentSessionConfig['onPlanSubmission']
  scheduledPlanSubmission?: boolean
  disablePython?: boolean
  isolatedTextOnly?: PiAgentSessionConfig['isolatedTextOnly']
  isolatedImageInput?: PiAgentSessionConfig['isolatedImageInput']
  isolatedWorkspace?: PiAgentSessionConfig['isolatedWorkspace']
  assertToolCurrent?: PiAgentSessionConfig['assertToolCurrent']
  requireConnectorApproval?: PiAgentSessionConfig['requireConnectorApproval']
  sendWechatFile?: PiAgentSessionConfig['sendWechatFile']
  sendWechat?: PiAgentSessionConfig['sendWechat']
  mcpServers?: PiAgentSessionConfig['mcpServers']
  scheduledTools?: PiAgentSessionConfig['scheduledTools']
  /** Images injected into the first user prompt only; host-owned and already validated. */
  inputImages?: readonly { data: string; mimeType: string }[]
}

interface TokenManagerPort {
  initialize(subscriptionId: string): Promise<void>
  getValidToken(): Promise<string>
  stop(): void
}

export interface PiTaskWorkerOptions {
  context: PiTaskWorkerContext
  getRefreshToken: () => string
  onAuthenticationRequired: () => void
  onApprovalRequest: (request: Omit<ToolAuthorizationRequest, 'requestId' | 'timestamp'>, detection?: Parameters<PiAgentSessionConfig['authorizeTool']>[1]) => Promise<boolean>
  onEvent: (event: TaskExecutionEvent) => Promise<void> | void
  onSessionCreated?: (session: { sessionId: string; sessionFile: string | null }) => Promise<void> | void
  /** Runs only after a complete agent execution, never after individual tool turns. */
  onResponseSettled?: (response: { text: string; stopReason?: string }) => Promise<{ continueWith: string } | void>
  onModelRequest?: (kind: ModelRequestKind) => Promise<ModelRequestProgress>
  /** Host-owned media tracking can take over after a fully persisted successful tool batch. */
  shouldYieldAfterToolTurn?: (results?: readonly { toolName?: string }[]) => boolean
  runtime?: PiAgentRuntime
  sessionAdapter?: SharedPiSession
  createTokenManager?: () => TokenManagerPort
}

export class PiTaskWorker {
  private readonly context: PiTaskWorkerContext
  private readonly tokenManager: TokenManagerPort
  private readonly runtime: PiAgentRuntime
  private readonly onApprovalRequest: PiTaskWorkerOptions['onApprovalRequest']
  private readonly onEvent: PiTaskWorkerOptions['onEvent']
  private readonly onSessionCreated: PiTaskWorkerOptions['onSessionCreated']
  private readonly onResponseSettled: PiTaskWorkerOptions['onResponseSettled']
  private readonly onModelRequest: PiTaskWorkerOptions['onModelRequest']
  private readonly shouldYieldAfterToolTurn: PiTaskWorkerOptions['shouldYieldAfterToolTurn']
  private readonly sessionAdapter: SharedPiSession | null
  private turnCheckpoint: string | null = null
  private turnCheckpointCaptured = false
  private session: PiAgentSession | null = null
  private unsubscribe: (() => void) | null = null
  private active = false
  private cancelled = false
  private setupCleanup: Promise<void> | null = null
  private resolveCancellation!: () => void
  private readonly cancellation = new Promise<void>(resolve => { this.resolveCancellation = resolve })
  private sequence = 0
  private retryCount = 0
  private finalFailure: string | null = null
  private eventChain: Promise<void> = Promise.resolve()
  private settledResponse: { text: string; stopReason?: string } = { text: '' }

  constructor(options: PiTaskWorkerOptions) {
    this.context = options.context
    if (this.context.isolatedTextOnly && (options.sessionAdapter || this.context.resolveConnectorBinding ||
        this.context.resolveConnectorBindingFor || this.context.scheduledConnectorCatalog ||
        (this.context.inputImages?.length && (!this.context.isolatedImageInput || this.context.inputImages.length !== 1 || this.context.vision !== true)))) {
      throw new Error('Isolated text execution cannot use shared sessions, connectors or attachments.')
    }
    this.runtime = options.runtime ?? new PiCodingAgentAdapter()
    this.onApprovalRequest = options.onApprovalRequest
    this.onEvent = options.onEvent
    this.onSessionCreated = options.onSessionCreated
    this.onResponseSettled = options.onResponseSettled
    this.onModelRequest = options.onModelRequest
    this.shouldYieldAfterToolTurn = options.shouldYieldAfterToolTurn
    this.sessionAdapter = options.sessionAdapter ?? null
    this.tokenManager = options.createTokenManager?.() ?? new EmploymentTokenManager({
      getRefreshToken: options.getRefreshToken,
      onAuthenticationRequired: options.onAuthenticationRequired,
    })
  }

  async run(prompt: string): Promise<void> {
    if (this.active) throw new Error('Pi task worker is already active.')
    this.checkCancellation()
    this.active = true
    this.retryCount = 0
    this.finalFailure = null
    let stage = 'instance-token'
    const logContext = {
      taskId: this.context.taskId,
      runId: this.context.runId,
      subscriptionId: this.context.subscriptionId,
      modelId: this.context.modelId,
      nodeId: this.context.arrangementNodeId,
      taskTitle: this.context.taskTitle,
      nodeTitle: this.context.nodeTitle,
    }
    const runStartedAt = Date.now()
    log.info('run started', logContext)
    let session: PiAgentSession
    try {
      await this.duringSetup(this.tokenManager.initialize(this.context.subscriptionId).finally(() => {
        if (this.cancelled) this.tokenManager.stop()
      }))
      this.checkCancellation()
      stage = 'session-create'
      log.trace('creating runtime session', {
        runtime: this.runtime.constructor?.name ?? 'unknown',
      })
      const sessionConfig: PiAgentSessionConfig = {
        modelTrace: this.context.modelTrace,
        taskTitle: this.context.taskTitle,
        tracePhase: this.context.tracePhase,
        conversationProgress: this.context.conversationProgress,
        nodeTitle: this.context.nodeTitle,
        runId: this.context.runId,
        enterpriseId: this.context.enterpriseId ?? this.context.subscriptionId,
        modelId: this.context.modelId,
        gatewayProtocol: this.context.gatewayProtocol,
        gatewayProtocols: this.context.gatewayProtocols,
        connectorBinding: await this.context.resolveConnectorBinding?.(),
        scheduledConnectorCatalog: this.context.scheduledConnectorCatalog,
        resolveConnectorBindingFor: this.context.resolveConnectorBindingFor,
        scheduledTools: this.context.scheduledTools,
        vision: this.context.vision,
        gatewayUrl: this.context.gatewayUrl,
        workspaceDir: this.context.workspaceDir,
        agentDir: this.context.agentDir,
        sessionDir: this.context.sessionDir,
        resumeSessionFile: this.context.resumeSessionFile,
        additionalSkillPaths: this.context.additionalSkillPaths,
        systemPrompt: this.context.systemPrompt,
        useNativeSystemPrompt: this.context.useNativeSystemPrompt,
        disableSkills: this.context.disableSkills,
        modelRequestAwareness: this.context.modelRequestAwareness,
        transformSystemPrompt: this.context.transformSystemPrompt,
        enableCommonTools: this.context.enableCommonTools,
        mediaTools: this.context.mediaTools,
        videoTools: this.context.videoTools,
        conversationAttachments: this.context.conversationAttachments,
        workspaceXlsx: this.context.workspaceXlsx,
        convertSpreadsheet: this.context.convertSpreadsheet,
        conversationSchedule: this.context.conversationSchedule,
        conversationScheduleManagement: this.context.conversationScheduleManagement,
        localMedia: this.context.localMedia,
        browserArtifactTaskId: this.context.browserArtifactTaskId,
        browserProfileScopeDir: this.context.browserProfileScopeDir,
        browserWorkspace: this.context.browserWorkspace,
        employeeProfile: this.context.employeeProfile,
        fixedSystemPrompt: this.context.fixedSystemPrompt,
        arrangementNodeId: this.context.arrangementNodeId,
        onModelRequest: this.onModelRequest ? async kind => {
          this.checkCancellation()
          const progress = await this.onModelRequest!(kind)
          this.checkCancellation()
          log.info('model request prepared', { ...logContext, kind, ...progress })
          return progress
        } : undefined,
        toolPolicy: this.context.toolPolicy,
        scheduledTextDeliverables: this.context.scheduledTextDeliverables,
        scheduledConnectorDeliverables: this.context.scheduledConnectorDeliverables,
        scheduledBrowserPaths: this.context.scheduledBrowserPaths,
        registerWrittenFile: this.context.registerWrittenFile,
        registerCloudDocument: this.context.registerCloudDocument,
        beginNativeDelivery: this.context.beginNativeDelivery,
        nativeExecutionFixture: this.context.nativeExecutionFixture,
        executePython: this.context.executePython,
        executePowerShell: this.context.executePowerShell,
        scriptLifetime: this.context.scriptLifetime,
        scriptTimeout: this.context.scriptTimeout,
        scriptJobs: this.context.scriptJobs,
        scriptPublication: this.context.scriptPublication,
        summarizeScriptJob: this.context.summarizeScriptJob,
        pythonExportStateDir: this.context.pythonExportStateDir,
        disableTools: this.context.disableTools,
        jsonObjectResponse: this.context.jsonObjectResponse,
        onPlanSubmission: this.context.onPlanSubmission,
        scheduledPlanSubmission: this.context.scheduledPlanSubmission,
        isolatedTextOnly: this.context.isolatedTextOnly,
        disablePython: this.context.disablePython,
        isolatedImageInput: this.context.isolatedImageInput,
        isolatedWorkspace: this.context.isolatedWorkspace,
        assertToolCurrent: this.context.assertToolCurrent,
        requireConnectorApproval: this.context.requireConnectorApproval,
        sendWechatFile: this.context.sendWechatFile,
        sendWechat: this.context.sendWechat,
        mcpServers: this.context.mcpServers,
        getAccessToken: () => this.tokenManager.getValidToken(),
        authorizeTool: async (request, detection) => {
          return this.onApprovalRequest({
            taskId: this.context.taskId,
            runId: this.context.runId,
            subscriptionId: this.context.subscriptionId,
            toolName: request.toolName,
            input: request.input,
            ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
            ...(request.registeredTool ? { registeredTool: request.registeredTool } : {}),
            ...(request.summary ? { summary: request.summary } : {}),
          }, detection)
        },
        reportPolicyEvent: (type, data) => this.emit(type, data),
      }
      this.checkCancellation()
      const creating = this.sessionAdapter
        ? this.sessionAdapter.open(sessionConfig)
        : this.runtime.createSession(sessionConfig)
      session = await this.duringSetup(creating.then(async created => {
        if (this.cancelled) {
          if (this.sessionAdapter) await (this.setupCleanup ?? this.sessionAdapter.reset())
          else await created.dispose()
          this.checkCancellation()
        }
        this.session = created
        return created
      }))
    } catch (error) {
      void this.context.modelTrace?.({ phase: '', kind: 'status', text: `会话初始化失败；环节：${stage}\n${error instanceof Error ? error.stack ?? error.message : String(error)}` }).catch(() => undefined)
      log.error('run setup failed', {
        ...logContext,
        stage,
        ...(this.context.isolatedTextOnly ? {} : { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }),
      })
      this.active = false
      this.tokenManager.stop()
      throw error
    }
    if (!this.active) {
      if (this.sessionAdapter) await this.sessionAdapter.reset()
      else await session.dispose()
      return
    }

    this.session = session
    const timing = { taskId: this.context.taskId, modelRequests: 0, modelMs: 0, validationMs: 0, validations: 0,
      browserCalls: 0, connectMs: 0, connections: 0, reuses: 0, actionMs: 0, downloadMs: 0, publishMs: 0, steps: 0 }
    session.setDiagnostics?.({ timing, runId: this.context.runId, taskTitle: this.context.taskTitle, tracePhase: this.context.tracePhase,
      nodeTitle: this.context.nodeTitle, modelTrace: this.context.modelTrace, conversationProgress: this.context.conversationProgress })
    void this.context.modelTrace?.({ phase: '', kind: 'status', text: `Pi 会话：${session.sessionId}\n会话文件：${session.sessionFile ?? '未提供'}\n运行标识：${this.context.runId}` }).catch(() => undefined)
    const subscribe = this.sessionAdapter
      ? (listener: (event: import('./pi-agent-runtime').PiAgentEvent) => void) => this.sessionAdapter!.subscribe(listener)
      : (listener: (event: import('./pi-agent-runtime').PiAgentEvent) => void) => session.subscribe(listener)
    let yielded = false
    let yieldStop: Promise<void> | undefined
    this.unsubscribe = subscribe(event => {
      if (event.type === 'turn_start') this.settledResponse = { text: '' }
      if (event.type === 'turn_end') {
        const data = event.data as { message?: { role?: string; stopReason?: string; content?: Array<{ type?: string; text?: string }> } } | null
        if (data?.message?.role === 'assistant') this.settledResponse = {
          text: (data.message.content ?? []).filter(part => part.type === 'text').map(part => part.text ?? '').join(''),
          stopReason: data.message.stopReason,
        }
      }
      if (event.type === 'auto_retry_end' && (event.data as { success?: unknown } | null)?.success === true) this.retryCount = 0
      // The local retry gate reports this exact AbortError when the SDK starts
      // its next turn after the host has already taken ownership of delivery.
      const intentionalAbort = yielded && isHandoffAbort(event.failure) &&
        (session.getSettledResponse?.().stopReason === 'aborted' || event.failure === 'Gateway retry cancelled.')
      if (event.failure && !intentionalAbort && !this.finalFailure) this.finalFailure = event.failure
      if (event.type === 'tool_loop_detected' && !yielded) {
        yielded = true
        yieldStop = session.abort()
        void yieldStop.catch(() => undefined)
      }
      if (event.type === 'auto_retry_start' && (event.data as { rateLimited?: boolean } | null)?.rateLimited !== true && ++this.retryCount > MAX_RUN_AUTO_RETRIES) {
        this.finalFailure = `本轮自动重试已达到 ${MAX_RUN_AUTO_RETRIES} 次上限，请检查网关错误后手动重试。`
        void this.emit('retry_budget_exhausted', { error: this.finalFailure })
        // Let the SDK install its retry AbortController before aborting its backoff wait.
        void Promise.resolve().then(() => this.abort()).catch(error => {
          log.error('retry cancellation failed', { ...logContext, error: String(error) })
        })
        return
      }
      const eventData = event.type === 'tool_execution_start' && this.context.registerWrittenFile && event.data && typeof event.data === 'object'
        ? { ...event.data, usesManagedFileRegistration: true } : event.data
      void this.emit(event.type, eventData)
      if (this.finalFailure) return
      if (event.type === 'turn_end' && !yielded) {
        const data = event.data as { toolResults?: Array<{ isError?: boolean; toolName?: string }> }
        if (data.toolResults?.length && data.toolResults.every(result => !result.isError) && this.shouldYieldAfterToolTurn?.(data.toolResults)) {
          yielded = true
          // Abort the SDK loop, not the task: completed tool results remain available for recovery.
          yieldStop = session.abort()
          void yieldStop.catch(() => undefined)
          return
        }
      }
    })
    try {
      if (!this.turnCheckpointCaptured) {
        this.turnCheckpoint = session.getContextCheckpoint?.() ?? null
        this.turnCheckpointCaptured = true
      }
      stage = 'session-persist'
      await this.duringSetup(Promise.resolve(this.onSessionCreated?.({ sessionId: session.sessionId, sessionFile: session.sessionFile })))
      const usage = session.getContextUsage?.()
      if (usage) await this.emit('context_usage', usage)
      this.checkCancellation()
      let nextPrompt = prompt
      let requestPurpose = this.context.resumeSessionFile ? '恢复执行' : '首次执行'
      while (true) {
        yielded = false
        yieldStop = undefined
        this.settledResponse = { text: '' }
        if (!this.turnCheckpointCaptured) {
          this.turnCheckpoint = session.getContextCheckpoint?.() ?? null
          this.turnCheckpointCaptured = true
        }
        stage = 'prompt'
        try {
          session.setRequestPurpose?.(requestPurpose)
          const images = this.context.inputImages
            ? this.context.inputImages.map(image => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType }))
            : undefined
          await session.prompt(nextPrompt, this.context.scriptSummary ? { scriptSummary: this.context.scriptSummary } : images?.length ? { images } : undefined)
        } catch (error) {
          const intentionalAbort = yielded && error instanceof Error && isHandoffAbort(error.message) &&
            (session.getSettledResponse?.().stopReason === 'aborted' || error.name === 'AbortError' && error.message === 'Gateway retry cancelled.')
          if (!intentionalAbort) throw error
        }
        await yieldStop
        stage = 'event-flush'
        await this.eventChain
        stage = 'agent-result'
        if (this.finalFailure) throw new Error(this.finalFailure)
        this.checkCancellation()
        stage = 'response-settlement'
        // Delivery JSON must use the complete reply, not the redacted, bounded event projection.
        const validationStartedAt = Date.now()
        let correction
        try {
          correction = await this.onResponseSettled?.(yielded ? { text: '', stopReason: 'stop' } : session.getSettledResponse?.() ?? this.settledResponse)
        } finally {
          if (this.onResponseSettled) {
            timing.validations++
            timing.validationMs += Date.now() - validationStartedAt
          }
        }
        if (this.onResponseSettled) {
          const message = correction ? 'business validation failed' : 'business validation passed'
          log.info(message, { ...logContext, elapsedMs: Date.now() - validationStartedAt })
          void this.context.modelTrace?.({ phase: '', kind: 'status', text: `${correction ? '业务验收未通过，继续修正' : '业务验收通过'}；耗时 ${Date.now() - validationStartedAt} 毫秒` }).catch(() => undefined)
        }
        this.checkCancellation()
        if (!correction) break
        nextPrompt = correction.continueWith
        requestPurpose = '校验失败修正'
      }
      log.info('run completed', logContext)
      void this.context.modelTrace?.({ phase: '', kind: 'status', text: `本轮会话执行结束；总耗时 ${Date.now() - runStartedAt} 毫秒` }).catch(() => undefined)
    } catch (error) {
      const failure = this.finalFailure ? new Error(this.finalFailure) : error
      void this.context.modelTrace?.({ phase: '', kind: 'status', text: `本轮会话执行未完成；环节：${stage}；总耗时 ${Date.now() - runStartedAt} 毫秒\n${failure instanceof Error ? failure.stack ?? failure.message : String(failure)}` }).catch(() => undefined)
      log.error('run failed', {
        ...logContext,
        stage,
        ...(this.context.isolatedTextOnly ? {} : { error: failure instanceof Error ? `${failure.name}: ${failure.message}` : String(failure) }),
      })
      throw failure
    } finally {
      if (timing.browserCalls) {
        const summary = { ...timing, runId: this.context.runId, totalMs: Date.now() - runStartedAt }
        log.info('browser run timing', summary)
        void this.context.modelTrace?.({ phase: '', kind: 'status', text: '浏览器任务耗时（毫秒）\n' + JSON.stringify(summary) }).catch(() => undefined)
      }
    }
  }

  async abort(): Promise<void> {
    this.cancelled = true
    this.resolveCancellation()
    this.tokenManager.stop()
    const closingBrowser = this.sessionAdapter?.closeBrowser()
    if (this.active && this.sessionAdapter && !this.session && !this.setupCleanup) {
      // Queue cleanup now, before a resumed turn can enqueue another shared-session open.
      // Do not await unabortable session creation on the cancellation critical path.
      this.setupCleanup = this.sessionAdapter.reset().catch(error => {
        log.error('cancelled setup cleanup failed', { taskId: this.context.taskId, runId: this.context.runId, error: String(error) })
      })
    }
    try { await this.session?.abort() } finally { await closingBrowser }
  }

  async discardCurrentTurnFromContext(): Promise<void> {
    if (!this.turnCheckpointCaptured) return
    await this.session?.restoreContextCheckpoint?.(this.turnCheckpoint)
    this.turnCheckpoint = null
    this.turnCheckpointCaptured = false
  }

  async preserveInterruptedTurnInContext(partialText?: string): Promise<void> {
    if (!this.turnCheckpointCaptured) return
    if (this.session?.preserveInterruptedTurnInContext) {
      await this.session.preserveInterruptedTurnInContext(this.turnCheckpoint, partialText)
    } else {
      await this.session?.restoreContextCheckpoint?.(this.turnCheckpoint)
    }
    this.turnCheckpoint = null
    this.turnCheckpointCaptured = false
  }

  private checkCancellation(): void {
    if (this.cancelled) throw new Error('Task execution cancelled.')
  }

  private async duringSetup<T>(operation: Promise<T>): Promise<T> {
    // Observe even an already-started operation when cancellation won the previous await.
    return Promise.race([operation, this.cancellation.then(() => {
      throw new Error('Task execution cancelled.')
    })])
  }

  async dispose(): Promise<void> {
    if (!this.active && !this.session) return
    this.active = false
    const session = this.session
    this.session = null
    const unsubscribe = this.unsubscribe
    this.unsubscribe = null
    unsubscribe?.()
    try {
      if (session && !this.sessionAdapter) await session.abort()
    } finally {
      if (this.sessionAdapter) await this.sessionAdapter.reset()
      else if (session) await session.dispose()
      this.tokenManager.stop()
      await this.eventChain.catch(() => undefined)
    }
  }

  private emit(type: string, data: unknown): Promise<void> {
    if (!this.active) return Promise.resolve()
    const event: TaskExecutionEvent = {
      taskId: this.context.taskId,
      runId: this.context.runId,
      subscriptionId: this.context.subscriptionId,
      sequence: ++this.sequence,
      type,
      occurredAt: Date.now(),
      data,
    }
    const operation = this.eventChain.then(() => this.onEvent(event))
    this.eventChain = operation.then(() => undefined)
    return operation
  }
}
