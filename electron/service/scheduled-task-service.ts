import { randomUUID } from 'node:crypto'
import { scheduledCompletionContractIssue, scheduledCompletionRemoteConnector } from '../domain/scheduled-task'
import { connectorNames } from '../../src/shared/connectors'
import { browserWorkspaceSourceUrls } from '../../src/shared/browser-workspace'
import { sameLoginSite } from '../common/browser-workspace-navigation'
import type { ArrangementWorkPlan, EmployeeWorkPlan, ScheduleInput, ScheduledConnectorCatalog, ScheduledDefinition, ScheduledOccurrence, ScheduledSnapshot } from '../../src/shared/scheduled-tasks'
import { hasScheduledFullFileAccess, mentionsCountedScheduledClientImages, retiredScheduledExecutionMessage, scheduleInputSchema, scheduleTimeRequestSchema, scheduleTimeResultSchema, scheduledClientImagesMissing, type ScheduleTimeRequest, type ScheduleTimeResult } from '../../src/shared/scheduled-tasks'
import { occurrenceId, planInputKey, employeePlanSchema, employeePlanSchemaForGoal, missingScheduledImageContract, scheduledClientImageMismatch, scheduledClientImagePlanningRule, scheduledImagePlanMissing, scheduledPlanResultSchema, dueScheduleWindow, nextScheduledAt, requestsRestrictedWindowsSchedulePath, scheduledPathDenied, scheduledReadOnlyOutputDenied, scheduledReadOnlyOutputIssue, scheduledWorkspacePathCheck, scheduledWorkspaceGoal } from '../domain/scheduled-task'
import { previewScheduledWechatIntent } from '../../src/shared/scheduled-wechat-delivery'
import { scheduledWechatFileMismatch } from '../domain/scheduled-wechat-delivery'
import type { ModelScheduledInput } from '../../src/shared/scheduled-tasks'
import { AppError } from '../errors/app-error'
import type { TaskOwnerScope } from '../data/scope-path'
import type { ScheduledRepository } from '../data/scheduled-task-store'
import { WriteChain } from '../data/write-chain'
import { TimeoutError, withTimeout } from '../common/with-timeout'
import { ScheduledPlanningTimeout } from '../errors/scheduled-planning'
import { scheduledPlanningContext, type ScheduledPlanningContext } from '../domain/scheduled-planning'
import { ScheduledDispatcher, type ScheduledRunnerPort, type ScheduledRunIntent } from './scheduled-dispatcher'
import { ScheduledTimer } from './scheduled-timer'
import { logger } from '../common/logger'
import { createWorkScheduleSchema, editWorkScheduleSchema, type CreateWorkSchedule, type EditWorkSchedule, type WorkScheduleContext } from '../../src/shared/scheduled-tasks'
import { sourceFingerprint } from '../domain/scheduled-work-source'
import type { ScheduledWorkSource } from './scheduled-work-source'
import { parseScheduledAssessment } from '../domain/scheduled-assessment'
import { missingScheduledConnectors, scheduledConnectorDependencies } from '../domain/scheduled-connector-intent'
import { ownsScheduledDefinition } from '../../src/shared/scheduled-creation'
import { manualExecutionConfigRestriction, manualRetryRestriction, scheduledRetryMessages, scheduledRunNowRestriction, terminalScheduledRuns } from '../../src/shared/scheduled-task-state'
import { applyScheduledOutputRequirementsSchema, supportsScheduledOutputRequirement, type ApplyScheduledOutputRequirements, type ScheduledFollowup } from '../../src/shared/scheduled-output-requirements'

const log = logger.child('scheduled-tasks')

function retainedBrowserSources(previous: ScheduleInput, goal: string): string[] | undefined {
  if (!previous.browserSources || goal === previous.goal) return previous.browserSources
  const targets = browserWorkspaceSourceUrls(goal)
  if (!targets.length) return previous.browserSources
  // Body edits can narrow the existing session scope, never grant a new origin.
  const retained = previous.browserSources.filter(source => targets.some(url => sameLoginSite(source, url)))
  return retained.length ? retained : undefined
}

const planningTimeoutMs = 300_000
const modelPlanningOperations = new Set(['employee-planning', 'scheduled-general-planning', 'scheduled-arrangement-planning'])
type CreationReference = { id: string; revision: number; guard?: () => void }
type ReportCorrection = import('../../src/shared/scheduled-creation').ReportCorrection
type CreationDeliveryReference = CreationReference & { wechatGoal?: string; onCorrection?: ReportCorrection }
type ManualRunApproval = { definitionId: string; expectedRevision: number; expectedRequirementsRevision: number; guard?(): void }
type ManualRunRequest =
  | { kind: 'run-now'; requestId: string; approval: ManualRunApproval }
  | { kind: 'rerun'; runId: string; requestId: string; inputStrategy: 'current' | 'snapshot'; approval?: ManualRunApproval & { expectedSourceStatus: ScheduledOccurrence['status'] } }
  | { kind: 'retry'; runId: string }

function requirementMatchesPlan(rule: NonNullable<ScheduledDefinition['outputRequirements']>[number], plan: ScheduledDefinition['plan']): boolean {
  if (!plan) return false
  const nodes = plan.kind === 'arrangement' ? plan.nodes : [{ id: 'employee-work', deliverables: plan.deliverables }]
  const file = nodes.find(node => node.id === rule.nodeId)?.deliverables?.find(item => item.id === rule.deliverableId)
  return !!file && !file.contentPolicy && (!file.artifact || file.artifact.source === 'workspace') &&
    supportsScheduledOutputRequirement(rule.kind, file.format)
}

function retainOutputRequirements(item: ScheduledDefinition, plan: ScheduledDefinition['plan']): void {
  if (!item.outputRequirements?.length) return
  const retained = item.outputRequirements.filter(rule => requirementMatchesPlan(rule, plan))
  if (retained.length === item.outputRequirements.length) return
  item.outputRequirements = retained
  item.outputRequirementsRevision = (item.outputRequirementsRevision ?? 0) + 1
}

function confirmedWechatIntent(goal: string, plan: NonNullable<ScheduledDefinition['plan']>): ScheduledDefinition['wechatIntent'] {
  const { intent, ambiguous } = previewScheduledWechatIntent(goal)
  if (ambiguous) throw wechatPlanningError('无法确定要发到绑定微信的内容，请在工作目标中补充正文或具体文件。')
  assertWechatFileMatch(plan, intent?.file)
  return intent
}

function wechatPlanningError(message: string): AppError {
  return new AppError('INVALID_STATE', { message, details: { stage: 'wechat-delivery' } })
}

function assertWechatFileMatch(plan: NonNullable<ScheduledDefinition['plan']>, file: NonNullable<ScheduledDefinition['wechatIntent']>['file']): void {
  const mismatch = file && scheduledWechatFileMismatch(plan, file)
  if (mismatch) throw wechatPlanningError(mismatch)
}

export interface ScheduledServiceOptions {
  closeWebsiteLogin?(scope: TaskOwnerScope, id: string): void
  source?: ScheduledWorkSource
  conversationFollowup?(taskId: string): Promise<ScheduledFollowup | undefined>
  repository: ScheduledRepository
  scope: { currentScope(): TaskOwnerScope | null }
  employee(subscriptionId: string, modelId: string): Promise<unknown>
  authorizeModel?(modelId: string): Promise<{ subscriptionId: string }>
  planner(input: ModelScheduledInput, employee: unknown, signal: AbortSignal, modelGrantId?: string, report?: ReportCorrection, context?: ScheduledPlanningContext): Promise<EmployeeWorkPlan>
  arrangementPlanner?(input: ScheduleInput, signal: AbortSignal, report?: ReportCorrection, context?: ScheduledPlanningContext): Promise<ArrangementWorkPlan | { status: 'blocked'; reasons: string[] }>
  timeInterpreter?(input: ScheduleTimeRequest, signal: AbortSignal): Promise<ScheduleTimeResult>
  runner: ScheduledRunnerPort
  /** Isolated Windows candidate only. Never sourced from schedule input. */
  nativeScriptsForNewDefinitions?: boolean
  connectorRevision?(scope: TaskOwnerScope): Promise<string | null>
  connectorSnapshot?(scope: TaskOwnerScope, workspaceDir: string): Promise<{ revision: string | null; catalog: ScheduledConnectorCatalog }>
  isolatedDevelopmentProfile?: boolean
  now?: () => number
}
export class ScheduledTaskService {
  private readonly now: () => number
  private readonly dispatcher: ScheduledDispatcher
  private readonly timer: ScheduledTimer
  private readonly scans = new WriteChain()
  private readonly planning = new Map<string, AbortController>()
  private generation = 0
  constructor(private readonly options: ScheduledServiceOptions) {
    this.now = options.now ?? Date.now
    this.dispatcher = new ScheduledDispatcher(options.repository, options.runner, this.now, () => this.options.scope.currentScope())
    this.timer = new ScheduledTimer(() => this.scan(), () => this.deadlines(), this.now)
  }
  async followupSource(taskId: string): Promise<ScheduledFollowup> {
    const scope = this.scope(), generation = this.generation
    const data = await this.options.repository.read(scope).catch(async (error: unknown) => {
      if (!(error instanceof AppError) || error.code !== 'PERSISTENCE_ERROR') throw error
      await new Promise(resolve => setTimeout(resolve, 100))
      this.assertScope(scope, generation)
      return this.options.repository.read(scope)
    })
    this.assertScope(scope, generation)
    const run = data.occurrences.find(item => item.taskId === taskId && item.status === 'completed')
    if (!run) throw new AppError('NOT_FOUND', { message: '未找到已完成的定时执行。' })
    return { taskId: run.taskId, definitionId: run.definitionId, occurrenceId: run.id }
  }

  async applyOutputRequirements(raw: ApplyScheduledOutputRequirements): Promise<ScheduledDefinition> {
    const { conversationTaskId, expectedRevision, expectedRequirementsRevision, requirements } = applyScheduledOutputRequirementsSchema.parse(raw)
    const scope = this.scope(), generation = this.generation
    const source = await this.options.conversationFollowup?.(conversationTaskId)
    this.assertScope(scope, generation)
    if (!source) throw new AppError('NOT_FOUND', { message: '该对话没有关联的定时执行。' })
    return this.options.repository.update(scope, data => {
      this.assertScope(scope, generation)
      const run = data.occurrences.find(item => item.id === source.occurrenceId && item.definitionId === source.definitionId
        && item.taskId === source.taskId && item.status === 'completed')
      if (!run) throw new AppError('NOT_FOUND', { message: '未找到本次定时执行。' })
      const definition = this.definition(data, source.definitionId, expectedRevision)
      if ((definition.outputRequirementsRevision ?? 0) !== expectedRequirementsRevision) {
        throw new AppError('CONFLICT', { message: '产出要求已变化，请刷新后确认。' })
      }
      const plan = definition.plan
      if (!plan || definition.input.mode === 'empty-text') throw new AppError('INVALID_STATE', { message: '当前定时任务没有可更新的产出计划。' })
      const keys = new Set<string>()
      for (const requirement of requirements) {
        if (!requirementMatchesPlan(requirement, plan)) {
          throw new AppError('INVALID_ARGUMENT', { message: '核对要求必须对应当前计划中受支持的交付物。' })
        }
        const key = JSON.stringify([requirement.nodeId, requirement.deliverableId, requirement.kind,
          requirement.kind === 'xlsx-header' ? requirement.sheet ?? '' : '', requirement.value])
        if (keys.has(key)) throw new AppError('INVALID_ARGUMENT', { message: '请删除重复的核对要求。' })
        keys.add(key)
      }
      definition.outputRequirements = structuredClone(requirements)
      definition.outputRequirementsRevision = expectedRequirementsRevision + 1
      definition.updatedAt = this.now()
      return definition
    })
  }
  private scope(): TaskOwnerScope {
    const scope = this.options.scope.currentScope()
    if (!scope) throw new AppError('AUTH_REQUIRED')
    return scope
  }
  private assertScope(scope: TaskOwnerScope, generation = this.generation): void {
    const current = this.options.scope.currentScope()
    if (generation !== this.generation || current?.memberId !== scope.memberId || current.enterpriseId !== scope.enterpriseId) throw new AppError('AUTH_REQUIRED')
  }
  private definition(data: ScheduledSnapshot, id: string, revision: number): ScheduledDefinition {
    const item = data.definitions.find(value => value.id === id)
    if (!item) throw new AppError('NOT_FOUND', { message: '未找到该定时任务，请刷新列表后重试。' })
    if (item.deleted) throw new AppError('NOT_FOUND', { message: '定时任务已删除，请刷新列表。' })
    if (item.revision !== revision) throw new AppError('DRAFT_REVISION_CONFLICT')
    return item
  }
  private assertCreationAccess(data: ScheduledSnapshot, id: string, creation?: CreationReference): void {
    const owner = data.creations?.find(item => ownsScheduledDefinition(item, id))
    if (creation) {
      if (owner?.id !== creation.id || owner.revision !== creation.revision) throw new AppError('DRAFT_REVISION_CONFLICT')
    } else if (owner) throw new AppError('INVALID_STATE', { message: '任务正在自动创建，请在创建进度中查看。' })
  }
  private linkCreation(data: ScheduledSnapshot, definition: ScheduledDefinition, creation?: { id: string; revision: number; guard?: () => void }): void {
    if (!creation) return
    creation.guard?.()
    const item = data.creations?.find(value => value.id === creation.id)
    if (!item || item.revision !== creation.revision || item.stage !== 'planning') throw new AppError('DRAFT_REVISION_CONFLICT')
    item.definitionId = definition.id; item.definitionInput = structuredClone(definition.input)
    item.definitionSubmissionKey = item.submissionKey; item.revision++; item.updatedAt = this.now()
  }
  async list(): Promise<ScheduledSnapshot> {
    const scope = this.scope()
    const generation = this.generation
    const data = await this.options.repository.read(scope)
    this.assertScope(scope, generation)
    return { ...data, schedulerState: this.timer.state }
  }
  async interpretTime(raw: ScheduleTimeRequest, signal?: AbortSignal): Promise<ScheduleTimeResult> {
    signal?.throwIfAborted()
    const input = scheduleTimeRequestSchema.parse(raw)
    const scope = this.scope(), generation = this.generation
    const key = `time:${input.requestId}`
    if (!this.options.timeInterpreter) throw new AppError('INVALID_STATE')
    if (this.planning.has(key) || [...this.planning.keys()].filter(value => value.startsWith('time:')).length >= 2) throw new AppError('CONFLICT')
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    this.planning.set(key, controller)
    const timeout = setTimeout(() => controller.abort(), 45000)
    try {
      const employee = await withTimeout(this.options.employee(input.subscriptionId, input.modelId), 15000, 'schedule-time-authorization')
      this.assertScope(scope, generation); controller.signal.throwIfAborted()
      if (employee === null || employee === undefined || employee === false) throw new AppError('EMPLOYEE_UNAVAILABLE')
      const result = await withTimeout(this.options.timeInterpreter(input, controller.signal), 45000, 'schedule-time-interpretation')
      this.assertScope(scope, generation); controller.signal.throwIfAborted()
      return scheduleTimeResultSchema.parse(result)
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', abort)
      this.planning.delete(key)
    }
  }
  async create(requestId: string, raw: ScheduleInput, creation?: { id: string; revision: number; guard?: () => void }, guard?: () => void): Promise<ScheduledDefinition> {
    const scope = this.scope()
    const generation = this.generation
    const parsed = scheduleInputSchema.parse(raw)
    if (parsed.mode === 'empty-text') throw new AppError('INVALID_ARGUMENT', { message: retiredScheduledExecutionMessage })
    if (parsed.outputDirectory) throw new AppError('INVALID_ARGUMENT', { message: '请在工作目标中指定交付位置，无需单独设置产出目录。' })
    const input: ScheduleInput = { ...parsed, recurrence: parsed.recurrence ?? { frequency: 'once', interval: 1 } }
    const id = occurrenceId(`definition:${requestId}`, 0)
    const result = await this.options.repository.update(scope, data => {
      this.assertScope(scope, generation)
      guard?.()
      const existing = data.definitions.find(value => value.id === id)
      if (existing) {
        if ((existing.plan?.kind === 'arrangement' && existing.plan.source) || JSON.stringify(existing.input) !== JSON.stringify(input) || existing.deleted) throw new AppError('CONFLICT')
        this.linkCreation(data, existing, creation)
        return existing
      }
      if (!input.clientImages && mentionsCountedScheduledClientImages(input.goal)) throw new AppError('INVALID_ARGUMENT', { message: scheduledClientImagesMissing })
      const now = this.now()
      let initialInput = input
      if (input.scheduledAt <= now) {
        const draft = creation && data.creations?.find(item => item.id === creation.id)
        if (!draft?.fromConversation || input.recurrence?.frequency !== 'cron') throw new AppError('INVALID_ARGUMENT', { message: '请选择未来的执行时间。' })
        // The confirmation covers the recurring rule, not a guarantee that its previewed occurrence will still be future.
        const scheduledAt = nextScheduledAt(now, input.recurrence, input.timezone)
        if (scheduledAt === null || scheduledAt <= now) throw new AppError('INVALID_STATE')
        initialInput = { ...input, scheduledAt }
      }
      const created: ScheduledDefinition = { id, revision: 1, input: initialInput, plan: null, planInputKey: null, enabled: false, deleted: false, nextRunAt: null, pausedAt: null, createdAt: now, updatedAt: now }
      if (this.options.nativeScriptsForNewDefinitions && !initialInput.localWorkspaceIdentity &&
          (initialInput.permissions.preset === 'workspace-edit' || hasScheduledFullFileAccess(initialInput.permissions))) {
        created.nativeScriptPolicy = 'windows-v1'
      }
      data.definitions.push(created)
      this.linkCreation(data, created, creation)
      return created
    })
    this.timer.request()
    log.info('scheduled definition created', { scheduledTaskId: result.id, revision: result.revision })
    return result
  }
  async createAndEnable(requestId: string, input: ScheduleInput, guard?: () => void): Promise<ScheduledDefinition> {
    let created: ScheduledDefinition
    try {
      created = await this.create(requestId, input, undefined, guard)
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'CONFLICT') throw error
      const scope = this.scope()
      const id = occurrenceId(`definition:${requestId}`, 0)
      const data = await this.options.repository.read(scope)
      const existing = data.definitions.find(value => value.id === id)
      if (!existing || existing.enabled || existing.pausedAt != null || existing.deleted ||
        (existing.plan?.kind === 'arrangement' && existing.plan.source)) throw error
      created = await this.edit(existing.id, existing.revision, input, undefined, guard)
    }
    if (created.enabled || created.pausedAt != null) return created
    const planned = await this.plan(created.id, created.revision, undefined, guard)
    return this.confirm(planned.id, planned.revision, guard)
  }
  async edit(id: string, revision: number, raw: ScheduleInput, creation?: { id: string; revision: number; guard?: () => void }, guard?: () => void): Promise<ScheduledDefinition> {
    const scope = this.scope()
    const generation = this.generation
    const parsed = scheduleInputSchema.parse(raw)
    if (parsed.mode === 'empty-text') throw new AppError('INVALID_ARGUMENT', { message: retiredScheduledExecutionMessage })
    if (parsed.outputDirectory) throw new AppError('INVALID_ARGUMENT', { message: '请在工作目标中指定交付位置，无需单独设置产出目录。' })
    const input = parsed
    const result = await this.options.repository.update(scope, data => {
      this.assertScope(scope, generation)
      guard?.()
      const item = this.definition(data, id, revision)
      this.assertCreationAccess(data, id, creation)
      if (item.plan?.kind === 'arrangement' && item.plan.source) throw new AppError('INVALID_STATE', { message: '从工作复制的定时任务只能修改标题和时间。' })
      if (data.occurrences.some(run => run.definitionId === id && !terminalScheduledRuns.has(run.status))) throw new AppError('INVALID_STATE', { message: '请先处理或停止当前执行，再修改任务。' })
      if (data.occurrences.some(run => run.definitionId === id && run.scheduledAt === input.scheduledAt)) throw new AppError('INVALID_ARGUMENT', { message: '这个时间点已经生成过执行记录，请选择新的执行时间。' })
      if (input.scheduledAt <= this.now()) throw new AppError('INVALID_ARGUMENT')
      const localIdentity = item.input.localWorkspaceIdentity
      const workspaceIdentity = item.input.workspaceIdentity
      if ((localIdentity || workspaceIdentity) && input.workDir !== item.input.workDir) throw new AppError('INVALID_ARGUMENT', { message: '绑定工作区的定时任务不能切换到另一个工作区。请在新目录重新创建。' })
      const goalChanged = input.goal !== item.input.goal
      const clientImages = input.clientImages ?? (!goalChanged ? item.input.clientImages : undefined)
      if (goalChanged && !clientImages && mentionsCountedScheduledClientImages(input.goal)) throw new AppError('INVALID_ARGUMENT', { message: scheduledClientImagesMissing })
      const browserSources = creation ? input.browserSources : retainedBrowserSources(item.input, input.goal)
      const normalized = scheduleInputSchema.parse({ ...input, ...(clientImages ? { clientImages } : {}), ...(localIdentity ? { localWorkspaceIdentity: localIdentity } : {}),
        ...(browserSources || input.browserSources ? { browserSources } : {}),
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        recurrence: input.recurrence ?? { frequency: 'once' as const, interval: 1 } })
      if (planInputKey(normalized) !== item.planInputKey || item.plan && (missingScheduledImageContract(normalized.goal, item.plan) || scheduledClientImageMismatch(normalized.clientImages, item.plan))) {
        item.plan = null; item.planInputKey = null
      }
      Object.assign(item, { input: normalized, enabled: false, nextRunAt: null, pausedAt: null, revision: item.revision + 1, updatedAt: this.now() })
      if ((normalized.permissions.preset !== 'workspace-edit' && !hasScheduledFullFileAccess(normalized.permissions)) || normalized.localWorkspaceIdentity) {
        delete item.nativeScriptPolicy
      }
      if (goalChanged) delete item.wechatIntent
      delete item.actionGrant
      delete item.connectorRevision
      delete item.connectorCatalog
      this.linkCreation(data, item, creation)
      return item
    })
    this.planning.get(id)?.abort()
    this.timer.request()
    log.info('scheduled definition edited', { scheduledTaskId: id, revision: result.revision })
    return result
  }
  async editAndEnable(id: string, revision: number, input: ScheduleInput, guard?: () => void): Promise<ScheduledDefinition> {
    const edited = await this.edit(id, revision, input, undefined, guard)
    const planned = await this.plan(edited.id, edited.revision, undefined, guard)
    return this.confirm(planned.id, planned.revision, guard)
  }
  async plan(id: string, revision: number, signal?: AbortSignal, guard?: () => void, creation?: CreationDeliveryReference): Promise<ScheduledDefinition> {
    const scope = this.scope()
    const generation = this.generation
    const data = await this.options.repository.read(scope)
    const snapshot = this.definition(data, id, revision)
    this.assertScope(scope, generation)
    guard?.()
    this.assertCreationAccess(data, id, creation)
    if (snapshot.enabled) throw new AppError('INVALID_STATE')
    const wechatFile = (snapshot.wechatIntent ?? (snapshot.pausedAt == null
      ? previewScheduledWechatIntent(creation?.wechatGoal ?? snapshot.input.goal).intent : undefined))?.file
    const connectorCatalog = snapshot.plan && await this.completionConnectorCatalog(scope, snapshot.input, snapshot.plan)
    this.assertScope(scope, generation)
    guard?.()
    creation?.guard?.()
    signal?.throwIfAborted()
    if (snapshot.plan && snapshot.planInputKey === planInputKey(snapshot.input) && !scheduledCompletionContractIssue(snapshot.plan, connectorCatalog ?? snapshot.connectorCatalog) &&
      !missingScheduledImageContract(snapshot.input.goal, snapshot.plan) &&
      !scheduledClientImageMismatch(snapshot.input.clientImages, snapshot.plan) &&
      (!wechatFile || !scheduledWechatFileMismatch(snapshot.plan, wechatFile))) return snapshot
    return this.withPlanning(id, signal, async planningSignal => {
      const plan = await this.generatePlan(snapshot.input, scope, generation, planningSignal, creation?.onCorrection)
      assertWechatFileMatch(plan, wechatFile)
      return this.options.repository.update(scope, data => {
        this.assertScope(scope, generation)
        guard?.()
        planningSignal.throwIfAborted()
        const item = this.definition(data, id, revision)
        this.assertCreationAccess(data, id, creation)
        if (item.enabled) throw new AppError('INVALID_STATE')
        retainOutputRequirements(item, plan)
        Object.assign(item, { plan, planInputKey: planInputKey(item.input), revision: item.revision + 1, updatedAt: this.now() })
        return item
      })
    })
  }
  private async withPlanning<T>(id: string, signal: AbortSignal | undefined, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    this.planning.get(id)?.abort()
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    this.planning.set(id, controller)
    const timeout = setTimeout(() => controller.abort(new ScheduledPlanningTimeout(planningTimeoutMs)), planningTimeoutMs)
    try {
      return await operation(controller.signal)
    } catch (error) {
      const deadline: unknown = controller.signal.reason
      // The bounded planner wait can finish before the worker finishes cleaning up after the same deadline.
      if (deadline instanceof ScheduledPlanningTimeout && (error instanceof Error && error.name === 'AbortError' ||
        error instanceof TimeoutError && modelPlanningOperations.has(error.operation))) throw deadline
      throw error
    } finally {
      signal?.removeEventListener('abort', abort)
      clearTimeout(timeout)
      if (this.planning.get(id) === controller) this.planning.delete(id)
    }
  }
  private async generatePlan(raw: ScheduleInput, scope: TaskOwnerScope, generation: number, signal: AbortSignal, report?: ReportCorrection): Promise<NonNullable<ScheduledDefinition['plan']>> {
    const check = () => { this.assertScope(scope, generation); signal.throwIfAborted() }
    check()
    const input = { ...raw, goal: scheduledWorkspaceGoal(raw), outputDirectory: undefined }
    let result: NonNullable<ScheduledDefinition['plan']> | { status: 'blocked'; reasons: string[] }
    const planSchema = raw.clientImages ? employeePlanSchema : employeePlanSchemaForGoal(raw.goal)
    if (input.mode === 'empty-text') throw new AppError('INVALID_STATE', { message: retiredScheduledExecutionMessage })
    const connectorCatalog = input.localWorkspaceIdentity ? undefined : (await this.options.connectorSnapshot?.(scope, input.workDir))?.catalog
    check()
    const context = scheduledPlanningContext(input, connectorCatalog)
    if (input.mode === 'general') {
      if (!this.options.authorizeModel) throw new AppError('INVALID_STATE')
      const grant = await withTimeout(this.options.authorizeModel(input.modelId), 60000, 'scheduled-model-authorization')
      check()
      result = planSchema.parse(await withTimeout(this.options.planner(input, null, signal, grant.subscriptionId, report, context), planningTimeoutMs, 'scheduled-general-planning'))
    } else if (input.mode === 'auto') {
      if (!this.options.arrangementPlanner) throw new AppError('INVALID_STATE', { message: 'Multi-employee planning is unavailable' })
      await withTimeout(this.options.employee(input.subscriptionId, input.modelId), 60000, 'arrangement-planning-authorization')
      check()
      const arrangementInput = input.clientImages ? { ...input, goal: `${input.goal}\n\n${scheduledClientImagePlanningRule(input.clientImages)}` } : input
      result = scheduledPlanResultSchema.parse(await withTimeout(this.options.arrangementPlanner(arrangementInput, signal, report, context), planningTimeoutMs, 'scheduled-arrangement-planning'))
      check()
      if ('kind' in result && result.kind === 'arrangement') {
        if (result.source) throw new AppError('INVALID_ARGUMENT')
        for (const node of result.nodes) {
          await withTimeout(this.options.employee(node.subscriptionId, node.modelId), 60000, 'scheduled-node-authorization')
          check()
        }
      }
    } else {
      const employee = await withTimeout(this.options.employee(input.subscriptionId, input.modelId), 60000, 'employee-planning-authorization')
      check()
      result = planSchema.parse(await withTimeout(this.options.planner(input, employee, signal, undefined, report, context), planningTimeoutMs, 'employee-planning'))
    }
    check()
    if (result.status === 'blocked') throw new AppError('INVALID_ARGUMENT', { message: result.reasons.join('；') })
    const completionIssue = scheduledCompletionContractIssue(result, connectorCatalog)
    if (completionIssue) throw new AppError('PLANNING_FAILED', { message: completionIssue })
    if (scheduledReadOnlyOutputDenied(raw, result)) throw new AppError('INVALID_ARGUMENT', { message: scheduledReadOnlyOutputIssue.message })
    const deliveryCount = result.kind === 'arrangement' ? result.nodes.reduce((count, node) => count + node.deliverables.length, 0) : result.deliverables.length
    if (raw.requiredFiles?.length && !deliveryCount) throw new AppError('PLANNING_FAILED', { message: '执行计划遗漏了用户明确要求的文件，请重新生成。' })
    const mismatch = scheduledClientImageMismatch(raw.clientImages, result)
    if (mismatch) throw new AppError('PLANNING_FAILED', { message: mismatch, details: { stage: 'client-images' } })
    const { assessmentItems: candidate, ...plan } = result
    let assessmentItems: typeof candidate
    try {
      assessmentItems = parseScheduledAssessment(candidate, raw.goal, result.kind === 'arrangement'
        ? result.nodes : [{ id: 'employee-work', deliverables: result.deliverables }])
    } catch {
      // Advisory planning metadata must never prevent an otherwise valid plan.
    }
    const work = { ...plan, ...(assessmentItems ? { assessmentItems } : {}) }
    const requiredConnectors = scheduledConnectorDependencies(raw.goal, work)
    return requiredConnectors.length ? { ...work, requiredConnectors } : work
  }
  private async completionConnectorCatalog(scope: TaskOwnerScope, input: ScheduleInput, plan: NonNullable<ScheduledDefinition['plan']>): Promise<ScheduledConnectorCatalog | undefined> {
    if (!input.localWorkspaceIdentity && plan.completionRequirements?.some(item => scheduledCompletionRemoteConnector(item.tool))) {
      return (await this.options.connectorSnapshot?.(scope, input.workDir))?.catalog
    }
  }
  private assertConnectorAuthorization(input: ScheduleInput, plan: NonNullable<ScheduledDefinition['plan']>, catalog: ScheduledConnectorCatalog): void {
    const missing = missingScheduledConnectors(input.goal, plan, catalog)
    if (!missing.length) return
    const names = missing.map(id => connectorNames[id]).join('、')
    const profile = this.options.isolatedDevelopmentProfile ? '开发版与安装版的授权相互独立。' : ''
    const expired = (input.recurrence?.frequency ?? 'once') === 'once' && input.scheduledAt <= this.now()
    const retry = expired ? '单次任务的时间已过，请改到未来时间后再确认。' : '连接后请返回任务重新确认。'
    throw new AppError('INVALID_STATE', { message: `当前账号在此客户端没有可用的${names}授权。${profile}请在本窗口的「连接器」中连接${names}。${retry}`, details: { stage: 'connector-authorization' } })
  }
  async confirm(id: string, revision: number, guard?: () => void): Promise<ScheduledDefinition> {
    return this.enable(id, revision, undefined, guard)
  }
  async workSource(taskId: string): Promise<WorkScheduleContext> {
    const scope = this.scope(), generation = this.generation
    if (!this.options.source) throw new AppError('INVALID_STATE')
    const result = await this.options.source.context(scope, taskId)
    this.assertScope(scope, generation)
    return result
  }
  async createFromWork(raw: CreateWorkSchedule, turnGuard?: () => void): Promise<ScheduledDefinition> {
    const request = createWorkScheduleSchema.parse(raw)
    const scope = this.scope(), generation = this.generation, source = this.options.source
    if (!source) throw new AppError('INVALID_STATE')
    const guard = () => { this.assertScope(scope, generation); turnGuard?.() }
    const id = occurrenceId(`definition:${request.requestId}`, 0), requestKey = sourceFingerprint(request)
    const existing = (await this.options.repository.read(scope)).definitions.find(item => item.id === id)
    guard()
    if (existing) {
      if (existing.deleted || existing.plan?.kind !== 'arrangement' || existing.plan.source?.requestKey !== requestKey) throw new AppError('CONFLICT')
      return existing
    }
    if (request.scheduledAt <= this.now()) throw new AppError('INVALID_ARGUMENT', { message: '请选择未来的执行时间。' })
    // Persist the empty transaction envelope before any independent template is written.
    await this.options.repository.update(scope, () => { guard() })
    const template = await source.capture(scope, request.taskId, request.expectedPlanHash, id, guard)
    guard()
    for (const node of template.nodes) {
      const employee = await withTimeout(this.options.employee(node.subscriptionId, node.modelId), 60000, 'scheduled-work-authorization')
      guard()
      if (employee === null || employee === undefined || employee === false) throw new AppError('EMPLOYEE_UNAVAILABLE')
    }
    const primary = template.nodes[0]!
    const input = scheduleInputSchema.parse({ mode: 'auto', name: request.name, goal: template.goal,
      subscriptionId: primary.subscriptionId, modelId: primary.modelId, workDir: template.workspace.path,
      permissions: { preset: template.permissions.preset, approvalMode: template.permissions.approvalMode ?? 'confirm-each' },
      scheduledAt: request.scheduledAt, timezone: request.timezone, recurrence: request.recurrence })
    const plan = source.view(template, request.taskId, requestKey)
    const wechatIntent = confirmedWechatIntent(input.goal, plan)
    const connectorSnapshot = await this.options.connectorSnapshot?.(scope, input.workDir)
    if (connectorSnapshot) this.assertConnectorAuthorization(input, plan, connectorSnapshot.catalog)
    const connectorRevision = connectorSnapshot?.revision ?? null
    const created = await this.options.repository.update(scope, data => {
      guard()
      const repeated = data.definitions.find(item => item.id === id)
      if (repeated) {
        if (repeated.deleted || repeated.plan?.kind !== 'arrangement' || repeated.plan.source?.requestKey !== requestKey) throw new AppError('CONFLICT')
        return repeated
      }
      if (input.scheduledAt <= this.now()) throw new AppError('INVALID_ARGUMENT', { message: '保存过程中执行时间已过，请重新设置时间。' })
      const definition: ScheduledDefinition = { id, revision: 1, input, plan, planInputKey: planInputKey(input), enabled: true, deleted: false,
        nextRunAt: input.scheduledAt, pausedAt: null, createdAt: this.now(), updatedAt: this.now(), connectorRevision,
        ...(connectorSnapshot ? { connectorCatalog: connectorSnapshot.catalog } : {}),
        ...(wechatIntent ? { wechatIntent } : {}) }
      data.definitions.push(definition)
      return definition
    })
    this.timer.request()
    log.info('========== [SCHEDULED TASK] WORK COPIED AND ENABLED ==========', { scheduledTaskId: id, sourceTaskId: request.taskId, nextRunAt: created.nextRunAt, nodeCount: template.nodes.length })
    return created
  }
  async editFromWork(raw: EditWorkSchedule, guard?: () => void): Promise<ScheduledDefinition> {
    const request = editWorkScheduleSchema.parse(raw), scope = this.scope(), generation = this.generation
    const result = await this.options.repository.update(scope, data => {
      this.assertScope(scope, generation)
      guard?.()
      const item = this.definition(data, request.id, request.expectedRevision)
      if (item.plan?.kind !== 'arrangement' || !item.plan.source) throw new AppError('INVALID_STATE')
      if (data.occurrences.some(run => run.definitionId === item.id && !terminalScheduledRuns.has(run.status))) throw new AppError('INVALID_STATE', { message: '请先处理或停止当前执行，再修改时间。' })
      if (request.scheduledAt <= this.now() || data.occurrences.some(run => run.definitionId === item.id && run.scheduledAt === request.scheduledAt)) throw new AppError('INVALID_ARGUMENT', { message: '请选择尚未执行过的未来时间。' })
      const input = scheduleInputSchema.parse({ ...item.input, name: request.name, scheduledAt: request.scheduledAt, recurrence: request.recurrence, timezone: request.timezone })
      const wechatIntent = confirmedWechatIntent(input.goal, item.plan)
      if (wechatIntent) item.wechatIntent = wechatIntent
      else delete item.wechatIntent
      Object.assign(item, { input, planInputKey: planInputKey(input), enabled: true, nextRunAt: input.scheduledAt, pausedAt: null, revision: item.revision + 1, updatedAt: this.now() })
      return item
    })
    this.timer.request()
    log.info('========== [SCHEDULED TASK] COPIED WORK TIMING UPDATED ==========', { scheduledTaskId: result.id, revision: result.revision, nextRunAt: result.nextRunAt })
    return result
  }
  async confirmCreation(id: string, revision: number, creationId: string, creationRevision: number, guard?: () => void, wechatGoal?: string): Promise<ScheduledDefinition> {
    return this.enable(id, revision, { id: creationId, revision: creationRevision, guard, wechatGoal })
  }
  private async enable(id: string, revision: number, creation?: CreationDeliveryReference, guard?: () => void): Promise<ScheduledDefinition> {
    const scope = this.scope()
    const generation = this.generation
    const data = await this.options.repository.read(scope)
    const snapshot = this.definition(data, id, revision)
    this.assertScope(scope, generation)
    guard?.()
    creation?.guard?.()
    this.assertCreationAccess(data, id, creation)
    if (snapshot.input.mode === 'empty-text') throw new AppError('INVALID_STATE', { message: retiredScheduledExecutionMessage })
    if (snapshot.input.actions) throw new AppError('INVALID_STATE', { message: '旧版附加发送已停用。请编辑任务，将收件人和正文写入工作目标后重新启用。' })
    if (snapshot.plan && missingScheduledImageContract(snapshot.input.goal, snapshot.plan)) throw new AppError('INVALID_STATE', { message: scheduledImagePlanMissing })
    if (snapshot.plan && scheduledReadOnlyOutputDenied(snapshot.input, snapshot.plan)) throw new AppError('INVALID_STATE', { message: scheduledReadOnlyOutputIssue.message })
    if (snapshot.input.localWorkspaceIdentity && (snapshot.plan?.kind === 'arrangement' ||
        snapshot.plan?.deliverables.some(file => file.artifact != null))) {
      throw new AppError('INVALID_STATE', { message: '微信定时任务仅支持本地文件工作，不启用包含外部操作或媒体生成的计划。' })
    }
    const connectorSnapshot = snapshot.input.localWorkspaceIdentity ? undefined : await this.options.connectorSnapshot?.(scope, snapshot.input.workDir)
    const completionIssue = snapshot.plan && scheduledCompletionContractIssue(snapshot.plan, connectorSnapshot?.catalog)
    if (completionIssue) throw new AppError('INVALID_STATE', { message: completionIssue })
    if (snapshot.plan && connectorSnapshot) this.assertConnectorAuthorization(snapshot.input, snapshot.plan, connectorSnapshot.catalog)
    const connectorRevision = snapshot.input.localWorkspaceIdentity ? null : connectorSnapshot?.revision ?? null
    this.assertScope(scope, generation)
    creation?.guard?.()
    if (snapshot.plan && snapshot.input.mode === 'general') {
      if (!this.options.authorizeModel) throw new AppError('MODEL_NOT_ALLOWED')
      await withTimeout(this.options.authorizeModel(snapshot.input.modelId), 60000, 'scheduled-enable-model-authorization')
    }
    const result = await this.options.repository.update(scope, data => {
      this.assertScope(scope, generation)
      guard?.()
      creation?.guard?.()
      this.assertCreationAccess(data, id, creation)
      const preparation = creation ? data.creations?.find(item => item.id === creation.id) : undefined
      if (creation && (!preparation || preparation.revision !== creation.revision || preparation.stage !== 'enabling' || preparation.definitionId !== id)) throw new AppError('DRAFT_REVISION_CONFLICT')
      const item = this.definition(data, id, revision)
      if (preparation && JSON.stringify(preparation.definitionInput) !== JSON.stringify(item.input)) throw new AppError('DRAFT_REVISION_CONFLICT')
      if (!item.plan || item.planInputKey !== planInputKey(item.input)) throw new AppError('INVALID_STATE', { message: '请先生成并确认工作计划。' })
      // Resume does not grant new external delivery rights to a legacy task.
      const wechatIntent = item.wechatIntent ?? (item.pausedAt == null ? confirmedWechatIntent(creation?.wechatGoal ?? item.input.goal, item.plan) : undefined)
      assertWechatFileMatch(item.plan, wechatIntent?.file)
      if (wechatIntent) item.wechatIntent = wechatIntent
      else delete item.wechatIntent
      const mismatch = scheduledClientImageMismatch(item.input.clientImages, item.plan)
      if (mismatch) throw new AppError('INVALID_STATE', { message: mismatch })
      const recurrence = item.input.recurrence ?? { frequency: 'once' as const, interval: 1 }
      if (data.occurrences.some(run => run.definitionId === id && !terminalScheduledRuns.has(run.status))) throw new AppError('INVALID_STATE')
      let nextRunAt: number | null = item.input.scheduledAt
      if (recurrence.frequency === 'once') {
        if (data.occurrences.some(run => !run.manualRetry && run.definitionId === id && run.scheduledAt === item.input.scheduledAt)) throw new AppError('INVALID_STATE')
        if (item.input.scheduledAt <= this.now()) throw new AppError('INVALID_ARGUMENT', { message: '单次任务的计划时间已过，请先改到未来时间再启用。' })
      } else if (recurrence.frequency === 'cron') {
        nextRunAt = item.input.scheduledAt > this.now() ? item.input.scheduledAt : nextScheduledAt(this.now(), recurrence, item.input.timezone)
      } else {
        for (let count = 0; nextRunAt !== null && nextRunAt <= this.now() && count < 10000; count++) {
          nextRunAt = nextScheduledAt(nextRunAt, recurrence, item.input.timezone, item.input.scheduledAt)
        }
        if (nextRunAt === null || nextRunAt <= this.now()) throw new AppError('INVALID_STATE', { message: 'Unable to determine next recurring execution' })
      }
      Object.assign(item, { enabled: true, nextRunAt, pausedAt: null, revision: item.revision + 1, updatedAt: this.now(), connectorRevision })
      if (connectorSnapshot) item.connectorCatalog = structuredClone(connectorSnapshot.catalog)
      else delete item.connectorCatalog
      if (preparation) { preparation.stage = 'completed'; preparation.error = null; preparation.revision++; preparation.updatedAt = this.now() }
      return item
    })
    this.timer.request()
    log.info('scheduled definition enabled', { scheduledTaskId: id, revision: result.revision, nextRunAt: result.nextRunAt })
    return result
  }
  async updateConversationSchedule(id: string, revision: number, changes: { title?: string; goal?: string; timing?: { scheduledAt: number; recurrence: NonNullable<ScheduleInput['recurrence']> } }, guard: () => void, signal?: AbortSignal): Promise<ScheduledDefinition> {
    const scope = this.scope(), generation = this.generation
    const check = (data: ScheduledSnapshot) => {
      this.assertScope(scope, generation)
      guard()
      const item = this.definition(data, id, revision)
      this.assertCreationAccess(data, id)
      if (item.input.mode === 'empty-text') throw new AppError('INVALID_STATE', { message: retiredScheduledExecutionMessage })
      if (item.input.actions) throw new AppError('INVALID_STATE', { message: '此任务含已配置的业务操作，请在定时任务中编辑并重新启用。' })
      if (data.occurrences.some(run => run.definitionId === id && !terminalScheduledRuns.has(run.status))) {
        throw new AppError('INVALID_STATE', { message: '请先处理或停止当前执行，再修改任务。' })
      }
      if (changes.timing && (changes.timing.scheduledAt <= this.now() || data.occurrences.some(run => run.definitionId === id && run.scheduledAt === changes.timing?.scheduledAt))) {
        throw new AppError('INVALID_ARGUMENT', { message: '请选择尚未执行过的未来时间。' })
      }
      return item
    }
    const revisedInput = (item: ScheduledDefinition) => {
      const input = { ...item.input, name: changes.title ?? item.input.name, goal: changes.goal ?? item.input.goal, ...changes.timing }
      const browserSources = retainedBrowserSources(item.input, input.goal)
      if (browserSources) input.browserSources = browserSources
      else delete input.browserSources
      return scheduleInputSchema.parse(input)
    }
    const commit = (data: ScheduledSnapshot, plan?: NonNullable<ScheduledDefinition['plan']>) => {
      const item = check(data)
      const input = revisedInput(item)
      if (plan) {
        const wechatIntent = confirmedWechatIntent(input.goal, plan)
        if (wechatIntent) item.wechatIntent = wechatIntent
        else delete item.wechatIntent
        retainOutputRequirements(item, plan)
        Object.assign(item, { plan, planInputKey: planInputKey(input) })
      }
      Object.assign(item, { input, revision: item.revision + 1, updatedAt: this.now() })
      if (changes.timing) item.nextRunAt = item.enabled ? input.scheduledAt : null
      return item
    }
    let result: ScheduledDefinition
    if (changes.goal !== undefined) {
      const snapshot = check(await this.options.repository.read(scope))
      if (snapshot.plan?.kind === 'arrangement' && snapshot.plan.source) {
        throw new AppError('INVALID_STATE', { message: '此类型的定时任务不能通过会话修改工作内容。' })
      }
      const input = revisedInput(snapshot)
      if (input.goal !== snapshot.input.goal && snapshot.input.dataRange) {
        throw new AppError('INVALID_ARGUMENT', { message: '请在定时任务配置中同时核对工作目标和数据范围。原任务未修改。' })
      }
      if (input.goal !== snapshot.input.goal && (snapshot.input.clientImages || mentionsCountedScheduledClientImages(input.goal))) {
        throw new AppError('INVALID_ARGUMENT', { message: '请在定时任务配置中修改工作目标，并核对客户端生图和参考图编辑的张数。原任务未修改。' })
      }
      if (requestsRestrictedWindowsSchedulePath(input.permissions, input.localWorkspaceIdentity ? input.goal : scheduledWorkspacePathCheck(input.goal, input.workDir))) {
        throw new AppError('INVALID_ARGUMENT', { message: scheduledPathDenied.message })
      }
      result = await this.withPlanning(id, signal, async planningSignal => {
        let plan: NonNullable<ScheduledDefinition['plan']>
        try { plan = await this.generatePlan(input, scope, generation, planningSignal) }
        catch (error) {
          if (error instanceof ScheduledPlanningTimeout || error instanceof AppError && (error.code === 'AUTH_REQUIRED' || error.details?.stage === 'client-images')) throw error
          throw new AppError('PLANNING_FAILED', { message: '未能生成新的执行计划，原任务未修改。', cause: error })
        }
        // The scheduler never sees the new goal paired with an old or missing plan.
        return this.options.repository.update(scope, data => {
          planningSignal.throwIfAborted()
          return commit(data, plan)
        })
      })
    } else {
      result = await this.options.repository.update(scope, data => commit(data))
    }
    this.planning.get(id)?.abort()
    this.timer.request()
    log.info('scheduled definition updated from conversation', { scheduledTaskId: id, revision: result.revision })
    return result
  }
  async pause(id: string, revision: number, remove = false, guard?: () => void): Promise<ScheduledDefinition> {
    const scope = this.scope()
    const generation = this.generation
    const result = await this.options.repository.update(scope, data => {
      this.assertScope(scope, generation)
      guard?.()
      const item = this.definition(data, id, revision)
      this.assertCreationAccess(data, id)
      if (remove && data.occurrences.some(run => run.definitionId === id && !terminalScheduledRuns.has(run.status))) throw new AppError('INVALID_STATE', { message: '请先停止当前执行，再删除任务。' })
      item.pausedAt = remove ? null : item.enabled ? this.now() : item.pausedAt ?? null
      item.enabled = false; item.nextRunAt = null; item.deleted = remove; item.revision++; item.updatedAt = this.now()
      return item
    })
    this.planning.get(id)?.abort()
    this.timer.request()
    if (remove) this.options.closeWebsiteLogin?.(scope, id)
    log.info(remove ? 'scheduled definition archived' : 'scheduled definition paused', { scheduledTaskId: id })
    return result
  }
  retryFailedRun(runId: string): Promise<string> {
    return this.enqueueManualRun({ kind: 'retry', runId })
  }
  rerunScheduledRun(runId: string, requestId: string, inputStrategy: 'current' | 'snapshot' = 'snapshot',
    approval?: ManualRunApproval & { expectedSourceStatus: ScheduledOccurrence['status'] }): Promise<string> {
    return this.enqueueManualRun({ kind: 'rerun', runId, requestId, inputStrategy, approval })
  }
  runScheduledTaskNow(requestId: string, approval: ManualRunApproval): Promise<string> {
    return this.enqueueManualRun({ kind: 'run-now', requestId, approval })
  }
  private async enqueueManualRun(request: ManualRunRequest): Promise<string> {
    const scope = this.scope(), generation = this.generation
    const id = await this.options.repository.update(scope, data => {
      this.assertScope(scope, generation)
      const approval = request.kind === 'retry' ? undefined : request.approval
      approval?.guard?.()
      const definitionId = approval?.definitionId
      const source = request.kind === 'run-now' ? undefined : data.occurrences.find(run => run.id === request.runId)
      const definition = data.definitions.find(item => item.id === (definitionId ?? source?.definitionId))
      if (!definition || definition.deleted || (request.kind !== 'run-now' && source?.definitionId !== definition.id)) {
        throw new AppError('NOT_FOUND', { message: scheduledRetryMessages.notFound })
      }
      if (approval) {
        this.assertCreationAccess(data, definition.id)
        if (definition.revision !== approval.expectedRevision || (definition.outputRequirementsRevision ?? 0) !== approval.expectedRequirementsRevision ||
          (request.kind === 'rerun' && source?.status !== request.approval?.expectedSourceStatus)) {
          throw new AppError('CONFLICT', { message: '任务配置或执行状态已变化，请重新查看并确认。' })
        }
      }
      if (source) {
        const reason = request.kind === 'rerun' && source.status === 'completed' ? manualExecutionConfigRestriction(source) : manualRetryRestriction(source)
        if (reason) throw new AppError('INVALID_STATE', { message: reason })
      }
      // Preserve existing retry identities; new manual executions are idempotent per request.
      const token = request.kind === 'retry' ? `manual-retry:${request.runId}` : request.kind === 'rerun'
        ? `manual-rerun:${JSON.stringify([request.runId, request.requestId])}` : `manual-run-now:${JSON.stringify([definition.id, request.requestId])}`
      const id = occurrenceId(token, 0)
      if (data.occurrences.some(run => run.id === id)) return id
      const sourceRevision = source?.manualRetry?.definitionRevision ?? source?.revision
      const usesCurrentDefinition = request.kind !== 'retry' || sourceRevision !== definition.revision
      const config = !usesCurrentDefinition && source ? source : definition
      if (request.kind === 'run-now') {
        const reason = scheduledRunNowRestriction(definition, data.occurrences.filter(run => run.definitionId === definition.id))
        if (reason) throw new AppError('INVALID_STATE', { message: reason })
      }
      if (!config.plan || (usesCurrentDefinition && (definition.planInputKey !== planInputKey(definition.input) ||
        (request.kind !== 'run-now' && definition.revision !== sourceRevision && !definition.enabled && definition.pausedAt == null)))) {
        throw new AppError('INVALID_STATE', { message: scheduledRetryMessages.rerunConfigChanged })
      }
      if (request.kind !== 'run-now' && data.occurrences.some(run => !terminalScheduledRuns.has(run.status) && run.manualRetry?.sourceRunId === request.runId)) {
        throw new AppError('INVALID_STATE', { message: scheduledRetryMessages.rerunAlreadyActive })
      }
      if (this.timer.state !== 'running') throw new AppError('INVALID_STATE', { message: scheduledRetryMessages.schedulerStopped })
      const now = this.now()
      const referenceAt = usesCurrentDefinition ? now : source?.manualRetry?.referenceAt
      const manualRetry: NonNullable<ScheduledOccurrence['manualRetry']> = request.kind === 'run-now'
        ? { kind: 'run-now', definitionRevision: definition.revision, referenceAt: now }
        : { sourceRunId: request.runId, definitionRevision: definition.revision,
          ...(request.kind === 'rerun' ? { kind: 'rerun' as const, ...(request.inputStrategy === 'current' ? { inputStrategy: request.inputStrategy } : {}) } : {}),
          ...(referenceAt !== undefined ? { referenceAt } : {}) }
      data.occurrences.push({ id, taskId: randomUUID(), definitionId: definition.id, revision: config.revision,
        scheduledAt: !usesCurrentDefinition && source ? source.scheduledAt : definition.input.scheduledAt,
        input: structuredClone(config.input), plan: structuredClone(config.plan),
        ...(config.outputRequirements ? { outputRequirements: structuredClone(config.outputRequirements) } : {}),
        ...(config.nativeScriptPolicy ? { nativeScriptPolicy: config.nativeScriptPolicy } : {}),
        connectorRevision: config.connectorRevision ?? null,
        ...(config.connectorCatalog ? { connectorCatalog: structuredClone(config.connectorCatalog) } : {}),
        ...(config.wechatIntent ? { wechatIntent: structuredClone(config.wechatIntent) } : {}), manualRetry,
        ...(!usesCurrentDefinition && source?.resolvedDataRange ? { resolvedDataRange: structuredClone(source.resolvedDataRange) } : {}),
        status: 'pending', firstEligibleAt: now, startDeadline: now + 3600000, startedAt: null,
        finishedAt: null, nextRetryAt: null, error: null, attempts: [], stopReason: null })
      return id
    })
    this.assertScope(scope, generation)
    this.timer.request()
    return id
  }
  async check(runId: string, intent?: ScheduledRunIntent): Promise<void> {
    const scope = this.scope(), generation = this.generation
    const checkIntent = (run: ScheduledOccurrence | undefined) => {
      this.assertScope(scope, generation)
      intent?.guard()
      if (intent && (run?.status !== intent.expectedStatus || run.attempts.at(-1)?.id !== intent.expectedAttemptId)) {
        throw new AppError('CONFLICT', { message: '执行状态已变化，请重新查看后再操作。' })
      }
    }
    await this.options.repository.update(scope, data => {
      const run = data.occurrences.find(value => value.id === runId)
      checkIntent(run)
      if (!run || !['blocked', 'waiting_auth'].includes(run.status)) throw new AppError('INVALID_STATE')
      run.status = 'pending'; run.nextRetryAt = null
    })
    this.timer.request()
  }
  async cancel(runId: string, intent?: ScheduledRunIntent): Promise<void> {
    const scope = this.scope(), generation = this.generation
    await this.dispatcher.cancel(scope, runId, intent && { ...intent, guard: () => { this.assertScope(scope, generation); intent.guard() } })
    this.timer.request()
  }
  async scan(): Promise<void> {
    const scope = this.options.scope.currentScope()
    if (!scope) return
    const generation = this.generation
    await this.scans.run('scan', async () => {
      this.assertScope(scope, generation)
      const before = await this.options.repository.read(scope)
      const dueLogs: { level: 'info' | 'warn'; message: string; fields: Record<string, unknown> }[] = []
      if (before.definitions.some(item => item.enabled && !item.deleted && (item.input.mode === 'empty-text' || (item.nextRunAt !== null && item.nextRunAt <= this.now())))) await this.options.repository.update(scope, data => {
        this.assertScope(scope, generation)
        for (const item of data.definitions) {
          if (item.input.mode === 'empty-text') {
            if (item.enabled && !item.deleted) {
              const now = this.now()
              Object.assign(item, { enabled: false, nextRunAt: null, pausedAt: now, revision: item.revision + 1, updatedAt: now })
            }
            continue
          }
          if (!item.enabled || item.deleted || item.nextRunAt === null || item.nextRunAt > this.now() || !item.plan) continue
          const recurrence = item.input.recurrence ?? { frequency: 'once' as const, interval: 1 }
          const { points: missedSchedulePoints, following, consolidated } = dueScheduleWindow(item.nextRunAt, this.now(), recurrence, item.input.timezone, item.input.scheduledAt)
          const scheduledAt = missedSchedulePoints.at(-1)!
          for (const missedAt of missedSchedulePoints.slice(0, -1)) {
            const missedId = occurrenceId(item.id, missedAt)
            if (data.occurrences.some(run => run.id === missedId)) continue
            dueLogs.push({ level: 'warn', message: '========== [SCHEDULED TASK] MISSED OCCURRENCE RECORDED ==========', fields: {
              scheduledTaskId: item.id, occurrenceId: missedId, revision: item.revision,
              scheduledAt: missedAt, consolidated,
            } })
            const missedIssue: ScheduledOccurrence['error'] = {
              code: 'MISFIRE_COALESCED', message: consolidated ? '长期停机期间的较早时间点已合并；仅补执行最近一次安排。' : '此时间点已错过，仅补执行最近一次安排。', action: 'blocked',
            }
            data.occurrences.push({ id: missedId, definitionId: item.id, revision: item.revision, scheduledAt: missedAt, taskId: randomUUID(),
              input: structuredClone(item.input), plan: structuredClone(item.plan), status: 'missed', firstEligibleAt: this.now(),
              ...(item.outputRequirements ? { outputRequirements: structuredClone(item.outputRequirements) } : {}),
              startDeadline: Math.min(this.now() + 3600000, missedAt + 86400000), startedAt: null, finishedAt: this.now(), nextRetryAt: null,
              error: missedIssue,
              attempts: [], stopReason: null })
          }
          const id = occurrenceId(item.id, scheduledAt)
          if (!data.occurrences.some(run => run.id === id)) {
            const missed = this.now() - scheduledAt > 86400000
            dueLogs.push({ level: missed ? 'warn' : 'info', message: missed
              ? '========== [SCHEDULED TASK] DUE TIME OUTSIDE RECOVERY WINDOW =========='
              : '========== [SCHEDULED TASK] DUE OCCURRENCE CREATED ==========', fields: {
              scheduledTaskId: item.id, occurrenceId: id, revision: item.revision,
              scheduledAt, timezone: item.input.timezone, missed,
              recurrence: recurrence.frequency,
            } })
            const run: ScheduledOccurrence = { id, definitionId: item.id, revision: item.revision, scheduledAt, taskId: randomUUID(),
              input: structuredClone(item.input), plan: structuredClone(item.plan), status: missed ? 'missed' : 'pending',
              ...(item.outputRequirements ? { outputRequirements: structuredClone(item.outputRequirements) } : {}),
              ...(!missed && item.nativeScriptPolicy ? { nativeScriptPolicy: item.nativeScriptPolicy } : {}),
              connectorRevision: item.connectorRevision ?? null,
              ...(item.connectorCatalog ? { connectorCatalog: structuredClone(item.connectorCatalog) } : {}),
              ...(item.wechatIntent ? { wechatIntent: structuredClone(item.wechatIntent) } : {}),
              firstEligibleAt: this.now(), startDeadline: Math.min(this.now() + 3600000, scheduledAt + 86400000), startedAt: null,
              finishedAt: missed ? this.now() : null, nextRetryAt: null,
              error: missed ? { code: 'MISFIRE_WINDOW_EXCEEDED', message: '已错过执行时间超过 24 小时，本次不补执行。', action: 'blocked' } : null, attempts: [], stopReason: null }
            data.occurrences.push(run)
          }
          item.nextRunAt = following
          if (following === null) item.enabled = false
        }
      })
      this.assertScope(scope, generation)
      for (const entry of dueLogs) log[entry.level](entry.message, entry.fields)
      await this.dispatcher.scan(scope, () => this.assertScope(scope, generation))
    })
  }
  async recover(): Promise<void> {
    const scope = this.scope()
    log.info('========== [SCHEDULED TASK] RECOVERY SCAN START ==========')
    await this.dispatcher.recover(scope)
    log.info('========== [SCHEDULED TASK] RECOVERY SCAN COMPLETE ==========')
  }
  /** Only the immediately following shutdown may be undone, once, for the same session. */
  captureUpdateRecovery(): (recoverCreations: () => Promise<void>) => Promise<void> {
    const owner = this.options.scope.currentScope()
    const stoppedGeneration = this.generation + 1
    const initialState: string = this.timer.state
    const eligible = () => {
      const current = this.options.scope.currentScope()
      return initialState === 'running' && owner && current?.memberId === owner.memberId && current.enterpriseId === owner.enterpriseId &&
        this.generation === stoppedGeneration && this.timer.state === 'stopped'
    }
    let used = false
    return async recoverCreations => {
      if (used || !eligible()) return
      used = true
      await recoverCreations()
      if (eligible()) await this.resume(undefined, 'stopped')
    }
  }
  async resume(guard?: () => void, expectedState?: ScheduledSnapshot['schedulerState']): Promise<void> {
    const scope = this.scope()
    guard?.()
    if (expectedState !== undefined && expectedState !== this.timer.state) throw new AppError('CONFLICT', { message: '调度器状态已变化，请重新查看。' })
    this.timer.stop()
    const generation = ++this.generation
    await this.scans.run('scan', async () => { this.assertScope(scope, generation); await this.recover() })
    this.assertScope(scope, generation)
    this.timer.start()
    log.info('========== [SCHEDULED TASK] SCHEDULER RESUMED ==========')
  }
  stop(): void { this.generation++; this.timer.stop(); for (const controller of this.planning.values()) controller.abort(); this.planning.clear() }
  wake(): void { this.timer.request() }
  private async deadlines(): Promise<number[]> {
    if (!this.options.scope.currentScope()) return []
    const data = await this.list()
    const cleanupAt = this.dispatcher.cleanupDeadline()
    return [...(cleanupAt === null ? [] : [cleanupAt]), ...data.definitions.filter(item => item.enabled && item.nextRunAt !== null).map(item => item.nextRunAt!),
      ...data.occurrences.filter(run => !terminalScheduledRuns.has(run.status)).map(run => {
        if (['running', 'waiting_approval', 'launching', 'cancelling'].includes(run.status)) return this.now() + 2000
        if (['blocked', 'waiting_auth'].includes(run.status)) return run.startDeadline
        return run.nextRetryAt ?? this.now()
      })]
  }
}
