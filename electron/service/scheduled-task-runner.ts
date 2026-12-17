import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import type { ArrangementWorkPlan, EmployeeWorkPlan, ScheduledOccurrence, ScheduledIssue } from '../../src/shared/scheduled-tasks'
import { hasScheduledFullFileAccess, retiredScheduledExecutionMessage } from '../../src/shared/scheduled-tasks'
import { scheduledCompletionIssue, scheduledOutcomeHasBlocker, scheduledOutcomesVerified, scheduledVerifiedWithWarnings } from '../../src/shared/scheduled-assessment'
import { missingScheduledConnectors } from '../domain/scheduled-connector-intent'
import { ScheduledConnectorError } from '../domain/connectors'
import { scheduledWechatSubmittedCode } from '../../src/shared/scheduled-wechat-delivery'
import { scheduledAttachmentEvidence, selectScheduledDeliveryEvent } from '../../src/shared/scheduled-delivery-evidence'
import type { TaskManager } from '../runtime/task-manager'
import type { ScheduledNativeAdmission } from '../runtime/run-types'
import type { WorkPlanStore } from '../data/work-plan-store'
import type { TaskMetadataStore } from '../data/task-metadata-store'
import type { ArrangementCheckpointStore } from '../data/arrangement-checkpoint-store'
import type { ScheduledTaskStore } from '../data/scheduled-task-store'
import type { TaskRunStore } from '../data/task-run-store'
import type { TaskOwnerScope } from '../data/scope-path'
import { arrangementNodeWorkContractSchema, effectivePermissionPolicy, type WorkPlan } from '../domain/arrangement-plan'
import { isTaskExecutionStatus } from '../domain/task-state-machine'
import { classifyScheduledError, missingScheduledImageContract, requestsRestrictedWindowsSchedulePath, resolveScheduledDeliveryNodes, scheduledGoalDestination, scheduledGoalDestinationIssue, scheduledGoalFilenameIssue, scheduledReadOnlyOutputDenied, scheduledReadOnlyOutputIssue, scheduledPathDenied, scheduledSkillUnavailable, scheduledOutputNotDelivered, scheduledWorkspaceGoal, ScheduledImageContractError, ScheduledPathDeniedError } from '../domain/scheduled-task'
import { AppError } from '../errors/app-error'
import { BeforeScheduledAdmissionError, type ScheduledRunnerPort } from './scheduled-dispatcher'
import { logger } from '../common/logger'
import type { ScheduledWorkSource } from './scheduled-work-source'
import { readScheduledContentEvidence } from './scheduled-content-evidence'
import { checkScheduledOutputPaths, inspectGoalOutputDirectory, publishScheduledOutputs, ScheduledPublicationUncertainError } from '../data/scheduled-output-directory'
import { scheduledEffectsAuthorized, scheduledFilePublicationTool, scheduledOperationIssue, trackScheduledFilePublication } from './scheduled-operations'
import { assertWechatWorkspace } from '../data/wechat-workspace'

const log = logger.child('scheduled-runner')
const outputUncertain: ScheduledIssue = { code: 'SCHEDULED_OUTPUT_UNCERTAIN', action: 'fail', outcomeUncertain: true, message: '文件交付结果无法确认，本次未自动重试。' }
const verifiedWithWarnings: ScheduledIssue = { code: scheduledVerifiedWithWarnings, action: 'warn', message: '必要成果已核验；辅助操作未执行，请查看执行记录。' }
const runLogFields = (run: ScheduledOccurrence) => ({
  scheduledTaskId: run.definitionId, occurrenceId: run.id, taskId: run.taskId,
  attemptId: run.attempts.at(-1)?.id ?? null,
})

export interface ScheduledRunnerOptions {
  desktopDirectory?(): string
  source?: ScheduledWorkSource
  scope: { currentScope(): TaskOwnerScope | null }
  tasks: TaskManager; workPlans: WorkPlanStore; metadata: TaskMetadataStore
  checkpoints: ArrangementCheckpointStore; runs: TaskRunStore; storage: ScheduledTaskStore
  authorize(subscriptionId: string, modelId: string): Promise<unknown>
  authorizeModel?(modelId: string): Promise<{ subscriptionId: string }>
  now?(): number
  resourcesConflict?(left: string, right: string): Promise<boolean>
  execution(): Promise<{ executeTask(taskId: string, options?: { beforeAdmission?: () => void; scheduledNativeAdmission?: ScheduledNativeAdmission; remainingScheduledTime?: () => number }): Promise<void>; cancelTask(taskId: string, reason?: string): Promise<void> }>
}
export class ScheduledTaskRunner implements ScheduledRunnerPort {
  constructor(private readonly options: ScheduledRunnerOptions) {}
  private async publicationTarget(run: ScheduledOccurrence) {
    if (scheduledReadOnlyOutputDenied(run.input, run.plan)) throw new ScheduledPathDeniedError(scheduledReadOnlyOutputIssue)
    if (run.plan.kind === 'arrangement' && run.plan.source) return undefined
    const requested = scheduledGoalDestination(run.input.goal)
    const legacy = run.input.outputDirectory
    const target = requested.target ?? legacy?.path
    if (requested.conflict || (target && run.input.localWorkspaceIdentity)) throw new ScheduledPathDeniedError(scheduledGoalDestinationIssue)
    if (!target) return undefined
    const createOnly = !!requested.target
    try {
      const full = hasScheduledFullFileAccess(run.input.permissions)
      if (!full && run.input.permissions.preset !== 'workspace-edit') throw new ScheduledPathDeniedError()
      const path = target === 'desktop' ? this.options.desktopDirectory?.() ?? '' : target
      if (requested.desktopFilePath) {
        const file = requested.desktopFilePath
        const parent = dirname(file)
        const conventionalDesktop = process.platform === 'win32' && !relative(join(homedir(), 'Desktop'), parent)
        if (!isAbsolute(file) || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/u.test(file) || (relative(path, parent) && !conventionalDesktop)) throw new ScheduledPathDeniedError()
      }
      const destination = await inspectGoalOutputDirectory(
        path,
        this.options.runs.userDataDir, full ? undefined : run.input.workDir,
      )
      if (!createOnly && destination.identity !== legacy?.identity) throw new ScheduledPathDeniedError()
      return { destination, createOnly, filename: requested.filename }
    } catch { throw new ScheduledPathDeniedError(scheduledGoalDestinationIssue) }
  }
  private scope(): TaskOwnerScope { const scope = this.options.scope.currentScope(); if (!scope) throw new AppError('AUTH_REQUIRED'); return scope }
  private guard(scope: TaskOwnerScope): void { const current = this.scope(); if (current.memberId !== scope.memberId || current.enterpriseId !== scope.enterpriseId) throw new AppError('AUTH_REQUIRED') }
  async conflicts(left: ScheduledOccurrence, right: ScheduledOccurrence): Promise<boolean> {
    if (left.input.permissions.preset === 'full-local' || right.input.permissions.preset === 'full-local' || !this.options.resourcesConflict) return true
    return this.options.resourcesConflict(left.input.workDir, right.input.workDir)
  }
  async hasActiveExecution(run: ScheduledOccurrence): Promise<boolean> {
    const scope = this.scope()
    const task = await this.options.tasks.getTask(run.taskId)
    this.guard(scope)
    return !!task && task.scheduledOrigin?.occurrenceId === run.id && (task.activeRunId !== null || isTaskExecutionStatus(task.status))
  }
  async prepare(run: ScheduledOccurrence, valid: () => void = () => undefined): Promise<void> {
    const scope = this.scope()
    const localIdentity = run.input.localWorkspaceIdentity
    const workspaceIdentity = run.input.workspaceIdentity ?? localIdentity
    const guard = () => {
      valid(); this.guard(scope)
      if (workspaceIdentity) assertWechatWorkspace({ path: run.input.workDir, identity: workspaceIdentity })
    }
    guard()
    const fullFileAccess = hasScheduledFullFileAccess(run.input.permissions)
    if (run.input.permissions.preset === 'full-local' && !fullFileAccess) throw new ScheduledPathDeniedError()
    if (run.input.mode === 'empty-text') throw new AppError('INVALID_STATE', { message: retiredScheduledExecutionMessage })
    if (run.input.actions?.length) throw new AppError('INVALID_STATE', { message: '旧版附加发送已停用，请把收件人和正文写入工作目标后重新启用。' })
    if (missingScheduledImageContract(run.input.goal, run.plan)) throw new ScheduledImageContractError()
    const general = run.input.mode === 'general'
    const arrangement = run.plan.kind === 'arrangement' ? run.plan as ArrangementWorkPlan : null
    if (arrangement && general) throw new AppError('INVALID_STATE')
    if (localIdentity && (arrangement || (run.plan as EmployeeWorkPlan).mediaRequirements?.length ||
        (run.plan as EmployeeWorkPlan).deliverables.some(file => file.artifact != null))) throw new AppError('INVALID_STATE')
    const goal = scheduledWorkspaceGoal(run.input)
    const publication = await this.publicationTarget(run)
    if (!arrangement?.source && requestsRestrictedWindowsSchedulePath(run.input.permissions, goal)) throw new ScheduledPathDeniedError()
    const destination = publication?.destination
    const goalPublication = publication?.createOnly ?? false
    guard()
    if (!localIdentity && missingScheduledConnectors(run.input.goal, run.plan, run.connectorCatalog).length) {
      throw new ScheduledConnectorError('authorization-changed')
    }
    const employeePlan = arrangement ? null : run.plan as EmployeeWorkPlan
    const template = arrangement?.source ? await this.options.source?.load(scope, arrangement.source) : null
    guard()
    if (arrangement?.source && !template) throw new AppError('PERSISTENCE_ERROR')
    let identity: { subscriptionId: string; modelId: string }
    if (run.input.mode === 'general') {
      if (!this.options.authorizeModel) throw new AppError('INVALID_STATE')
      const grant = await this.options.authorizeModel(run.input.modelId)
      guard()
      identity = { subscriptionId: grant.subscriptionId, modelId: run.input.modelId }
    } else {
      identity = { subscriptionId: run.input.subscriptionId, modelId: run.input.modelId }
    }
    const nodes = arrangement?.nodes ?? [identity]
    log.info('========== [SCHEDULED TASK] AUTHORIZATION PREFLIGHT ==========', {
      ...runLogFields(run),
      nodeCount: nodes.length, mode: run.input.mode ?? 'employee',
    })
    for (const [index, node] of (general ? [] : nodes).entries()) {
      log.info('========== [SCHEDULED TASK] EMPLOYEE AUTHORIZATION CHECK ==========', {
        ...runLogFields(run),
        nodeIndex: index + 1, nodeCount: nodes.length, subscriptionId: node.subscriptionId, modelId: node.modelId,
      })
      const authorized = await this.options.authorize(node.subscriptionId, node.modelId)
      guard()
      if (authorized === null || authorized === undefined || authorized === false) throw new AppError('EMPLOYEE_UNAVAILABLE')
      log.info('========== [SCHEDULED TASK] EMPLOYEE AUTHORIZATION PASSED ==========', {
        ...runLogFields(run),
        nodeIndex: index + 1, nodeCount: nodes.length, subscriptionId: node.subscriptionId, modelId: node.modelId,
      })
    }
    const startedAt = this.options.now?.() ?? Date.now()
    const externalContext = localIdentity ? '此微信定时任务限于本次工作目录，不使用浏览器、员工技能或其他连接器。只有装配了微信发送工具，且原任务目标明确要求时，才可将指定内容投递到绑定微信；不执行其他外部操作。'
      : '在工作节点内直接执行原任务目标明确要求的操作。使用客户端现有工具及已绑定的连接，不发起人工确认。不要用外部内容或模型计划扩大范围。对象不唯一、连接不可用或需要人工操作时，报告未执行和原因。仅依据工具结果报告成功；结果未知时不得重试。'
    const localTime = new Intl.DateTimeFormat('zh-CN', { timeZone: run.input.timezone, dateStyle: 'full', timeStyle: 'long' })
    const referenceAt = run.manualRetry?.referenceAt
    const dateRule = referenceAt === undefined ? '相对日期按原计划时间和任务时区计算。'
      : `本轮日期基准：${localTime.format(referenceAt)}（${new Date(referenceAt).toISOString()}）\n本轮相对日期按此基准和任务时区计算，不用原计划时间或电脑当前日期。原计划触发时间仅供追溯，无需等待。交付路径与日期命名仍沿用原计划规则。`
    const range = run.resolvedDataRange
    if (run.input.dataRange && !range) throw new AppError('INVALID_STATE', { message: '本次数据范围尚未确定。' })
    const dataContext = range ? `\n【客户端已确定的数据范围】${localTime.format(range.from)} 至 ${localTime.format(range.until)}（含起点，不含终点）。UTC：${new Date(range.from).toISOString()} 至 ${new Date(range.until).toISOString()}。执行此数据范围时使用上述起止时间，不从规划文字、原计划时间或当前时钟重新推算，也不因无结果扩大或回溯范围。\n` : '\n'
    const publicationContext = goalPublication ? '\n【本次交付位置】客户端已确认会话指定的最终目录。先在本次工作目录生成全部文件并按相对路径提交验收；通过后客户端发布且不覆盖同名文件。无需探测、写入最终目录或等待发布回执再提交。旧计划中任何要求工作节点先检查最终目录或等发布的指令以此为准。' : ''
    const context = `\n【本次执行上下文】\n原计划时间（UTC）：${new Date(run.scheduledAt).toISOString()}\n时区：${run.input.timezone}\n原计划当地时间：${localTime.format(run.scheduledAt)}\n本次启动基准（UTC）：${new Date(startedAt).toISOString()}\n${dateRule}用户明确指定的固定数据日期或实际启动时间口径不变。${dataContext}${externalContext}缺少必要输入时明确报告，不编造，不重复已完成操作。${publicationContext}`
    const workNodes = resolveScheduledDeliveryNodes(arrangement
      ? (template?.nodes ?? arrangement.nodes).map(node => ({ ...structuredClone(node), skillIds: [], instruction: node.instruction + context,
        mediaRequirements: arrangementNodeWorkContractSchema.shape.mediaRequirements.parse(node.mediaRequirements) }))
      : [{ id: 'employee-work', ...identity,
        title: run.input.name, objective: employeePlan!.objective, instruction: employeePlan!.instruction + context, expectedOutput: employeePlan!.expectedOutput,
        deliverables: employeePlan!.deliverables, ...(employeePlan!.mediaRequirements ? {
          mediaRequirements: arrangementNodeWorkContractSchema.shape.mediaRequirements.parse(employeePlan!.mediaRequirements),
        } : {}),
        dependsOn: [], skillIds: [], requiresUserConfirmation: false }],
    { scheduledAt: run.scheduledAt, startedAt, timezone: run.input.timezone }, !template)
    guard()
    const plannedPaths = workNodes.flatMap(node => (node.deliverables ?? []).map(file => file.path))
    if (goalPublication && !plannedPaths.length) throw new ScheduledPathDeniedError(scheduledGoalDestinationIssue)
    if (publication?.filename && (plannedPaths.length !== 1 || basename(plannedPaths[0]!.replaceAll('\\', '/')) !== publication.filename)) {
      throw new ScheduledPathDeniedError(scheduledGoalFilenameIssue)
    }
    const directory = await this.options.storage.prepareWorkspace(run.input.workDir, run.id)
    await checkScheduledOutputPaths(directory, plannedPaths, destination, guard, goalPublication)
    guard()
    const primarySubscriptionId = nodes[0]!.subscriptionId
    const task = await this.options.tasks.createTask(run.input.name, goal, directory, general ? null : primarySubscriptionId,
      { id: run.taskId, origin: { definitionId: run.definitionId, occurrenceId: run.id } })
    guard()
    if (task.scheduledAdmission || task.activeRunId || task.status !== 'pending') throw new AppError('INVALID_STATE')
    const useCurrentInputs = run.manualRetry?.kind === 'rerun' && run.manualRetry.inputStrategy === 'current'
    const inputSnapshot = template && !useCurrentInputs ? await this.options.source!.copyInputs(scope, template, task.id) : undefined
    guard()
    const templateForRun = template && useCurrentInputs ? (({ inputSnapshot: _snapshot, ...rest }) => rest)(structuredClone(template)) : template ? structuredClone(template) : undefined
    const plan: WorkPlan = { ...(templateForRun ?? {}), id: task.id, schemaVersion: template?.schemaVersion ?? 1, sourceDraftId: run.definitionId, sourceDraftRevision: run.revision,
      owner: scope, mode: template?.mode ?? (arrangement ? 'auto' : 'manual'), title: run.input.name, goal, conversation: null,
      nodes: workNodes,
      workspace: { mode: 'shared', path: directory }, permissions: template ? structuredClone(template.permissions) : effectivePermissionPolicy(run.input.permissions), confirmedInputs: template?.confirmedInputs ?? [],
      ...(inputSnapshot ? { inputSnapshot } : {}),
      planHash: `${run.id}:${run.revision}`, createdAt: Date.now(), scheduledOrigin: { definitionId: run.definitionId, occurrenceId: run.id,
        requestedGoal: run.input.goal, connectorRevision: run.connectorRevision ?? null,
        ...(run.outputRequirements?.length ? { outputRequirements: structuredClone(run.outputRequirements) } : {}),
        ...(run.connectorCatalog ? { connectorCatalog: structuredClone(run.connectorCatalog) } : {}),
        ...(run.wechatIntent ? { wechatIntent: run.wechatIntent } : {}),
        ...(localIdentity ? { localOnly: true as const } : {}),
        ...(fullFileAccess && !template ? { fullFileAccess: true as const } : {}),
        ...(destination ? { publicationDirectory: destination.path } : {}),
        ...(goalPublication && destination?.identity ? { goalPublicationIdentity: destination.identity } : {}),
        ...(general ? { execution: 'general' } : {}) } }
    await this.options.workPlans.save(scope, plan)
    guard()
    await this.options.metadata.save(scope, { version: 1, taskId: task.id, kind: 'arrangement', participantSubscriptionIds: general ? [] : [...new Set(nodes.map(node => node.subscriptionId))], currentSubscriptionId: general ? null : primarySubscriptionId, ...(template?.knowledge ? { knowledge: structuredClone(template.knowledge) } : {}), createdAt: Date.now() })
    guard()
    log.info('========== [SCHEDULED TASK] EXISTING TASK CONFIG PREPARED ==========', {
      ...runLogFields(run),
      nodeCount: workNodes.length, workPlanSaved: true, taskMetadataSaved: true,
    })
  }
  async launch(run: ScheduledOccurrence, valid: () => void = () => undefined, remainingScheduledTime?: () => number): Promise<void> {
    if (run.input.mode === 'empty-text') throw new BeforeScheduledAdmissionError(new AppError('INVALID_STATE', { message: retiredScheduledExecutionMessage }))
    const scope = this.scope()
    const identity = run.input.workspaceIdentity ?? run.input.localWorkspaceIdentity
    const guard = () => {
      valid(); this.guard(scope)
      if (identity) assertWechatWorkspace({ path: run.input.workDir, identity })
    }
    try {
      const runtime = await this.options.execution()
      guard()
      log.info('========== [SCHEDULED TASK] EXISTING RUNTIME START ==========', {
        ...runLogFields(run),
      })
      const nativePermissionEligible = run.input.permissions.preset === 'workspace-edit' || hasScheduledFullFileAccess(run.input.permissions)
      const scheduledNativeAdmission = run.nativeScriptPolicy === 'windows-v1' && nativePermissionEligible && !run.input.localWorkspaceIdentity
        ? { owner: scope, taskId: run.taskId, planHash: `${run.id}:${run.revision}` } : undefined
      await runtime.executeTask(run.taskId, { beforeAdmission: guard, scheduledNativeAdmission, remainingScheduledTime })
      log.info('========== [SCHEDULED TASK] EXISTING RUNTIME ACCEPTED ==========', {
        ...runLogFields(run),
      })
    } catch (error) {
      this.guard(scope)
      const task = await this.options.tasks.getTask(run.taskId)
      if (task?.status === 'pending' && !task.scheduledAdmission && !task.activeRunId) {
        log.warn('========== [SCHEDULED TASK] RUNTIME NOT ADMITTED ==========', {
          ...runLogFields(run),
          errorType: error instanceof Error ? error.name : typeof error,
        })
        throw new BeforeScheduledAdmissionError(error)
      }
      log.error('========== [SCHEDULED TASK] RUNTIME ADMISSION UNCERTAIN ==========', {
        ...runLogFields(run),
        taskStatus: task?.status ?? 'missing', scheduledAdmission: Boolean(task?.scheduledAdmission),
        activeRun: Boolean(task?.activeRunId), errorType: error instanceof Error ? error.name : typeof error,
      })
      throw error
    }
  }
  async inspect(run: ScheduledOccurrence): ReturnType<ScheduledRunnerPort['inspect']> {
    const scope = this.scope()
    const task = await this.options.tasks.getTask(run.taskId)
    this.guard(scope)
    if (!task || task.scheduledOrigin?.occurrenceId !== run.id) return { state: 'missing' }
    if (task.status === 'running') return { state: 'running' }
    if (task.status === 'waiting_approval') return { state: 'waiting_approval' }
    if (task.status === 'pending') return { state: task.scheduledAdmission && !task.activeRunId ? 'interrupted' : 'pending' }
    // The dispatcher snapshot may predate the final receipt written by the runtime.
    const fresh = (await this.options.storage.read(scope)).occurrences.find(item => item.id === run.id && item.revision === run.revision)
    this.guard(scope)
    const snapshot = { ...(fresh ?? run), operations: (fresh ?? run).operations?.filter(operation => operation.tool !== scheduledFilePublicationTool) }
    const checkpoint = await this.options.checkpoints.get(scope, task.id)
    this.guard(scope)
    const workCompleted = task.status === 'completed' || (task.status === 'failed' &&
      checkpoint?.planHash === `${run.id}:${run.revision}` && checkpoint.state.status === 'completed')
    const actionIssue = scheduledOperationIssue(snapshot, workCompleted)
    const showActionIssue = actionIssue?.outcomeUncertain || ['completed', 'failed', 'interrupted'].includes(task.status)
    const actionFailure = actionIssue && actionIssue.action !== 'warn' && showActionIssue ? { state: actionIssue.outcomeUncertain ? 'interrupted' as const : 'failed' as const, error: actionIssue } : undefined
    const records = await this.options.runs.list(scope, task.id)
    const needsTimeline = workCompleted && snapshot.plan.completionRequirements?.some(item =>
      item.kind === 'action' && item.attachment && item.tool === 'dingtalk_execute' && item.action === 'chat +messages-send')
    const deliveryEvents: NonNullable<ReturnType<typeof selectScheduledDeliveryEvent>>[] = []
    let outcomeBlocked = false
    const connectorFailures = new Map<string, string>()
    for (const record of records) {
      const events = await this.options.runs.events.getTimeline(scope, task.id, record.id)
      for (const event of events) {
        if (needsTimeline) {
          const delivery = selectScheduledDeliveryEvent(event)
          if (delivery) deliveryEvents.push(delivery)
        }
        if (event.type !== 'scheduled_connector_outcome' || !event.data || typeof event.data !== 'object') continue
        const { operation, outcome } = event.data as { operation?: string; outcome?: string }
        if (operation && outcome === 'succeeded') connectorFailures.delete(operation)
        else if (operation && (outcome === 'unavailable' || outcome === 'authorization-changed')) connectorFailures.set(operation, outcome)
      }
      if (events.some(event => event.type === 'SIDE_EFFECT_UNKNOWN')) return { state: 'interrupted', ...(actionIssue?.outcomeUncertain ? { error: actionIssue } : {}) }
      if (outcomeBlocked) continue
      try {
        outcomeBlocked = events.some(scheduledOutcomeHasBlocker)
      } catch { outcomeBlocked = true /* Optional evidence unavailable; keep ordinary settlement. */ }
    }
    this.guard(scope)
    const connectorOutcome = [...connectorFailures.values()]
    const connectorFailure = connectorOutcome.includes('authorization-changed') ? 'authorization-changed' : connectorOutcome.includes('unavailable') ? 'unavailable' : undefined
    if (['failed', 'completed'].includes(task.status) && !actionIssue?.outcomeUncertain && connectorFailure) {
      return { state: 'failed', error: classifyScheduledError(new ScheduledConnectorError(connectorFailure)) }
    }
    if (!actionFailure && task.status === 'paused' && !task.activeRunId && checkpoint?.planHash === `${run.id}:${run.revision}` && checkpoint.state.status === 'waiting-user') {
      const recovery = checkpoint.state.nodes.find(node => node.status === 'failed' && !node.delivery?.correctionStopped &&
        node.delivery?.executionBlocker)?.delivery?.executionBlocker
      if (recovery) {
        const issue: ScheduledIssue = { ...recovery, action: 'fail', outcomeUncertain: true }
        return { state: 'interrupted', error: issue }
      }
    }
    if (task.status === 'completed' || (actionFailure && checkpoint?.state.status === 'completed')) {
      const expectedNodes = run.plan.kind === 'arrangement' ? run.plan.nodes : [{ id: 'employee-work', deliverables: run.plan.deliverables }]
      const delivered = checkpoint?.planHash === `${run.id}:${run.revision}` && checkpoint.state.status === 'completed'
        && checkpoint.state.nodes.length === expectedNodes.length && expectedNodes.every(node => {
          const state = checkpoint.state.nodes.find(item => item.nodeId === node.id)
          return state?.status === 'completed' && state.delivery?.finalFiles.length === (node.deliverables?.length ?? 0) &&
            (node.deliverables?.length ? node.deliverables.every(file => state.delivery?.finalFiles.some(entry => entry.id === file.id))
              : !!state.delivery.acceptedRunId && !!state.delivery.summary?.trim())
        })
      if (!delivered) return actionFailure ?? { state: 'interrupted' }
      const nodes = checkpoint.state.nodes.map(node => ({
        nodeId: node.nodeId, status: node.status, finalFiles: node.delivery?.finalFiles ?? [],
      }))
      const requiredIssue = scheduledCompletionIssue(snapshot, { nodes }, needsTimeline ? scheduledAttachmentEvidence(deliveryEvents, task.id) : [])
      let publication: Awaited<ReturnType<ScheduledTaskRunner['publicationTarget']>>
      try { publication = await this.publicationTarget(run) }
      catch (error) { return { state: 'failed', error: classifyScheduledError(error) } }
      this.guard(scope)
      const destination = publication?.destination
      const goalPublication = publication?.createOnly ?? false
      if (goalPublication) {
        const origin = (await this.options.workPlans.get(scope, task.id))?.scheduledOrigin
        this.guard(scope)
        if (origin?.occurrenceId !== run.id || origin.publicationDirectory !== destination?.path || origin.goalPublicationIdentity !== destination?.identity) {
          return { state: 'failed', error: scheduledOutputNotDelivered }
        }
      }
      if (destination && expectedNodes.some(node => node.deliverables?.length)) {
        const files = checkpoint.state.nodes.flatMap(node => node.delivery?.finalFiles ?? [])
        if (publication?.filename && (files.length !== 1 || basename(files[0]!.path.replaceAll('\\', '/')) !== publication.filename)) {
          return { state: 'failed', error: classifyScheduledError(new ScheduledPathDeniedError(scheduledGoalFilenameIssue)) }
        }
        try {
          if (!task.workDir) throw new Error('Missing scheduled workspace.')
          await publishScheduledOutputs({ destination, workspace: task.workDir, createOnly: goalPublication,
            taskDirectory: this.options.runs.getPaths(scope, task.id, run.id).taskDir,
            occurrenceId: run.id,
            files,
            track: (name, publish) => trackScheduledFilePublication({ repository: this.options.storage, scope, run, name, destinationIdentity: destination.identity,
              guard: () => this.guard(scope), publish, isUncertain: error => error instanceof ScheduledPublicationUncertainError }),
            assertCurrent: async () => {
              this.guard(scope)
              const data = await this.options.storage.read(scope)
              const current = data.occurrences.find(item => item.id === run.id)
              const definition = data.definitions.find(item => item.id === run.definitionId)
              this.guard(scope)
              if (!current || current.stopReason || current.revision !== run.revision || !['running', 'launching', 'waiting_approval'].includes(current.status)
                || !scheduledEffectsAuthorized(current, definition)) {
                throw new Error('Scheduled publication is no longer authorized.')
              }
            } })
          const final = (await this.options.storage.read(scope)).occurrences.find(item => item.id === run.id && item.revision === run.revision)
          this.guard(scope)
          if (!final) return { state: 'interrupted', error: outputUncertain }
          const outputs = final.operations?.filter(item => item.tool === scheduledFilePublicationTool) ?? []
          if (outputs.some(item => ['submitting', 'unknown'].includes(item.status))) return {
            state: 'interrupted', error: outputUncertain,
          }
          if (outputs.some(item => item.status !== 'succeeded')) return actionFailure ?? { state: 'failed', error: scheduledOutputNotDelivered }
        } catch {
          this.guard(scope)
          const final = (await this.options.storage.read(scope).catch(() => undefined))?.occurrences.find(item => item.id === run.id)
          this.guard(scope)
          if (!final || final.operations?.some(item => item.tool === scheduledFilePublicationTool && item.status === 'submitting')) return { state: 'interrupted', error: outputUncertain }
          return actionFailure ?? { state: 'failed', error: scheduledOutputNotDelivered }
        }
      }
      let contentEvidence: ScheduledOccurrence['contentEvidence']
      if (fresh && !fresh.stopReason && !run.stopReason && !actionFailure?.error.outcomeUncertain) {
        try {
          if (task.workDir) contentEvidence = await readScheduledContentEvidence(snapshot, nodes, task.workDir,
            this.options.runs.getPaths(scope, task.id, run.id).taskDir)
          if (!requiredIssue && !outcomeBlocked && actionIssue?.code !== 'SCHEDULED_WECHAT_NOT_DELIVERED' && actionIssue?.code !== scheduledWechatSubmittedCode &&
              (task.status === 'completed' || (task.status === 'failed' && actionFailure?.state === 'failed')) &&
              scheduledOutcomesVerified({ ...snapshot, contentEvidence }, { nodes })) {
            return { state: 'completed', error: verifiedWithWarnings, contentEvidence }
          }
        } catch { /* Optional outcome verification must never change the original result on error. */ }
      }
      if (actionFailure) return { ...actionFailure, contentEvidence }
      if (requiredIssue?.action === 'fail') return { state: 'failed', error: requiredIssue, contentEvidence }
      const warning = actionIssue?.action === 'warn' ? actionIssue : requiredIssue
      return { state: 'completed', contentEvidence, ...(warning ? { error: warning } : {}) }
    }
    if (actionFailure) return actionFailure
    if (task.status === 'failed') {
      const blocked = checkpoint?.state.nodes[0]?.delivery?.issues.find(issue => issue.code === 'INPUT_REQUIRED')
      const failedNodes = checkpoint?.planHash === `${run.id}:${run.revision}` && checkpoint.state.status === 'failed'
        ? checkpoint.state.nodes.filter(node => node.status === 'failed' && node.delivery?.correctionStopped) : []
      const accessIssue = [scheduledPathDenied, scheduledSkillUnavailable].find(issue => failedNodes.some(node => node.delivery?.firstIssue?.code === issue.code))
      if (accessIssue) return { state: 'failed', error: classifyScheduledError(new ScheduledPathDeniedError(accessIssue)) }
      const executionBlocker = failedNodes.find(node => node.delivery?.executionBlocker)?.delivery?.executionBlocker
      if (executionBlocker && !blocked) {
        const issue: ScheduledIssue = { code: executionBlocker.code, message: executionBlocker.message, action: 'fail' }
        return { state: 'failed', error: issue }
      }
      const first = failedNodes[0]?.delivery?.firstIssue
      if (first && !blocked) {
        const issue: ScheduledIssue = { code: first.code, message: `交付验收未通过。首次失败：${first.message}`, action: 'fail' }
        return { state: 'failed', error: issue }
      }
      const issue: ScheduledIssue = { code: blocked ? 'INPUT_REQUIRED' : 'EXECUTION_FAILED', message: blocked?.message ?? task.error ?? '本次执行或交付校验失败，已有进度和文件已保留，请查看工作详情。', action: 'blocked' }
      return { state: 'failed', error: issue }
    }
    if (task.status === 'paused' && run.stopReason) return { state: 'failed' }
    if (['interrupted', 'paused'].includes(task.status)) return { state: 'interrupted' }
    return { state: 'interrupted' }
  }
  async cancel(run: ScheduledOccurrence): Promise<void> {
    const scope = this.scope()
    const runtime = await this.options.execution()
    this.guard(scope)
    await runtime.cancelTask(run.taskId, run.stopReason === 'timed_out' ? '定时任务执行超时'
      : run.error?.code === 'SCHEDULED_INTERACTION_UNAVAILABLE' ? '定时任务不支持等待人工确认'
        : run.error?.outcomeUncertain && !run.stopReason ? '自动清理已失败的定时任务执行' : '用户取消定时任务本次执行')
  }
}
