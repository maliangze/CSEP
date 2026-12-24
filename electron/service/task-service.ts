/**
 * electron/service/task-service.ts — 任务用例编排
 *
 * 服务层只负责任务用例和授权：不碰 Pi 对象、不发 IPC、不拼文件路径。
 * 执行能力经 `TaskExecutionPort` 端口注入，所以本文件不 import `runtime/` 的实现，
 * 也就不会把 pi SDK 拉进来（B2）。
 *
 * 参数形状由控制层校验；这里负责业务前置条件和错误语义。
 */
import type { ClientTask, ClientTaskMessage, ClientTaskStats, RerunTaskOutcome, TaskExecutionEvent, TaskReadView } from '../../src/shared/types'
import { TaskScopeError, type TaskOwnerScope } from '../data/scope-path'
import type { TaskMetadata, TaskMetadataStore } from '../data/task-metadata-store'
import type { TaskRunRecord, TaskRunStore } from '../data/task-run-store'
import type { ArrangementDraftStorePort } from '../data/arrangement-draft-store'
import { projectTaskMessages, taskRunReplyAuthor } from '../data/task-messages'
import type { TaskManager } from '../runtime/task-manager'
import type { SessionRecoveryMode } from '../runtime/run-types'
import { AppError } from '../errors/app-error'
import { requireScope, type ScopeSource } from './scope-guard'
import type { EmployeeAuthorizer } from './employee-authorizer'
import type { WorkPlanStorePort } from '../data/work-plan-store'
import type { JsonReadDiagnostic } from '../data/atomic-file'
import { describeError } from '../common/redact'
import { projectModelThinking } from '../common/model-thinking'
import { TaskCreationGate } from './task-creation-gate'
import { WriteChain } from '../data/write-chain'
import type { AttachmentInputPort } from '../domain/attachment-input'
import { resolveWorkType } from './work-type'
import { effectivePermissionPolicy, type WorkPlan } from '../domain/arrangement-plan'
import { DEFAULT_WECHAT_PERMISSION } from '../../src/shared/wechat-connector'
import type { WechatWorkspaceLocation } from '../domain/wechat-inbox'
import type { AttachmentRef, InputSnapshotRef } from '../../src/shared/attachment-contracts'
import type { AttachmentService } from './attachment-service'
import type { KnowledgeSelection } from '../../src/shared/knowledge-selection'
import { arrangementInputReplySchema, type ArrangementInputReply } from '../../src/shared/arrangement-input'
import { needsRunSkillDisplay, runSkillDisplay } from '../common/run-skill-display'
import type { MediaStore } from '../data/media-store'
import { ConversationContextStore } from '../domain/conversation-context'
import type { ArrangementDiscussionStorePort } from '../data/arrangement-discussion-store'
import { arrangementDiscussionIntentSchema, type ArrangementDiscussionIntent, type ArrangementDiscussionView, type ArrangementDiscussionSend } from '../../src/shared/arrangement-discussion'
import type { ScheduledOccurrence } from '../../src/shared/scheduled-tasks'
import { terminalScheduledRuns } from '../../src/shared/scheduled-task-state'
import { discussionExecutionDetails, discussionScheduledOperations, discussionToolAccess, type ArrangementDiscussionExecution, type ArrangementDiscussionInterpreterInput,
  type ArrangementDiscussionToolAccess } from '../domain/arrangement-discussion-context'

/**
 * 服务层用到的执行能力。实现由 `runtime/task-runtime.ts` 提供；
 * 声明成端口可以隔离运行时和 Pi SDK。
 * 词汇（`SessionRecoveryMode` 等）取自 `runtime/run-types.ts`，那是个零依赖的
 * 类型模块，import 它不会把 SDK 拉进来。
 */
export interface TaskExecutionPort {
  getContextUsage?(taskId: string): Promise<import('../../src/shared/context-usage').ContextUsage | null>
  executeTask(taskId: string, options?: { conversation?: boolean; knowledge?: KnowledgeSelection; fullFileAccess?: boolean }): Promise<void>
  retryTask(taskId: string, options?: { conversation?: boolean; nodeId?: string; inputReply?: ArrangementInputReply }): Promise<void>
  confirmArrangementNodes(taskId: string, nodeIds: string[]): Promise<void>
  continueConversation(
    taskId: string,
    prompt: string,
    recovery?: { mode?: SessionRecoveryMode; confirmed?: boolean; inputSnapshot?: InputSnapshotRef; attachmentRefs?: import('../../src/shared/attachment-contracts').AttachmentRef[]; knowledge?: KnowledgeSelection; runId?: string; signal?: AbortSignal;
      scheduleDraftAction?: import('../../src/shared/scheduled-creation').ConversationScheduleDraftAction },
  ): Promise<void>
  switchConversationEmployee(taskId: string, subscriptionId: string, authorization?: { owner: TaskOwnerScope; subscriptionId: string; modelId: string }): Promise<void>
  pauseTask(taskId: string): Promise<void>
  cancelTask(taskId: string, reason?: string): Promise<void>
  stopArrangement(taskId: string, reason?: string): Promise<void>
}

export interface TaskServiceDependencies {
  scope: ScopeSource
  taskManager: TaskManager
  taskRunStore: TaskRunStore
  taskMetadataStore: TaskMetadataStore
  workPlans?: WorkPlanStorePort
  conversationDrafts?: Pick<ArrangementDraftStorePort, 'get'>
  creationGate?: TaskCreationGate
  employees: EmployeeAuthorizer
  /** 惰性取运行时：它必须在异步边界之后才能加载（Electron 33 / undici 边界）。 */
  execution: () => Promise<TaskExecutionPort>
  media?: { archiveIfMedia(taskId: string): Promise<boolean>; isArchived?(taskId: string): Promise<boolean> }
  runSnapshots?: Pick<MediaStore, 'getSnapshot'>
  attachments?: AttachmentService
  conversationQueue?: import('./conversation-queue-service').ConversationQueueService
  rerunScheduledRun?: (runId: string, requestId: string, inputStrategy?: 'current' | 'snapshot') => Promise<string>
  arrangementDiscussion?: {
    store: ArrangementDiscussionStorePort
    readExecution(taskId: string, planHash: string): Promise<ArrangementDiscussionExecution | null>
    readScheduledRun?(occurrenceId: string): Promise<Pick<ScheduledOccurrence, 'id' | 'definitionId' | 'taskId' | 'status' | 'operations'> | undefined>
    authorization?: () => { revision: number; signal: AbortSignal }
    interpret(input: ArrangementDiscussionInterpreterInput, signal: AbortSignal, toolAccess: ArrangementDiscussionToolAccess | null,
      owner: TaskOwnerScope, assertCurrent: () => void, files?: AttachmentInputPort): Promise<ArrangementDiscussionIntent>
  }
  releaseTaskResources?: (taskId: string, scope: TaskOwnerScope) => Promise<void>
  scriptJobs?: () => Promise<import('../../src/shared/script-jobs').ScriptJobView[]>
  controlScriptJob?: (taskId: string, jobId: string, action: 'promote' | 'stop') => Promise<boolean>
  beforeDeleteScriptJobs?: (taskId: string, scope: TaskOwnerScope) => Promise<void>
}

export interface CreateTaskInput {
  title: string
  prompt: string
  workDir?: string | undefined
  subscriptionId: string
  attachmentSessionId?: string
  attachmentRefs?: AttachmentRef[]
  knowledge?: KnowledgeSelection
}

export class TaskService {
  private readonly creationGate: TaskCreationGate
  private readonly groupWrites = new WriteChain()
  private readonly discussionTurns = new WriteChain()
  private readonly discussions = new Map<string, {
    controller: AbortController
    flights: Map<string, Promise<ArrangementDiscussionView>>
  }>()

  constructor(private readonly deps: TaskServiceDependencies) {
    this.creationGate = deps.creationGate ?? new TaskCreationGate()
  }

  /**
   * 建任务 + 落一份元数据。`task:create` 与 `conversation:create` 的公共部分
   * 授权必须在建任务之前：建完再发现员工不可用，就留下一个永远跑不起来的任务。
   */
  async create(input: CreateTaskInput, kind: TaskMetadata['kind']): Promise<TaskReadView> {
    const scope = this.scope()
    await this.requireAuthorizedEmployee(input.subscriptionId)
    this.assertScope(scope)
    if (input.attachmentRefs?.length && (!input.attachmentSessionId || !this.deps.attachments)) throw new AppError('INVALID_ARGUMENT', { message: '附件需要有效的导入会话。' })
    const lease = this.creationGate.begin(scope)
    let success = false
    try {
      const task = await this.deps.taskManager.createTask(input.title, input.prompt, input.workDir, input.subscriptionId)
      lease.taskCreated(task.id)
      if (input.attachmentRefs?.length) await this.deps.attachments!.claimTask(input.attachmentSessionId!, task.id, input.attachmentRefs)
      this.assertScope(scope)
      await this.deps.taskMetadataStore.save(scope, {
        version: 1,
        taskId: task.id,
        kind,
        participantSubscriptionIds: [input.subscriptionId],
        currentSubscriptionId: input.subscriptionId,
        createdAt: Date.now(),
        ...(input.knowledge ? { knowledge: structuredClone(input.knowledge) } : {}),
      })
      this.assertScope(scope)
      success = true
      return { ...task, workType: { state: 'resolved', kind } }
    } finally {
      lease.finish(success)
    }
  }

  /** Provision a regular conversation without creating any user message or model run. */
  async createEmptyConversation(owner: TaskOwnerScope, taskId: string, model: { modelId: string; subscriptionId: string },
    captureWorkspace: (path: string) => Promise<WechatWorkspaceLocation>, assertCurrent: () => void,
    permissionPreset = DEFAULT_WECHAT_PERMISSION, title = '个人微信 ClawBot'): Promise<WechatWorkspaceLocation> {
    const guard = () => { assertCurrent(); this.assertScope(owner) }
    const plans = this.deps.workPlans
    if (!plans) throw new AppError('INVALID_STATE')
    guard()
    const lease = this.creationGate.begin(owner)
    let success = false
    try {
      const existing = await this.deps.taskManager.getTask(taskId)
      guard()
      const task = existing ?? await this.deps.taskManager.createTask(title, '', undefined, model.subscriptionId, taskId)
      guard()
      if (task.ownerId !== owner.memberId || task.ownerEnterpriseId !== owner.enterpriseId || task.wechatOrigin || task.scheduledOrigin ||
          task.prompt !== '' || task.subscriptionId !== model.subscriptionId || !task.workDir) throw new AppError('INVALID_STATE')
      lease.taskCreated(task.id)
      const location = await captureWorkspace(task.workDir)
      guard()
      const plan = await plans.get(owner, taskId)
      guard()
      if (plan && (plan.planHash !== taskId || plan.conversation?.kind !== 'general' || plan.conversation.modelId !== model.modelId ||
          plan.permissions.preset !== permissionPreset)) throw new AppError('INVALID_STATE')
      if (!plan) await plans.save(owner, { id: taskId, schemaVersion: 1, sourceDraftId: taskId, sourceDraftRevision: 1,
        owner, mode: 'conversation', title, goal: '', conversation: { kind: 'general', modelId: model.modelId,
          participants: [{ subscriptionId: model.subscriptionId, modelId: model.modelId }], activeSubscriptionId: model.subscriptionId }, nodes: [],
        workspace: { mode: 'shared', path: task.workDir }, permissions: effectivePermissionPolicy({ preset: permissionPreset }),
        confirmedInputs: [], planHash: taskId, createdAt: task.createdAt })
      guard()
      await this.deps.taskMetadataStore.save(owner, { version: 1, taskId, kind: 'conversation',
        participantSubscriptionIds: [model.subscriptionId], currentSubscriptionId: model.subscriptionId, createdAt: task.createdAt })
      guard()
      success = true
      return location
    } finally { lease.finish(success) }
  }

  /** 首次执行。是不是对话任务由元数据决定，而不是由调用方声明。 */
  async execute(taskId: string): Promise<void> {
    return this.withTaskGroup(taskId, 'start', () => this.executeOnce(taskId))
  }

  private async executeOnce(taskId: string): Promise<void> {
    const task = await this.requireTask(taskId)
    if (task.wechatOrigin) throw new AppError('INVALID_STATE', { feedback: { reason: 'wechat-send-unsupported' } })
    if (task.scheduledOrigin) throw new AppError('INVALID_STATE', { message: '定时任务由调度器执行，请在定时任务记录中处理。' })
    const conversation = await this.isConversation(taskId)
    const scope = this.scope()
    const metadata = await this.deps.taskMetadataStore.load(scope, taskId)
    const workPlan = await this.deps.workPlans?.get(scope, taskId)
    this.assertScope(scope)
    if (conversation && !task.prompt.trim() && !workPlan?.inputSnapshot?.attachments.length) {
      throw new AppError('INVALID_STATE', { message: '请先在会话中发送消息。' })
    }
    try {
      await (await this.deps.execution()).executeTask(taskId, {
        conversation,
        ...(workPlan ? {} : metadata?.knowledge ? { knowledge: structuredClone(metadata.knowledge) } : {}),
      })
    } catch (error) {
      try { await this.deps.taskManager.recordStartFailure?.(taskId, describeError(error)) } catch { /* preserve the original start error */ }
      throw error
    }
  }

  /** 重试。与 execute 一样要先确认任务归属与员工可用性。 */
  async retry(taskId: string, nodeId?: string, inputReply?: ArrangementInputReply): Promise<void> {
    return this.withTaskGroup(taskId, 'start', () => this.retryOnce(taskId, nodeId, inputReply))
  }

  private async retryOnce(taskId: string, nodeId?: string, inputReply?: ArrangementInputReply): Promise<void> {
    const task = await this.requireTask(taskId)
    if (task.wechatOrigin) throw new AppError('INVALID_STATE', { feedback: { reason: 'wechat-retry-unsupported' } })
    if (task.scheduledOrigin) throw new AppError('INVALID_STATE', { feedback: { reason: 'scheduled-retry-unsupported' } })
    const conversation = await this.isConversation(taskId)
    if (conversation && (nodeId || inputReply)) throw new AppError('INVALID_ARGUMENT')
    if (inputReply && (!nodeId || conversation || !arrangementInputReplySchema.safeParse(inputReply).success)) throw new AppError('INVALID_ARGUMENT')
    if (inputReply?.referenceMaterials) throw new AppError('INVALID_ARGUMENT')
    const requestScope = this.scope()
    if (inputReply?.referenceFiles) {
      if (!this.deps.attachments) throw new AppError('SERVICE_UNAVAILABLE')
      const { referenceFiles, ...reply } = inputReply
      const referenceMaterials = await this.deps.attachments.referenceMaterials(requestScope, referenceFiles)
      this.assertScope(requestScope)
      inputReply = { ...reply, referenceMaterials }
    }
    try {
      if (conversation && this.deps.conversationQueue) {
        await this.deps.conversationQueue.resume(taskId, { retryOriginal: true })
        return
      }
      const plan = conversation ? await this.deps.workPlans?.get(this.scope(), taskId) : null
      if (conversation && plan?.conversation?.kind !== 'general') await this.requireAuthorizedEmployee(task.subscriptionId)
      await (await this.deps.execution()).retryTask(taskId, { conversation, ...(nodeId ? { nodeId } : {}), ...(inputReply ? { inputReply } : {}) })
    } catch (error) {
      if (error instanceof AppError && error.code === 'MEDIA_REPLAY_BLOCKED') throw error
      try { await this.deps.taskManager.recordStartFailure?.(taskId, describeError(error)) } catch { /* preserve the original retry error */ }
      throw error
    }
  }

  /** Retry scheduled work through the scheduler; otherwise start from the confirmed plan. */
  async rerun(taskId: string, requestId: string, inputStrategy: 'current' | 'snapshot' = 'snapshot'): Promise<RerunTaskOutcome> {
    const scope = this.scope()
    const source = await this.requireTask(taskId)
    if (source.wechatOrigin) throw new AppError('INVALID_STATE')
    const sourceMetadata = await this.deps.taskMetadataStore.load(scope, taskId)
    this.assertScope(scope)
    const rootTaskId = sourceMetadata?.executionGroup?.rootTaskId ?? taskId
    const group = this.groupKey(scope, rootTaskId)
    return this.groupWrites.run(group, async () => {
      this.assertScope(scope)
      this.assertNoDiscussion(group)
      const members = await this.executionMembers(scope, rootTaskId)
      this.assertScope(scope)
      if (!members.some(item => item.task.id === taskId)) throw new AppError('NOT_FOUND')
      const plan = source.scheduledOrigin ? null : await this.deps.workPlans?.get(scope, taskId)
      this.assertScope(scope)
      // Older failed copies only retained the scheduled origin on their plan.
      const origin = source.scheduledOrigin ?? plan?.scheduledOrigin
      if (origin) {
        if (!this.deps.rerunScheduledRun) throw new AppError('SERVICE_UNAVAILABLE')
        const runId = await this.deps.rerunScheduledRun(origin.occurrenceId, requestId, inputStrategy)
        this.assertScope(scope)
        return { scheduledRetry: { definitionId: origin.definitionId, runId } }
      }
      const existing = members.find(item => item.metadata?.executionGroup?.requestId === requestId)
      if (existing) {
        const projected = await this.projectTask(scope, existing.task)
        this.assertScope(scope)
        return { task: projected }
      }
      if (members.some(({ task }) => this.isExecutionActive(task))) {
        throw new AppError('INVALID_STATE', { message: '这项工作有尚未结束的运行，请先结束后再重新执行。' })
      }
      if (sourceMetadata?.kind !== 'arrangement' || !plan || plan.mode === 'conversation' || plan.nodes.length === 0) {
        throw new AppError('INVALID_STATE', { message: '只有已确认计划的流程工作支持重新执行。' })
      }
      for (const subscriptionId of new Set(plan.nodes.map(node => node.subscriptionId))) await this.requireAuthorizedEmployee(subscriptionId)
      this.assertScope(scope)
      const canonical = members.find(item => item.task.id === rootTaskId)?.task ?? source
      const number = Math.max(1, ...members.map(item => item.metadata?.executionGroup?.number ?? 1)) + 1
      const lease = this.creationGate.begin(scope)
      let createdId: string | undefined
      let saved = false
      try {
        const task = await this.deps.taskManager.createTask(canonical.title, source.prompt, undefined, source.subscriptionId)
        createdId = task.id
        lease.taskCreated(task.id)
        this.assertScope(scope)
        const inputSnapshot = plan.inputSnapshot
          ? await this.deps.attachments?.copyTaskInputs(scope, taskId, task.id, plan.inputSnapshot) : undefined
        if (plan.inputSnapshot && !inputSnapshot) throw new AppError('INVALID_STATE', { message: '无法复制已确认的输入附件。' })
        this.assertScope(scope)
        await this.deps.workPlans!.save(scope, { ...structuredClone(plan), id: task.id, title: canonical.title,
          workspace: { mode: 'shared', path: task.workDir }, ...(inputSnapshot ? { inputSnapshot } : {}),
          planHash: `${plan.planHash}:rerun:${task.id}`, createdAt: Date.now() })
        await this.deps.taskMetadataStore.save(scope, { version: 1, taskId: task.id, kind: 'arrangement',
          participantSubscriptionIds: [...new Set(plan.nodes.map(node => node.subscriptionId))], currentSubscriptionId: source.subscriptionId ?? null,
          createdAt: Date.now(), executionGroup: { rootTaskId, number, requestId },
          ...(plan.knowledge ? { knowledge: structuredClone(plan.knowledge) } : {}) })
        this.assertScope(scope)
        saved = true
      } finally {
        if (!saved && createdId) {
          // TaskManager checks scope itself; never delete after an account switch.
          try { this.assertScope(scope); await this.deps.taskManager.deleteTask(createdId) } catch { /* retain the original creation error */ }
        }
        lease.finish(saved)
      }
      // The rerun already owns this group's admission lock.
      await this.executeOnce(createdId!)
      this.assertScope(scope)
      const projected = await this.projectTask(scope, await this.requireTask(createdId!))
      this.assertScope(scope)
      return { task: projected }
    })
  }

  private groupKey(scope: TaskOwnerScope, rootTaskId: string): string {
    return JSON.stringify([scope.enterpriseId, scope.memberId, rootTaskId])
  }

  private assertNoDiscussion(group: string): void {
    if (this.discussions.has(group)) throw new AppError('INVALID_STATE', { message: '这项工作正在讨论中，请等待回复后再执行。' })
  }

  private cancelDiscussions(group: string): void {
    this.discussions.get(group)?.controller.abort(new AppError('INVALID_STATE', { message: '工作已取消讨论。' }))
  }

  private async withTaskGroup(taskId: string, action: 'start' | 'delete', operation: () => Promise<void>): Promise<void> {
    if (!this.deps.arrangementDiscussion) return operation()
    const scope = this.scope()
    const metadata = await this.deps.taskMetadataStore.load(scope, taskId)
    this.assertScope(scope)
    if (metadata?.kind !== 'arrangement') return operation()
    const group = this.groupKey(scope, metadata.executionGroup?.rootTaskId ?? taskId)
    return this.groupWrites.run(group, async () => {
      this.assertScope(scope)
      if (action === 'delete') this.cancelDiscussions(group)
      else this.assertNoDiscussion(group)
      return operation()
    })
  }

  private async executionMembers(scope: TaskOwnerScope, rootTaskId: string) {
    const tasks = await this.deps.taskManager.getAllTasks()
    const entries = await Promise.all(tasks.map(async task => ({ task, metadata: await this.deps.taskMetadataStore.load(scope, task.id) })))
    return entries.filter(item => (item.metadata?.executionGroup?.rootTaskId ?? item.task.id) === rootTaskId)
  }

  private isExecutionActive(task: ClientTask): boolean {
    return !!task.activeRunId || task.status === 'running' || task.status === 'waiting_approval' ||
      (task.status === 'pending' && task.executionHealth !== 'start-failed')
  }

  private async idleDiscussionGroup(scope: TaskOwnerScope, rootTaskId: string, taskId: string, check: () => void) {
    const members = await this.executionMembers(scope, rootTaskId)
    check()
    const selected = members.find(member => member.task.id === taskId)
    if (selected?.metadata?.kind !== 'arrangement') throw new AppError('INVALID_STATE')
    if (members.some(({ task }) => this.isExecutionActive(task))) {
      throw new AppError('INVALID_STATE', { message: '这项工作还有未结束的运行，请结束后再讨论。' })
    }
    return { members, task: selected.task, metadata: selected.metadata }
  }

  async confirmArrangementNodes(taskId: string, nodeIds: string[]): Promise<void> {
    return this.withTaskGroup(taskId, 'start', async () => {
      await this.requireTask(taskId)
      await (await this.deps.execution()).confirmArrangementNodes(taskId, nodeIds)
    })
  }

  async arrangementDiscussion(taskId: string): Promise<ArrangementDiscussionView> {
    const scope = this.scope()
    await this.requireTask(taskId)
    const metadata = await this.deps.taskMetadataStore.load(scope, taskId)
    if (metadata?.kind !== 'arrangement') throw new AppError('INVALID_STATE')
    this.assertScope(scope)
    const rootTaskId = metadata.executionGroup?.rootTaskId ?? taskId
    return this.deps.arrangementDiscussion?.store.get(scope, rootTaskId) ?? { taskId: rootTaskId, messages: [] }
  }

  async discussArrangement(input: ArrangementDiscussionSend): Promise<ArrangementDiscussionView> {
    const scope = this.scope()
    const discussion = this.deps.arrangementDiscussion
    if (!discussion) throw new AppError('INVALID_STATE')
    const authorization = discussion.authorization?.()
    const assertCurrent = () => {
      authorization?.signal.throwIfAborted()
      this.assertScope(scope)
      if (authorization && discussion.authorization?.().revision !== authorization.revision) throw new AppError('AUTH_REQUIRED')
    }
    const metadata = await this.deps.taskMetadataStore.load(scope, input.taskId)
    assertCurrent()
    if (metadata?.kind !== 'arrangement') throw new AppError('INVALID_STATE')
    const rootTaskId = metadata.executionGroup?.rootTaskId ?? input.taskId
    const group = this.groupKey(scope, rootTaskId)
    const key = JSON.stringify([authorization?.revision, input.requestId])
    const deadline = AbortSignal.timeout(180_000)
    // Return a handle so the group lock only covers admission, never the model or approvals.
    const { flight } = await this.groupWrites.run(group, async () => {
      assertCurrent()
      const existing = this.discussions.get(group)?.flights.get(key)
      if (existing) return { flight: existing }
      await this.idleDiscussionGroup(scope, rootTaskId, input.taskId, assertCurrent)
      const state = this.discussions.get(group) ?? {
        controller: new AbortController(), flights: new Map<string, Promise<ArrangementDiscussionView>>(),
      }
      state.controller.signal.throwIfAborted()
      if (state.flights.size >= 2) throw new AppError('INVALID_STATE', { message: '已有一条消息在等待回复，请稍后再发送。' })
      const signal = AbortSignal.any([deadline, state.controller.signal, ...(authorization ? [authorization.signal] : [])])
      const check = () => { signal.throwIfAborted(); assertCurrent() }
      const turn = this.discussionTurns.run(group, () =>
        this.discussOnce(scope, rootTaskId, input, discussion, check, signal)).finally(() => {
        state.flights.delete(key)
        if (!state.flights.size) this.discussions.delete(group)
      })
      state.flights.set(key, turn)
      this.discussions.set(group, state)
      return { flight: turn }
    })
    return flight
  }

  private async discussOnce(scope: TaskOwnerScope, rootTaskId: string, input: ArrangementDiscussionSend,
    discussion: NonNullable<TaskServiceDependencies['arrangementDiscussion']>, assertCurrent: () => void,
    signal: AbortSignal): Promise<ArrangementDiscussionView> {
    assertCurrent()
    const { members, task, metadata } = await this.idleDiscussionGroup(scope, rootTaskId, input.taskId, assertCurrent)
    const plan = await this.deps.workPlans?.get(scope, input.taskId)
    assertCurrent()
    if (!plan || !plan.nodes.length) throw new AppError('INVALID_STATE')
    const origin = task.scheduledOrigin ?? plan.scheduledOrigin
    const scheduledRun = origin ? await discussion.readScheduledRun?.(origin.occurrenceId) : undefined
    assertCurrent()
    if (origin && (!scheduledRun || scheduledRun.id !== origin.occurrenceId ||
      scheduledRun.definitionId !== origin.definitionId || scheduledRun.taskId !== task.id || !terminalScheduledRuns.has(scheduledRun.status))) {
      throw new AppError('INVALID_STATE', { message: '本次定时执行尚未结束，或无法读取对应的执行记录。' })
    }
    let { subscriptionId } = plan.nodes[0]!
    let { modelId } = plan.nodes[0]!
    let vision: boolean | null | undefined
    if (scheduledRun && (input.modelId || input.attachmentRefs || input.knowledge)) throw new AppError('INVALID_ARGUMENT')
    if (scheduledRun && plan.scheduledOrigin?.execution === 'general') {
      subscriptionId = (await this.deps.employees.authorizeScheduledModel(modelId)).subscriptionId
    } else if (scheduledRun) {
      await this.deps.employees.authorizeScheduled(subscriptionId, modelId)
    } else {
      modelId = input.modelId ?? modelId
      subscriptionId = input.subscriptionId ?? subscriptionId
      const grant = input.subscriptionId === null
        ? await this.deps.employees.authorizeModel(modelId)
        : await this.deps.employees.authorize(subscriptionId, modelId)
      if (!grant || grant.modelId !== modelId || (input.subscriptionId !== null && grant.subscriptionId !== subscriptionId)) {
        throw new AppError('EMPLOYEE_UNAVAILABLE', { message: '当前员工或模型不可用，请重新选择。' })
      }
      subscriptionId = grant.subscriptionId
      modelId = grant.modelId
      vision = grant.vision
    }
    assertCurrent()
    const current = await discussion.store.get(scope, rootTaskId)
    assertCurrent()
    const existing = current.messages.find(item => item.id === input.requestId)
    if (existing) {
      // A retry can repair the list timestamp without repeating the model or its tools.
      const reply = current.messages.find(item => item.role === 'assistant' && item.id === `${input.requestId}-reply`)
      if (reply) await this.deps.taskManager.recordArrangementDiscussionActivity(task.id, reply.createdAt, assertCurrent)
      return current
    }
    const access = discussionToolAccess(plan, task.workDir ?? plan.workspace.path ?? null)
    const userMessage = { id: input.requestId, role: 'user' as const, content: input.message.trim(), createdAt: Date.now() }
    const execution = await discussion.readExecution(task.id, plan.planHash)
    assertCurrent()
    const runGroups = await Promise.all(members.map(async ({ task: member, metadata: memberMetadata }) => {
      const records = await this.deps.taskRunStore.list(scope, member.id)
      const fileNames = member.id !== task.id ? member.files.slice(0, 12).map(file => file.split(/[\\/]/).at(-1) ?? file) : undefined
      return records.map(record => ({ taskId: member.id, number: memberMetadata?.executionGroup?.number ?? 1,
        outcome: record.outcome, startedAt: record.startedAt, endedAt: record.endedAt,
        ...(record.arrangementNodeId ? { nodeId: record.arrangementNodeId } : {}), ...(fileNames?.length ? { fileNames } : {}) }))
    }))
    const byRecency = runGroups.flat().sort((left, right) => right.startedAt - left.startedAt)
    const selectedRuns = byRecency.filter(run => run.taskId === task.id).slice(0, 20)
    const runs = [...selectedRuns, ...byRecency.filter(run => run.taskId !== task.id).slice(0, 20)]
    assertCurrent()
    const interpret = (files?: AttachmentInputPort) => discussion.interpret({ taskId: task.id, subscriptionId, modelId,
      knowledge: input.knowledge, attachmentRefs: input.attachmentRefs, attachmentSessionId: input.attachmentSessionId, vision,
      title: plan.title, goal: plan.goal, userMessage: userMessage.content,
      selectedExecution: { taskId: task.id, number: metadata.executionGroup?.number ?? 1, status: scheduledRun?.status ?? execution?.status ?? task.status,
        workspace: task.workDir ?? plan.workspace.path ?? null, ...discussionExecutionDetails(plan, execution),
        ...(scheduledRun ? { scheduled: { operations: discussionScheduledOperations(scheduledRun.operations) } } : {}) },
      history: current.messages.slice(-8).map(item => ({ role: item.role, content: item.content })), runs }, signal,
    access, scope, assertCurrent, files)
    let result: ArrangementDiscussionIntent
    if (input.attachmentRefs?.length) {
      if (!access || !input.attachmentSessionId || !this.deps.attachments) {
        throw new AppError('INVALID_STATE', { message: '当前工作无法读取附件，请检查工作目录或移除附件。' })
      }
      result = await this.deps.attachments.withDiscussionInputs(scope, task.id, input.attachmentSessionId,
        input.attachmentRefs, signal, vision, interpret)
    } else result = await interpret()
    const intent = arrangementDiscussionIntentSchema.parse(result)
    signal.throwIfAborted()
    assertCurrent()
    const response = intent.kind === 'clarify' ? intent.question : intent.response
    const assistantMessage = { id: `${input.requestId}-reply`, role: 'assistant' as const, content: response, createdAt: Date.now(), action: intent }
    const view = { taskId: rootTaskId, messages: [...current.messages, userMessage, assistantMessage].slice(-200) }
    return this.groupWrites.run(this.groupKey(scope, rootTaskId), async () => {
      assertCurrent()
      await this.idleDiscussionGroup(scope, rootTaskId, task.id, assertCurrent)
      await discussion.store.save(scope, view)
      assertCurrent()
      await this.deps.taskManager.recordArrangementDiscussionActivity(task.id, assistantMessage.createdAt, assertCurrent)
      return view
    })
  }

  async pause(taskId: string): Promise<void> {
    await this.requireTask(taskId)
    const stop = async () => (await this.deps.execution()).pauseTask(taskId)
    if (await this.isConversation(taskId) && this.deps.conversationQueue) await this.deps.conversationQueue.cancel(taskId, stop)
    else await stop()
  }

  async cancel(taskId: string, reason?: string, confirmationToken?: string | null): Promise<import('../../src/shared/conversation-queue').ConversationStopConfirmation | undefined> {
    await this.requireTask(taskId)
    const stop = async () => (await this.deps.execution()).cancelTask(taskId, reason)
    if (await this.isConversation(taskId) && this.deps.conversationQueue) return this.deps.conversationQueue.cancel(taskId, stop, confirmationToken)
    await stop()
  }

  /** Media records retain receipts; ordinary running-task deletion is guarded inside TaskManager's commit. */
  async delete(taskId: string): Promise<void> {
    return this.withTaskGroup(taskId, 'delete', () => this.deleteOnce(taskId))
  }

  private async deleteOnce(taskId: string): Promise<void> {
    const scope = this.scope()
    if (this.deps.beforeDeleteScriptJobs && !(await this.deps.taskManager.getTask(taskId))?.activeRunId) {
      this.assertScope(scope)
      await this.deps.beforeDeleteScriptJobs(taskId, scope)
      this.assertScope(scope)
    }
    if (await this.deps.media?.archiveIfMedia(taskId)) {
      this.assertScope(scope)
      this.deps.taskManager.hideTaskRecord(taskId, scope)
      await this.deps.releaseTaskResources?.(taskId, scope)
      return
    }
    if (!await this.deps.taskManager.deleteTask(taskId)) {
      const task = await this.deps.taskManager.getTask(taskId)
      this.assertScope(scope)
      const message = task?.activeRunId
        ? '任务正在执行，无法删除。'
        : '工作状态已变化，无法删除，请刷新后重试。'
      throw new AppError('INVALID_STATE', { message })
    }
    await this.deps.releaseTaskResources?.(taskId, scope)
  }

  async deleteExecutionGroup(taskId: string): Promise<void> {
    const scope = this.scope()
    await this.requireTask(taskId)
    const metadata = await this.deps.taskMetadataStore.load(scope, taskId)
    const rootTaskId = metadata?.executionGroup?.rootTaskId ?? taskId
    this.assertScope(scope)
    const group = this.groupKey(scope, rootTaskId)
    return this.groupWrites.run(group, async () => {
      this.assertScope(scope)
      const members = await this.executionMembers(scope, rootTaskId)
      this.assertScope(scope)
      if (!members.length) throw new AppError('NOT_FOUND')
      if (members.some(({ task }) => task.activeRunId || task.status === 'running' || task.status === 'waiting_approval')) {
        throw new AppError('INVALID_STATE', { message: '任务正在执行，无法删除。' })
      }
      const archived: string[] = []
      this.cancelDiscussions(group)
      for (const { task } of members) {
        await this.deps.beforeDeleteScriptJobs?.(task.id, scope)
        this.assertScope(scope)
        if (await this.deps.media?.archiveIfMedia(task.id)) archived.push(task.id)
        this.assertScope(scope)
      }
      if (!await this.deps.taskManager.deleteTaskRecords(members.map(item => item.task.id), archived, scope)) {
        throw new AppError('INVALID_STATE', { message: '工作状态已变化，无法删除，请刷新后重试。' })
      }
      await Promise.all(members.map(({ task }) => this.deps.releaseTaskResources?.(task.id, scope)))
    })
  }

  async scriptJobs() {
    const scope = this.scope()
    const jobs = await this.deps.scriptJobs?.() ?? []
    this.assertScope(scope)
    return jobs
  }

  async controlScriptJob(input: { taskId: string; jobId: string; action: 'promote' | 'stop' }): Promise<boolean> {
    const scope = this.scope()
    await this.requireTask(input.taskId)
    this.assertScope(scope)
    return await this.deps.controlScriptJob?.(input.taskId, input.jobId, input.action) ?? false
  }

  async updateDetails(taskId: string, input: { title?: string; pinned?: boolean }): Promise<TaskReadView> {
    const scope = this.scope()
    const updated = await this.deps.taskManager.updateTaskDetails(taskId, input)
    this.assertScope(scope)
    const projected = await this.projectTask(scope, updated)
    this.assertScope(scope)
    return projected
  }

  // ── 查询 ────────────────────────────────────────────────────────────────────

  async get(taskId: string): Promise<TaskReadView> {
    return this.stableRead(async scope => this.projectTask(scope, await this.requireTask(taskId)))
  }

  async list(): Promise<TaskReadView[]> {
    return this.stableRead(async scope => {
      const tasks = await this.deps.taskManager.getAllTasks()
      const visible = await Promise.all(tasks.map(async task => {
        try {
          return await this.deps.media?.isArchived?.(task.id) ? null : task
        } catch (error) {
          if (error instanceof AppError || error instanceof TaskScopeError) throw error
          // An unreadable archive marker hides only its own record, as on initial load.
          return null
        }
      }))
      return Promise.all(visible.filter(task => task !== null).map(task => this.projectTask(scope, task)))
    })
  }

  async stats(): Promise<ClientTaskStats> {
    return this.deps.taskManager.getTaskStats()
  }

  async prepareDirectorySelection(currentPath?: string): Promise<string> {
    this.scope()
    return this.deps.taskManager.prepareDirectorySelection(currentPath)
  }

  async getDefaultWorkspaceDirectory(): Promise<string | null> {
    this.scope()
    return this.deps.taskManager.getDefaultWorkspaceDirectory()
  }

  async setDefaultWorkspaceDirectory(path: string | null): Promise<void> {
    this.scope()
    await this.deps.taskManager.setDefaultWorkspaceDirectory(path)
  }

  async messages(taskId: string): Promise<ClientTaskMessage[]> {
    return this.stableRead(async scope => {
      const task = await this.requireTask(taskId)
      this.assertScope(scope)
      if (task.wechatOrigin) {
        const store = new ConversationContextStore(this.deps.taskRunStore.getTaskDir(scope, taskId))
        const messages = await store.listMessages()
        return messages.flatMap(({ id, runId, taskId: messageTaskId, role, content, createdAt }) =>
          messageTaskId === taskId && (role === 'user' || role === 'assistant') ? [{ id, runId, role, content, createdAt }] : [])
      }
      const { attachments, workPlans } = this.deps
      return projectTaskMessages({
        listRuns: id => this.deps.taskRunStore.list(scope, id),
        getTimeline: (id, runId) => this.deps.taskRunStore.events.getTimeline(scope, id, runId),
        legacyGeneralRuns: runs => this.legacyGeneralRuns(scope, taskId, runs),
      }, taskId, task.prompt, attachments && workPlans && !task.scheduledOrigin ? {
        createdAt: task.createdAt,
        loadAttachments: async () => {
          const plan = await workPlans.get(scope, taskId)
          this.assertScope(scope)
          const refs = plan?.mode === 'conversation' ? plan.inputSnapshot?.attachments : undefined
          return refs?.length ? attachments.listTaskInputViews(scope, taskId, refs) : []
        },
      } : undefined)
    })
  }

  async preserveConversationReplyAuthors(scope: TaskOwnerScope, plan: WorkPlan): Promise<void> {
    this.assertScope(scope)
    const runs = (await this.deps.taskRunStore.list(scope, plan.id)).sort((a, b) => a.startedAt - b.startedAt)
    const legacy = runs.filter(run => !run.replyAuthor)
    if (!legacy.length) return
    const generalRuns = await this.legacyGeneralRuns(scope, plan.id, runs, plan)
    for (const run of legacy) {
      this.assertScope(scope)
      const author = taskRunReplyAuthor(run, generalRuns)
      if (author) await this.deps.taskRunStore.setReplyAuthorIfMissing(scope, plan.id, run.id, author)
    }
  }

  private async legacyGeneralRuns(scope: TaskOwnerScope, taskId: string, runs: readonly TaskRunRecord[],
    plan?: WorkPlan | null): Promise<ReadonlySet<string>> {
    const generalRuns = new Set<string>()
    plan ??= await this.deps.workPlans?.get(scope, taskId, { readOnly: true })
    if (plan?.mode !== 'conversation' || !plan.conversation) return generalRuns
    const metadata = await this.deps.taskMetadataStore?.load(scope, taskId)
    if (plan.conversation.kind === 'general' && metadata?.kind === 'conversation' && !metadata.participantSubscriptionIds.length) {
      return new Set(runs.map(run => run.id))
    }
    const draft = await this.deps.conversationDrafts?.get(scope, plan.sourceDraftId)
    if (draft?.confirmedWorkPlanId !== taskId || draft.mode !== 'conversation' || draft.conversation?.kind !== 'general') return generalRuns

    // The confirmed draft records the first responder. Later runs that used a subscription
    // never selected for employee mode also belong to the general assistant.
    if (runs[0]) generalRuns.add(runs[0].id)
    if (metadata?.kind === 'conversation') {
      const participants = new Set(metadata.participantSubscriptionIds)
      if (plan.conversation.kind !== 'general') {
        for (const participant of plan.conversation.participants) participants.add(participant.subscriptionId)
      }
      for (const run of runs) if (!participants.has(run.subscriptionId)) generalRuns.add(run.id)
    }
    return generalRuns
  }

  async listRuns(taskId: string): Promise<TaskRunRecord[]> {
    await this.requireTask(taskId)
    return this.deps.taskRunStore.list(this.scope(), taskId)
  }

  async contextUsage(taskId: string): Promise<import('../../src/shared/context-usage').ContextUsage | null> {
    const scope = this.scope()
    await this.requireTask(taskId)
    this.assertScope(scope)
    const usage = await (await this.deps.execution()).getContextUsage?.(taskId) ?? null
    this.assertScope(scope)
    return usage
  }

  async getRun(taskId: string, runId: string): Promise<TaskRunRecord> {
    await this.requireTask(taskId)
    const run = await this.deps.taskRunStore.get(this.scope(), taskId, runId)
    if (!run) throw new AppError('NOT_FOUND', { message: '未找到该执行记录。' })
    return run
  }

  async timeline(taskId: string, runId: string): Promise<TaskExecutionEvent[]> {
    const scope = this.scope()
    const task = await this.requireTask(taskId)
    this.assertScope(scope)
    // Admission publishes the queued run ID before the executor creates its record.
    const run = await this.deps.taskRunStore.get(scope, taskId, runId)
    this.assertScope(scope)
    if (!run) {
      if (task.status === 'pending' && task.activeRunId === runId) return []
      throw new AppError('NOT_FOUND', { message: '未找到该执行记录。' })
    }
    const timeline = await this.deps.taskRunStore.events.getTimeline(scope, taskId, runId)
    this.assertScope(scope)
    const events = run.executionKind === 'arrangement' || run.arrangementNodeId ? timeline
      : timeline.map(event => projectModelThinking(event) ?? event)
    if (!this.deps.runSnapshots || !events.some(needsRunSkillDisplay)) return events
    // Older events only stored the read path; recover display fields without reading the skill file.
    const snapshot = await this.deps.runSnapshots.getSnapshot(scope, taskId, runId).catch(() => null)
    this.assertScope(scope)
    if (snapshot?.subscriptionId !== run.subscriptionId || !snapshot?.runtimeSnapshot) return events
    return events.map(runSkillDisplay(snapshot.runtimeSnapshot))
  }

  // ── 内部 ────────────────────────────────────────────────────────────────────

  /** 唯一的 scope 取用点，失效清理进行中也在这里被拒（C7）。 */
  private scope(): TaskOwnerScope {
    return requireScope(this.deps.scope)
  }

  private assertScope(expected: TaskOwnerScope): void {
    const current = this.scope()
    if (current.memberId !== expected.memberId || current.enterpriseId !== expected.enterpriseId) {
      throw new AppError('AUTH_REQUIRED')
    }
  }

  private async stableRead<T>(read: (scope: TaskOwnerScope) => Promise<T>): Promise<T> {
    const scope = this.scope()
    for (;;) {
      const version = await this.creationGate.waitForIdle(scope)
      this.assertScope(scope)
      const result = await read(scope)
      this.assertScope(scope)
      if (this.creationGate.isStable(scope, version)) return result
    }
  }

  private async diagnose<T>(read: (() => Promise<JsonReadDiagnostic<T>>) | undefined): Promise<JsonReadDiagnostic<T>> {
    if (!read) return { state: 'unavailable' }
    try {
      return await read()
    } catch {
      return { state: 'unavailable' }
    }
  }

  private async projectTask(scope: TaskOwnerScope, task: ClientTask): Promise<TaskReadView> {
    if (this.creationGate.hasFailed(scope, task.id)) return { ...task, workType: { state: 'unavailable' } }
    if (task.wechatOrigin) return { ...task, workType: { state: 'resolved', kind: 'conversation' } }
    const plans = this.deps.workPlans
    const [metadata, plan] = await Promise.all([
      this.diagnose(() => this.deps.taskMetadataStore.diagnose(scope, task.id)),
      this.diagnose(plans?.diagnose ? () => plans.diagnose!(scope, task.id) : undefined),
    ])
    const group = metadata.state === 'found' ? metadata.value.executionGroup : undefined
    const executionGroup = group && {
      rootTaskId: group.rootTaskId, number: group.number,
      ...(group.requestId.endsWith('-reply') ? { discussionMessageId: group.requestId } : {}),
    }
    return { ...task, ...(executionGroup ? { executionGroup } : {}), workType: resolveWorkType(metadata, plan, task.prompt, task.scheduledOrigin) }
  }

  private async requireTask(taskId: string): Promise<ClientTask> {
    const task = await this.deps.taskManager.getTask(taskId)
    if (!task) throw new AppError('NOT_FOUND', { message: '未找到该任务。' })
    return task
  }

  /**
   * 员工必须当下可用才放行。授权顺带把技能备好，结果由运行时在入队时复用（C4）。
   * `subscriptionId` 为空说明任务没绑定员工——那是数据问题，同样不能跑。
   *
   * 当前错误码表仍使用 `INVALID_ARGUMENT` 表达无效员工选择；更细的错误码需要独立的
   * 对外协议变更，不能在本服务内悄悄改变。
   */
  private async requireAuthorizedEmployee(subscriptionId: string | null | undefined): Promise<void> {
    if (!subscriptionId || !await this.deps.employees.authorize(subscriptionId)) {
      throw new AppError('INVALID_ARGUMENT', { details: { reason: 'employee-unavailable' } })
    }
  }

  private async isConversation(taskId: string): Promise<boolean> {
    if (this.deps.conversationQueue) {
      const type = (await this.get(taskId)).workType
      if (type.state !== 'resolved') throw new AppError('INVALID_STATE')
      return type.kind === 'conversation'
    }
    const metadata = await this.deps.taskMetadataStore.load(this.scope(), taskId)
    return metadata?.kind === 'conversation'
  }
}


