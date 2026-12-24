import { randomUUID } from 'node:crypto'
import { mkdir, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type {
  ClientTask,
  ClientTaskLogLevel,
  ClientTaskStats,
  ClientTaskStatus,
} from '../../src/shared/types'
import { TaskStatus } from '../../src/shared/types'
import { TaskPersistenceError, TaskStore, type TaskStorePort } from '../data/task-store'
import { findTaskFileIndex } from '../data/task-file-path'
import { ScopePath, TaskScopeError, assertSafeId, type TaskOwnerScope, type WorkspaceDirectoryNames } from '../data/scope-path'
import { WorkspaceDirectoryStore } from '../data/workspace-directory-store'
import { StorageLayout } from '../data/storage-layout'
import { DefaultWorkspaceSettingsStore } from '../data/default-workspace-settings-store'
import { TaskRunStore, type TaskRunStorePort } from '../data/task-run-store'
import { ArrangementCheckpointStore, type ArrangementCheckpointStorePort } from '../data/arrangement-checkpoint-store'
import { MediaStore } from '../data/media-store'
import { interruptArrangement } from '../domain/arrangement-execution'
import { classifyTaskLifecycle, type TaskLifecycleFinding, type TaskLifecycleRuntimeEvidence } from '../domain/task-lifecycle'
import {
  assertTaskTransition,
  canTransitionTask,
  TaskAdmissionError,
  isTaskExecutionStatus,
  isTaskTerminal,
} from '../domain/task-state-machine'
import { describeError } from '../common/redact'
import { logger } from '../common/logger'
import { appError } from '../errors/app-error'
import { silentTaskNotifier, type TaskNotifier } from './task-notifier'
import { wechatTaskOrigin } from '../domain/wechat-inbox'
import { nativeJournalProofSchema, nativePlanDigest, nativePlanSchema, nativeReceiptDigest, nativeReceiptSchema, type NativePublicationBinding, type NativePublicationJournal, type NativePublicationPlan, type NativePublicationReceipt } from '../domain/native-publication'
import { NativePublicationIndex } from '../data/native-publication-index'
import { ScriptStagingStore, type DirectRecordWriter, type ScriptStagingLease, type VerifyScriptStageStop } from '../data/script-staging-store'

const log = logger.child('task-manager')

export { TaskStatus } from '../../src/shared/types'
export { TaskPersistenceError } from '../data/task-store'
export { TaskScopeError } from '../data/scope-path'
export { TaskAdmissionError, InvalidTaskTransitionError } from '../domain/task-state-machine'
export type { ClientTask as Task, ClientTaskLog as TaskLog } from '../../src/shared/types'

export interface TaskLifecycleAuditFinding {
  taskId: string
  taskStatus: ClientTaskStatus
  activeRunId: string | null
  finding: TaskLifecycleFinding
  reconciled: boolean
}

export interface TaskLifecycleAuditResult {
  scanned: number
  limit: number
  findings: TaskLifecycleAuditFinding[]
  reconciled: number
}

type Task = ClientTask

function cloneTask(task: Task): Task {
  return { ...task,
    ...(task.conversationFileDeliveries ? { conversationFileDeliveries: structuredClone(task.conversationFileDeliveries) } : {}),
    ...(task.cloudDocuments ? { cloudDocuments: task.cloudDocuments.map(document => ({ ...document })) } : {}),
    ...(task.scheduledOrigin ? { scheduledOrigin: { ...task.scheduledOrigin } } : {}),
    ...(task.scheduledFollowup ? { scheduledFollowup: { ...task.scheduledFollowup } } : {}),
    ...(task.scheduledFollowupHashes ? { scheduledFollowupHashes: { ...task.scheduledFollowupHashes } } : {}),
    ...(task.wechatOrigin ? { wechatOrigin: { ...task.wechatOrigin } } : {}),
    ...(task.scheduledAdmission ? { scheduledAdmission: { ...task.scheduledAdmission } } : {}),
    ...(task.fileSaveIntents ? { fileSaveIntents: structuredClone(task.fileSaveIntents) } : {}),
    ...(task.localMediaReceipts ? { localMediaReceipts: structuredClone(task.localMediaReceipts) } : {}),
    ...(task.conversationFileDeliveries ? { conversationFileDeliveries: structuredClone(task.conversationFileDeliveries) } : {}),
    ...(task.externalFileReceipts ? { externalFileReceipts: structuredClone(task.externalFileReceipts) } : {}),
    files: [...task.files], logs: task.logs.map(log => ({ ...log })) }
}

function cloneTasks(tasks: Map<string, Task>): Map<string, Task> {
  return new Map(Array.from(tasks.entries(), ([id, task]) => [id, cloneTask(task)]))
}

export class TaskManager {
  private readonly paths: ScopePath
  private readonly workspaceDirectories: WorkspaceDirectoryStore
  private readonly defaultWorkspaceSettings: DefaultWorkspaceSettingsStore
  private readonly nativePublications: NativePublicationIndex
  private readonly scriptStaging: ScriptStagingStore
  private currentWorkspaceNames: WorkspaceDirectoryNames | undefined
  private tasks = new Map<string, Task>()
  /** Cached from the existing durable archive markers, scoped to the current owner. */
  private readonly hiddenTaskIds = new Set<string>()
  private readonly notifier: TaskNotifier
  private currentUser: TaskOwnerScope | null = null
  private initialized = false
  private initializing: Promise<void> | null = null
  private persistenceDegraded = false
  private readonly store: TaskStorePort
  private readonly runStore: TaskRunStorePort
  private mutationChain: Promise<void> = Promise.resolve()
  /**
   * scope 世代号。每次切换或清空当前用户都 +1，在途的 commit 靠它判断自己是否已经
   * 属于上一个 scope（C8）。clearCurrentUser 是同步的，所以世代号也必须同步递增。
   */
  private generation = 0
  private scopeLifetime?: AbortController
  private lifecycleAuditCursor = 0
  private readonly lifecycleMissingSince = new Map<string, { runId: string | null; since: number }>()

  constructor(
    userDataDir: string,
    notifier: TaskNotifier | null = null,
    store: TaskStorePort = new TaskStore(userDataDir),
    runStore: TaskRunStorePort = new TaskRunStore(userDataDir),
    private readonly checkpoints: ArrangementCheckpointStorePort = new ArrangementCheckpointStore(userDataDir),
    private readonly mediaArchive: Pick<MediaStore, 'isArchived'> = new MediaStore(userDataDir),
    private readonly generatedWorkspace?: Pick<import('../data/result-archive-store').ResultArchiveStore, 'prepareDefaultWorkspace'>,
    private readonly nativeJournal?: NativePublicationJournal,
    private readonly verifyScriptStageStop?: VerifyScriptStageStop,
  ) {
    this.paths = new ScopePath(userDataDir)
    this.workspaceDirectories = new WorkspaceDirectoryStore(userDataDir)
    this.defaultWorkspaceSettings = new DefaultWorkspaceSettingsStore(userDataDir)
    this.nativePublications = new NativePublicationIndex(userDataDir)
    this.scriptStaging = new ScriptStagingStore(userDataDir)
    this.notifier = notifier ?? silentTaskNotifier
    this.store = store
    this.runStore = runStore
  }

  async initialize(): Promise<void> {
    if (this.initialized) return
    if (!this.initializing) {
      this.initializing = this.store.initialize().then(() => {
        this.initialized = true
      })
    }
    await this.initializing
  }

  async setCurrentUser(memberId: string, enterpriseId: string, workspaceNames?: WorkspaceDirectoryNames): Promise<void> {
    await this.ensureInitialized()
    const scope = { memberId, enterpriseId }
    this.validateScope(scope)

    // C8：scope 切换必须与 commit 共用同一条串行链。原来它直接改 currentUser 与 tasks，
    // 在途的 commit 恢复执行后会拿新 scope 的 tasks 去覆盖旧 scope 的文件
    // ——旧 scope 的数据被写成新 scope 的内容，新 scope 的内存状态又被回滚。
    await this.serialize(async () => {
      const generation = this.invalidateCurrentScope()
      this.currentWorkspaceNames = undefined
      this.tasks.clear()
      this.hiddenTaskIds.clear()
      this.lifecycleMissingSince.clear()
      this.notifyTaskListUpdate()

      const loadedTasks = (await this.store.load(scope)).map(cloneTask)
      const archived = await Promise.all(loadedTasks.map(async task => {
        try {
          return await this.mediaArchive.isArchived(scope, task.id) ? task.id : null
        } catch (error) {
          // An unreadable deletion marker must not republish a possibly deleted record.
          log.warn('task archive visibility unavailable', { taskId: task.id, cause: describeError(error) })
          return task.id
        }
      }))
      if (this.generation !== generation) throw new TaskScopeError('Task scope changed while loading record visibility.')
      for (const id of archived) if (id !== null) this.hiddenTaskIds.add(id)
      const interruptedRuns = new Map<string, string>()
      let recovered = false
      for (const task of loadedTasks) {
        const pausedWithActiveRun = task.status === TaskStatus.PAUSED && task.activeRunId !== null
        if (
          task.status !== TaskStatus.RUNNING &&
          task.status !== TaskStatus.WAITING_APPROVAL &&
          !(task.status === TaskStatus.PENDING && task.activeRunId) &&
          !pausedWithActiveRun
        ) continue
        if (!pausedWithActiveRun) assertTaskTransition(task.status, TaskStatus.INTERRUPTED)
        if (task.activeRunId) interruptedRuns.set(task.id, task.activeRunId)
        task.lastRunId = task.activeRunId
        task.lastRunStartedAt = task.currentRunStartedAt ??
          (task.status === TaskStatus.RUNNING || task.status === TaskStatus.WAITING_APPROVAL ? task.startedAt : null)
        task.lastRunEndedAt = Date.now()
        task.currentRunStartedAt = null
        task.queuedAt = null
        if (!pausedWithActiveRun) task.status = TaskStatus.INTERRUPTED
        task.stateRevision = (task.stateRevision ?? 0) + 1
        task.activeRunId = null
        const recoveryMessage = pausedWithActiveRun
          ? 'Previous session ended; paused task run was detached.'
          : 'Previous session ended; task interrupted.'
        if (!task.logs.some(log => log.message === recoveryMessage)) {
          task.logs.push({ timestamp: Date.now(), message: recoveryMessage, level: 'warning' })
        }
        recovered = true
      }

      this.persistenceDegraded = false

      for (const task of loadedTasks) {
        if (task.status !== TaskStatus.INTERRUPTED && !interruptedRuns.has(task.id)) continue
        try {
          const checkpoint = await this.checkpoints.get(scope, task.id)
          if (!checkpoint) continue
          const terminal = checkpoint.state.status === 'completed' || checkpoint.state.status === 'stopped'
          if (!checkpoint.activeRunId && !terminal) continue
          const previousRunId = interruptedRuns.get(task.id)
          if (previousRunId && checkpoint.activeRunId && checkpoint.activeRunId !== previousRunId) {
            throw new TaskPersistenceError('Arrangement checkpoint belongs to a different run.')
          }
          // Also repair tasks already saved as interrupted by an earlier startup.
          if (!previousRunId && checkpoint.activeRunId) {
            const run = await this.runStore.get(scope, task.id, checkpoint.activeRunId)
            if (!run || !['running', 'interrupted', ...(terminal ? ['completed', 'stopped', 'cancelled'] : [])].includes(run.outcome)) {
              throw new TaskPersistenceError('Arrangement run interruption cannot be verified.')
            }
          }
          if (terminal) {
            const runId = previousRunId ?? checkpoint.activeRunId
            if (runId) await this.runStore.finish(scope, task.id, runId, checkpoint.state.status === 'completed' ? 'completed' : 'stopped')
          }
          await this.checkpoints.save(scope, {
            ...checkpoint,
            activeRunId: null,
            state: interruptArrangement(checkpoint.state, 'client-crash'),
            updatedAt: Date.now(),
          })
          if (terminal) {
            task.status = checkpoint.state.status === 'completed' ? TaskStatus.COMPLETED : TaskStatus.PAUSED
            task.completedAt = task.status === TaskStatus.COMPLETED ? checkpoint.updatedAt : null
            task.error = null
            recovered = true
          }
        } catch (error) {
          this.persistenceDegraded = true
          log.warn('failed to recover arrangement checkpoint', { taskId: task.id, cause: describeError(error) })
        }
      }

      try {
        await this.runStore.markActiveRunsInterrupted(scope)
      } catch (error) {
        this.persistenceDegraded = true
        log.warn('failed to recover persisted task runs', { cause: describeError(error) })
      }

      if (recovered) {
        try {
          await this.store.save(scope, loadedTasks)
        } catch (error) {
          this.persistenceDegraded = true
          log.warn('failed to persist recovered tasks', { cause: describeError(error) })
        }
      }

      let nextTasks = new Map(loadedTasks.map(task => [task.id, task]))
      if (!this.persistenceDegraded && generation === this.generation) {
        nextTasks = await this.recoverNativePublications(scope, generation, nextTasks)
      }
      if (!this.persistenceDegraded && generation === this.generation && this.verifyScriptStageStop) {
        try {
          await this.scriptStaging.recover(scope, this.verifyScriptStageStop, () => {
            if (generation !== this.generation) throw new TaskScopeError('Task scope changed during script staging recovery.')
          })
        } catch {
          log.warn('script staging recovery unavailable')
        }
      }
      if (generation !== this.generation) throw new TaskScopeError('Task scope changed during recovery.')
      this.currentUser = scope
      this.currentWorkspaceNames = workspaceNames ? { ...workspaceNames } : undefined
      this.tasks = nextTasks
    })
    this.notifyTaskListUpdate()
  }

  private invalidateCurrentScope(): number {
    const generation = ++this.generation
    this.currentUser = null
    const previous = this.scopeLifetime
    this.scopeLifetime = undefined
    previous?.abort()
    return generation
  }

  clearCurrentUser(): void {
    this.invalidateCurrentScope()
    this.currentWorkspaceNames = undefined
    this.tasks.clear()
    this.hiddenTaskIds.clear()
    this.lifecycleMissingSince.clear()
    this.persistenceDegraded = false
    this.notifyTaskListUpdate()
  }

  hasCurrentUser(): boolean {
    return this.currentUser !== null
  }

  getCurrentUserScope(): TaskOwnerScope | null {
    return this.currentUser ? { ...this.currentUser } : null
  }

  captureCurrentScopeSignal(): AbortSignal {
    if (!this.currentUser) throw new TaskScopeError()
    this.scopeLifetime ??= new AbortController()
    return this.scopeLifetime.signal
  }

  captureCurrentScopeAssertion(): () => void {
    const scope = this.currentUser
    if (!scope) throw new TaskScopeError()
    const generation = this.generation
    return () => this.assertCurrentScope(scope, generation)
  }

  /** Allocates an isolated root for cleanup by this run only, without restart recovery. */
  async allocateActiveScriptStaging(): Promise<{ root: string; assertActive: () => void }> {
    const scope = this.currentUser
    if (!scope) throw new TaskScopeError()
    const assertActive = this.captureCurrentScopeAssertion()
    const root = await this.scriptStaging.allocateActiveRoot(scope)
    assertActive()
    return { root, assertActive }
  }

  async acquireDirectScriptLease(root: string, encode?: DirectRecordWriter): Promise<() => Promise<void>> {
    const scope = this.currentUser
    if (!scope) throw new TaskScopeError()
    return this.scriptStaging.acquireDirectLease(scope, root, encode)
  }

  /** Only an internal backend with a trusted recovery verifier may create recoverable staging leases. */
  async allocateScriptStaging(): Promise<ScriptStagingLease> {
    if (!this.verifyScriptStageStop) throw new Error('Script staging recovery backend unavailable.')
    const scope = this.currentUser
    const assertActive = this.captureCurrentScopeAssertion()
    if (!scope) throw new TaskScopeError()
    const lease = await this.scriptStaging.allocate(scope)
    assertActive()
    return { ...lease, assertActive, async record(parent, root) {
      assertActive()
      const target = await lease.record(parent, root)
      assertActive()
      return target
    } }
  }

  /** Bounded, scope-local inspection of current admissions and execution snapshots. */
  async auditTaskLifecycles(options: {
    runtime?: (taskId: string) => TaskLifecycleRuntimeEvidence | null
    limit?: number
    now?: number
    missingGraceMs?: number
    reconcile?: boolean
    budgetMs?: number
  } = {}): Promise<TaskLifecycleAuditResult> {
    const scope = await this.requireCurrentUser()
    const generation = this.generation
    const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(50, Math.floor(options.limit!))) : 50
    const started = performance.now()
    const budgetMs = Number.isFinite(options.budgetMs) ? Math.max(1, Math.min(2_000, options.budgetMs!)) : 2_000
    const now = options.now ?? Date.now()
    const missingGraceMs = Math.max(0, options.missingGraceMs ?? 60_000)
    const candidates = Array.from(this.tasks.values()).filter(task =>
      task.activeRunId !== null || isTaskExecutionStatus(task.status) || task.status === TaskStatus.PENDING)
    const count = Math.min(limit, candidates.length)
    const selected = Array.from({ length: count }, (_, index) => candidates[(this.lifecycleAuditCursor + index) % candidates.length]!)
    const findings: TaskLifecycleAuditFinding[] = []
    let reconciled = 0

    for (const snapshot of selected) {
      if (this.generation !== generation || this.currentUser !== scope || performance.now() - started >= budgetMs) break
      this.lifecycleAuditCursor = (this.lifecycleAuditCursor + 1) % candidates.length
      const task = cloneTask(snapshot)
      const activeRunId = task.activeRunId
      const [run, checkpoint] = await Promise.all([
        activeRunId ? this.runStore.get(scope, task.id, activeRunId) : Promise.resolve(null),
        this.checkpoints.get(scope, task.id, { readOnly: true }),
      ])
      if (this.generation !== generation || this.currentUser !== scope) break
      const runtime = options.runtime?.(task.id) ?? null
      const ownsCurrentRun = runtime !== null && runtime.runId === activeRunId
      if (ownsCurrentRun || !activeRunId && !isTaskExecutionStatus(task.status)) this.lifecycleMissingSince.delete(task.id)
      let missingForMs: number | null = null
      if (options.runtime !== undefined && !ownsCurrentRun && (activeRunId !== null || isTaskExecutionStatus(task.status))) {
        const previous = this.lifecycleMissingSince.get(task.id)
        if (!previous || previous.runId !== activeRunId || now < previous.since) {
          this.lifecycleMissingSince.set(task.id, { runId: activeRunId, since: now })
          missingForMs = 0
        } else {
          missingForMs = Math.max(0, now - previous.since)
        }
      }
      const classified = classifyTaskLifecycle({
        task, runtime,
        run,
        checkpoint: checkpoint ? { activeRunId: checkpoint.activeRunId, lastRunId: checkpoint.lastRunId ?? null,
          status: checkpoint.state.status, updatedAt: checkpoint.updatedAt } : null,
        missingForMs,
        missingGraceMs,
      })
      let didReconcile = false
      if (options.reconcile && options.runtime && run && classified.kind === 'terminal-evidence') {
        didReconcile = await this.reconcileTaskLifecycle({
          scope, generation, taskId: task.id, expectedRunId: task.activeRunId, expectedRevision: task.stateRevision ?? 0,
          expectedStatus: task.status, targetStatus: classified.targetStatus, endedAt: classified.endedAt,
          startedAt: classified.startedAt, runtime: options.runtime,
          error: classified.targetStatus === TaskStatus.FAILED ? describeError(run.error ?? 'The task run failed.') : undefined,
        })
        if (didReconcile) reconciled++
      }
      findings.push({ taskId: task.id, taskStatus: task.status, activeRunId, finding: classified, reconciled: didReconcile })
    }
    return { scanned: findings.length, limit, findings, reconciled }
  }

  isPersistenceDegraded(): boolean {
    return this.persistenceDegraded
  }

  async recoverPersistence(): Promise<void> {
    const scope = await this.requireCurrentUser()
    await this.setCurrentUser(scope.memberId, scope.enterpriseId, this.currentWorkspaceNames)
    if (this.persistenceDegraded) throw new TaskPersistenceError('Task history recovery did not complete.')
  }

  async prepareDirectorySelection(currentPath?: string): Promise<string> {
    const scope = await this.requireCurrentUser()
    const generation = this.generation
    this.assertCurrentScope(scope, generation)
    const chosen = currentPath?.trim()
    if (chosen && await stat(chosen).then(info => info.isDirectory(), () => false)) {
      this.assertCurrentScope(scope, generation)
      return chosen
    }
    this.assertCurrentScope(scope, generation)
    const generated = await this.generatedWorkspace?.prepareDefaultWorkspace(scope, undefined, () => this.assertCurrentScope(scope, generation))
    this.assertCurrentScope(scope, generation)
    if (generated) return generated
    const configured = await this.defaultWorkspaceSettings.read()
    if (configured) {
      await mkdir(configured, { recursive: true })
      this.assertCurrentScope(scope, generation)
      return configured
    }
    const names = await this.workspaceDirectories.resolve(scope, this.currentWorkspaceNames)
    this.assertCurrentScope(scope, generation)
    const defaultPath = this.paths.defaultWorkspaceRoot(scope, names)
    await mkdir(defaultPath, { recursive: true })
    this.assertCurrentScope(scope, generation)
    return defaultPath
  }

  async getDefaultWorkspaceDirectory(): Promise<string | null> {
    const scope = await this.requireCurrentUser()
    const generation = this.generation
    this.assertCurrentScope(scope, generation)
    const path = (await new StorageLayout(this.paths).read(scope))?.paths.workspace ?? await this.defaultWorkspaceSettings.read()
    this.assertCurrentScope(scope, generation)
    return path
  }

  async setDefaultWorkspaceDirectory(path: string | null): Promise<void> {
    const scope = await this.requireCurrentUser()
    const generation = this.generation
    this.assertCurrentScope(scope, generation)
    if (await new StorageLayout(this.paths).read(scope)) throw new Error('STORAGE_LAYOUT_ACTIVE')
    await this.defaultWorkspaceSettings.write(path)
    this.assertCurrentScope(scope, generation)
  }

  async createTask(
    title: string,
    prompt: string,
    workDir?: string,
    subscriptionId: string | null = null,
    reserved?: string | { id: string; origin: import('../../src/shared/scheduled-tasks').ScheduledOrigin }
      | { id: string; wechat: NonNullable<ClientTask['wechatOrigin']>; assertCurrent: () => void }
      | { id: string; followup: NonNullable<ClientTask['scheduledFollowup']> },
  ): Promise<Task> {
    const user = await this.requireCurrentUser()
    const generation = this.generation
    this.assertCurrentScope(user, generation)
    const reservation = typeof reserved === 'object' && 'origin' in reserved ? reserved : undefined
    const connector = typeof reserved === 'object' && 'wechat' in reserved ? reserved : undefined
    const followup = typeof reserved === 'object' && 'followup' in reserved ? reserved.followup : undefined
    const wechat = connector ? wechatTaskOrigin.parse(connector.wechat) : undefined
    connector?.assertCurrent()
    const id = typeof reserved === 'object' ? reserved.id : reserved ?? randomUUID()
    assertSafeId(id, 'taskId')
    const matchesReservation = (existing: Task) => wechat
      // The binding owns the reservation; its original model is only a provisioning default.
      ? existing.wechatOrigin?.bindingId === wechat.bindingId
      : followup ? existing.scheduledFollowup?.taskId === followup.taskId && existing.scheduledFollowup.occurrenceId === followup.occurrenceId
        && existing.scheduledFollowup.definitionId === followup.definitionId
      : !!reservation && existing.scheduledOrigin?.occurrenceId === reservation.origin.occurrenceId && existing.scheduledOrigin.definitionId === reservation.origin.definitionId
    if (reservation || connector || followup) {
      const existing = this.tasks.get(id)
      if (existing) {
        if (!matchesReservation(existing)) throw new TaskAdmissionError('Reserved task belongs to another origin.')
        return cloneTask(existing)
      }
    } else if (this.tasks.has(id)) throw new TaskScopeError('Task already exists.')
    const explicit = workDir?.trim()
    const assert = () => this.assertCurrentScope(user, generation)
    const generated = explicit || wechat ? undefined : await this.generatedWorkspace?.prepareDefaultWorkspace(user, id, assert).catch(cause => {
      assert()
      throw appError('INVALID_STATE', { message: '生成文件保存位置不可用，请重新连接或在设置中选择其他文件夹。', cause })
    })
    const configured = explicit || generated || wechat ? null : await this.defaultWorkspaceSettings.read()
    const names = explicit || generated || configured || wechat ? undefined : await this.workspaceDirectories.resolve(user, this.currentWorkspaceNames)
    this.assertCurrentScope(user, generation)
    const resolvedWorkDir = wechat ? null : explicit || generated || (configured ? join(configured, id) : this.paths.defaultWorkspaceDir(user, id, names))
    if (resolvedWorkDir && !generated) await mkdir(resolvedWorkDir, { recursive: true })
    const task: Task = {
      id, title, prompt, status: TaskStatus.PENDING, workDir: resolvedWorkDir,
      createdAt: Date.now(), startedAt: null, completedAt: null, error: null, files: [], logs: [],
      ownerId: user.memberId, ownerEnterpriseId: user.enterpriseId,
      subscriptionId, activeRunId: null,
      ...(reservation ? { scheduledOrigin: { ...reservation.origin } } : {}),
      ...(followup ? { scheduledFollowup: { ...followup } } : {}),
      ...(wechat ? { wechatOrigin: wechat } : {}),
    }
    let persistedTask = task
    try {
      await this.commit(nextTasks => {
        connector?.assertCurrent()
        const existing = nextTasks.get(task.id)
        if (existing) {
          if (!matchesReservation(existing)) throw new TaskAdmissionError('Task already exists.')
          persistedTask = existing
          return
        }
        nextTasks.set(task.id, task)
      }, generation)
    } catch (error) {
      if (resolvedWorkDir && !explicit && !generated && !this.tasks.has(id)) await rm(resolvedWorkDir, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
    this.notifyTaskUpdate(task.id)
    return cloneTask(persistedTask)
  }

  async admitTask(taskId: string, runId: string, guard?: () => void, wechatBindingId?: string): Promise<void> {
    await this.requireTask(taskId)
    await this.commit(nextTasks => {
      guard?.()
      const nextTask = nextTasks.get(taskId)
      if (!nextTask) throw new TaskScopeError('Task not found.')
      if (nextTask.wechatOrigin?.bindingId !== wechatBindingId || (wechatBindingId && !guard)) throw new TaskAdmissionError()
      if (nextTask.activeRunId) throw new TaskAdmissionError()
      if (nextTask.scheduledAdmission) throw new TaskAdmissionError('Scheduled occurrence was already admitted.')
      if (wechatBindingId && nextTask.status !== TaskStatus.PENDING) {
        assertTaskTransition(nextTask.status, TaskStatus.PENDING)
        nextTask.status = TaskStatus.PENDING
        nextTask.startedAt = null
        nextTask.completedAt = null
      }
      if (nextTask.status !== TaskStatus.PENDING) {
        throw new TaskAdmissionError(`Task cannot be admitted while it is ${nextTask.status}.`)
      }
      nextTask.executionHealth = undefined
      nextTask.startFailureAt = null
      nextTask.error = null
      nextTask.activeRunId = runId
      if (nextTask.scheduledOrigin) nextTask.scheduledAdmission = { runId, admittedAt: Date.now() }
      nextTask.queuedAt = Date.now()
      nextTask.currentRunStartedAt = null
    })
    this.notifyTaskUpdate(taskId)
  }

  /** Records a failure before admission without pretending that a run executed. */
  async recordStartFailure(taskId: string, error: string): Promise<boolean> {
    await this.requireTask(taskId)
    const safeError = describeError(error)
    let changed = false
    await this.commit(nextTasks => {
      const task = nextTasks.get(taskId)
      if (!task || task.wechatOrigin || task.status !== TaskStatus.PENDING || task.activeRunId !== null) return
      task.executionHealth = 'start-failed'
      task.startFailureAt = Date.now()
      task.error = safeError
      task.logs.push({ timestamp: task.startFailureAt, message: `启动失败：${safeError}`, level: 'error' })
      changed = true
    })
    if (changed) this.notifyTaskUpdate(taskId)
    return changed
  }

  async setTaskEmployee(taskId: string, subscriptionId: string): Promise<Task> {
    await this.requireTask(taskId)
    await this.commit(nextTasks => {
      const task = nextTasks.get(taskId)
      if (!task) throw new TaskScopeError('Task not found.')
      if (task.wechatOrigin) throw new TaskAdmissionError('WeChat conversations cannot switch employee.')
      if (task.activeRunId || isTaskExecutionStatus(task.status)) {
        throw new TaskAdmissionError('A running task cannot switch employee.')
      }
      task.subscriptionId = subscriptionId
    })
    this.notifyTaskUpdate(taskId)
    return (await this.getTask(taskId)) as Task
  }

  async setWechatModel(taskId: string, bindingId: string, model: { modelId: string; subscriptionId: string }, assertCurrent: () => void): Promise<void> {
    const generation = this.generation
    const origin = wechatTaskOrigin.parse({ bindingId, modelId: model.modelId })
    await this.commit(tasks => {
      assertCurrent()
      const task = tasks.get(taskId)
      if (!task || this.hiddenTaskIds.has(taskId) || task.wechatOrigin?.bindingId !== bindingId ||
          task.activeRunId || isTaskExecutionStatus(task.status)) throw new TaskAdmissionError()
      task.wechatOrigin = origin
      task.subscriptionId = model.subscriptionId
    }, generation)
    assertCurrent()
    this.notifyTaskUpdate(taskId)
  }

  async clearTaskRun(taskId: string, expectedRunId?: string): Promise<void> {
    // C9：唯一检查点在 mutate 闭包内。放在外面就是 check-then-commit：
    // 两者之间 activeRunId 可能已经换成另一个 run，那就会清掉不该清的准入。
    let changed = false
    await this.commit(nextTasks => {
      const nextTask = nextTasks.get(taskId)
      if (!nextTask || (expectedRunId && nextTask.activeRunId !== expectedRunId)) return
      const runId = nextTask.activeRunId
      if (runId) {
        nextTask.lastRunId = runId
        nextTask.lastRunStartedAt = nextTask.currentRunStartedAt
        nextTask.lastRunEndedAt = Date.now()
        nextTask.currentRunStartedAt = null
        nextTask.queuedAt = null
      }
      nextTask.activeRunId = null
      changed = true
    })
    if (changed) this.notifyTaskUpdate(taskId)
  }

  async settleTaskRun(
    taskId: string,
    runId: string,
    status: ClientTaskStatus,
    error?: string,
  ): Promise<boolean> {
    await this.requireTask(taskId)
    let changed = false
    await this.commit(nextTasks => {
      const task = nextTasks.get(taskId)
      if (!task || task.activeRunId !== runId) return
      assertTaskTransition(task.status, status)
      task.status = status
      task.activeRunId = null
      task.error = error ?? null
      task.lastRunId = runId
      task.lastRunStartedAt = task.currentRunStartedAt
      task.lastRunEndedAt = Date.now()
      task.currentRunStartedAt = null
      task.queuedAt = null
      task.completedAt = status === TaskStatus.COMPLETED || status === TaskStatus.FAILED ? Date.now() : null
      if (status === TaskStatus.PENDING) task.startedAt = null
      changed = true
    })
    if (changed) this.notifyTaskUpdate(taskId)
    return changed
  }

  async getTasksBySubscription(subscriptionId: string): Promise<Task[]> {
    return (await this.getAllTasks()).filter(task => task.subscriptionId === subscriptionId)
  }

  async getTask(taskId: string): Promise<Task | null> {
    await this.requireCurrentUser()
    const task = this.tasks.get(taskId)
    return task ? cloneTask(task) : null
  }

  async getAllTasks(): Promise<Task[]> {
    await this.requireCurrentUser()
    return Array.from(this.tasks.values()).sort((a, b) => b.createdAt - a.createdAt).map(cloneTask)
  }

  async updateTaskStatus(taskId: string, status: ClientTaskStatus, error?: string): Promise<void> {
    await this.requireTask(taskId)
    await this.commit(nextTasks => {
      const nextTask = nextTasks.get(taskId)
      if (!nextTask) return
      assertTaskTransition(nextTask.status, status)
      if (status === TaskStatus.RUNNING) {
        const now = Date.now()
        if (!nextTask.startedAt) nextTask.startedAt = now
        if (nextTask.currentRunStartedAt == null) nextTask.currentRunStartedAt = now
        nextTask.queuedAt = null
      }
      if (status === TaskStatus.COMPLETED || status === TaskStatus.FAILED) nextTask.completedAt = Date.now()
      if (status === TaskStatus.RUNNING) {
        nextTask.executionHealth = undefined
        nextTask.startFailureAt = null
        nextTask.error = null
        nextTask.completedAt = null
      }
      if (status === TaskStatus.PENDING) {
        nextTask.error = null
        nextTask.completedAt = null
        nextTask.startedAt = null
        nextTask.executionHealth = undefined
        nextTask.startFailureAt = null
        nextTask.queuedAt = null
        nextTask.currentRunStartedAt = null
      }
      nextTask.status = status
      if (error) nextTask.error = error
    })
    this.notifyTaskUpdate(taskId)
  }

  async addTaskLog(taskId: string, message: string, level: ClientTaskLogLevel = 'info'): Promise<void> {
    await this.requireTask(taskId)
    await this.commit(nextTasks => {
      const nextTask = nextTasks.get(taskId)
      if (nextTask) nextTask.logs.push({ timestamp: Date.now(), message, level })
    })
    this.notifyTaskUpdate(taskId)
  }

  async beginNativeDelivery(taskId: string, runId: string, callId: string, signal: AbortSignal): Promise<void> {
    if (!callId || callId.length > 256) throw new Error('Invalid native call ID.')
    await this.commit(nextTasks => {
      signal.throwIfAborted()
      const task = nextTasks.get(taskId)
      if (!task || task.activeRunId !== runId || task.scheduledOrigin || task.wechatOrigin) throw new Error('Inactive native delivery.')
      const rows = task.conversationFileDeliveries ??= []
      if (rows.some(row => row.runId === runId && row.callId === callId)) throw new Error('Duplicate native call ID.')
      rows.push({ runId, callId, fileIndexes: [] })
    }, this.generation)
    this.notifyTaskUpdate(taskId)
  }

  /** Host only: seal the ordered output plan before publication, after the command has run. */
  async prepareNativePublication(input: unknown, signal: AbortSignal): Promise<{ binding: NativePublicationBinding; assertActive: () => void }> {
    const plan = nativePlanSchema.parse(input)
    const generation = this.generation
    const scope = await this.requireCurrentUser()
    await this.commit(async tasks => {
      signal.throwIfAborted()
      const task = tasks.get(plan.taskId)
      const row = task?.conversationFileDeliveries?.find(r => r.runId === plan.runId && r.callId === plan.callId)
      if (!row || !task?.workDir || task.activeRunId !== plan.runId || task.scheduledOrigin || task.wechatOrigin ||
        this.hiddenTaskIds.has(task.id) || scope.enterpriseId !== plan.enterpriseId || scope.memberId !== plan.memberId ||
        task.ownerEnterpriseId !== plan.enterpriseId || task.ownerId !== plan.memberId || row.publication || row.fileIndexes.length) {
        throw new Error('Invalid native publication binding.')
      }
      // An index-only record left by a failed task commit cannot authorize publication or recovery.
      await this.nativePublications.prepare(scope, plan)
      this.assertCurrentScope(scope, generation)
      signal.throwIfAborted()
      row.publication = { planDigest: nativePlanDigest(plan, task.workDir) }
    }, generation)
    const assertActive = () => {
      signal.throwIfAborted()
      this.assertCurrentScope(scope, generation)
      const { task, publication } = this.nativePublicationBinding(scope, this.tasks.get(plan.taskId), plan)
      if (task.activeRunId !== plan.runId || publication.receiptDigest) throw new Error('Inactive native publication.')
    }
    assertActive()
    const { workspace, publication } = this.nativePublicationBinding(scope, this.tasks.get(plan.taskId), plan)
    return { binding: { plan, workspace, planDigest: publication.planDigest }, assertActive }
  }

  /** Only the trusted host publisher may supply a verified terminal receipt. */
  async recordNativePublicationReceipt(input: unknown): Promise<void> {
    const receipt = nativeReceiptSchema.parse(input)
    const generation = this.generation
    const scope = await this.requireCurrentUser()
    await this.serialize(async () => {
      this.assertCurrentScope(scope, generation)
      const { publication } = this.nativePublicationBinding(scope, this.tasks.get(receipt.plan.taskId), receipt.plan)
      if (publication.receiptDigest) {
        if (publication.receiptDigest !== nativeReceiptDigest(publication.planDigest, receipt.outcomes)) throw new Error('Native publication receipt changed.')
        return
      }
      await this.nativePublications.seal(scope, receipt)
      this.assertCurrentScope(scope, generation)
    })
  }

  /** Caller must obtain a final receipt from the host journal, never from tool output or the renderer. */
  async reconcileNativePublication(input: unknown): Promise<void> {
    const receipt = nativeReceiptSchema.parse(input)
    const generation = this.generation
    const scope = await this.requireCurrentUser()
    this.assertCurrentScope(scope, generation)
    await this.recordNativePublicationReceipt(receipt)
    let changed = false
    await this.commit(tasks => {
      changed = this.applyNativePublication(scope, tasks.get(receipt.plan.taskId), receipt)
      if (!changed) return false
    }, generation)
    this.assertCurrentScope(scope, generation)
    if (changed) this.notifyTaskUpdate(receipt.plan.taskId)
    await this.acknowledgeNativePublications(scope, [receipt])
  }

  private nativePublicationBinding(scope: TaskOwnerScope, task: Task | undefined, plan: NativePublicationPlan) {
    const row = task?.conversationFileDeliveries?.find(r => r.runId === plan.runId && r.callId === plan.callId)
    const publication = row?.publication
    if (!task?.workDir || !row || !publication || task.wechatOrigin || task.scheduledOrigin || this.hiddenTaskIds.has(task.id) ||
      scope.enterpriseId !== plan.enterpriseId || scope.memberId !== plan.memberId ||
      task.ownerEnterpriseId !== plan.enterpriseId || task.ownerId !== plan.memberId ||
      publication.planDigest !== nativePlanDigest(plan, task.workDir)) throw new Error('Native publication does not match task binding.')
    return { task, workspace: task.workDir, row, publication }
  }

  private applyNativePublication(scope: TaskOwnerScope, target: Task | undefined, { plan, outcomes }: NativePublicationReceipt): boolean {
    const { task, workspace, row, publication } = this.nativePublicationBinding(scope, target, plan)
    const digest = nativeReceiptDigest(publication.planDigest, outcomes)
    if (publication.receiptDigest) {
      if (publication.receiptDigest !== digest) throw new Error('Native publication receipt changed.')
      return false
    }
    if (row.fileIndexes.length) throw new Error('Unexpected entries in pending native publication.')
    // An alias may have been retargeted after publication. Compare recorded spellings, not today's filesystem.
    const indexes = new Map<string, number>()
    for (const [i, file] of task.files.entries()) {
      const key = resolve(workspace, file)
      if (file && !indexes.has(key)) indexes.set(key, i)
    }
    for (const [position, status] of outcomes.entries()) {
      if (status !== 'installed') continue
      const path = plan.paths[position]!
      const key = resolve(workspace, path)
      let index = indexes.get(key)
      if (index === undefined) { index = task.files.length; task.files.push(path); indexes.set(key, index) }
      if (!row.fileIndexes.includes(index)) row.fileIndexes.push(index)
    }
    publication.receiptDigest = digest
    return true
  }

  private async recoverNativePublications(scope: TaskOwnerScope, generation: number, tasks: Map<string, Task>): Promise<Map<string, Task>> {
    try {
      const entries = await this.nativePublications.recoverable(scope)
      if (!entries.length || generation !== this.generation) return tasks
      const next = cloneTasks(tasks)
      const settled: NativePublicationReceipt[] = []
      const signal = AbortSignal.timeout(5_000)
      let changed = false
      for (const entry of entries) {
        if (generation !== this.generation) return tasks
        try {
          const { plan } = entry
          let outcomes = entry.outcomes
          if (!outcomes) {
            if (!this.nativeJournal || signal.aborted) continue
            const { workspace, publication } = this.nativePublicationBinding(scope, next.get(plan.taskId), plan)
            if (publication.receiptDigest) continue
            const proof = await this.nativeJournal.readTerminal({ plan: structuredClone(plan), workspace, planDigest: publication.planDigest }, signal)
            if (generation !== this.generation) return tasks
            if (signal.aborted || proof == null) continue
            const verified = nativeJournalProofSchema.parse(proof)
            if (verified.planDigest !== publication.planDigest || verified.outcomes.length !== plan.paths.length) {
              throw new Error('Native journal proof does not match task binding.')
            }
            outcomes = verified.outcomes
            await this.nativePublications.seal(scope, { plan, outcomes })
            if (generation !== this.generation) return tasks
          }
          const receipt = { plan, outcomes }
          changed = this.applyNativePublication(scope, next.get(receipt.plan.taskId), receipt) || changed
          settled.push(receipt)
        } catch {
          log.warn('skipped unmatched native publication receipt')
        }
      }
      if (generation !== this.generation) return tasks
      if (changed) await this.store.save(scope, Array.from(next.values()))
      if (generation === this.generation) await this.acknowledgeNativePublications(scope, settled)
      return next
    } catch {
      // Do not print malformed JSON or paths, and do not discard the pending index.
      log.warn('native publication recovery unavailable')
      return tasks
    }
  }

  private async acknowledgeNativePublications(scope: TaskOwnerScope, receipts: readonly NativePublicationReceipt[]): Promise<void> {
    try { await this.nativePublications.acknowledge(scope, receipts) }
    catch { log.warn('failed to acknowledge native publication receipts') }
  }

  async addTaskFile(taskId: string, filePath: string, beforeSave?: (task: Readonly<Task>, path: string, index: number) => Promise<import('../../src/shared/result-files').ResultSaveIntent | undefined>,
    managed?: { runId: string; signal: AbortSignal; callId?: string; external?: import('../../src/shared/result-files').ExternalResultReceipt;
      followupHash?: string
      localMedia?: import('../../src/shared/result-files').LocalMediaReceipt
      scriptJob?: { assertCurrent: () => void; workDir: string | null; subscriptionId?: string | null } }): Promise<void> {
    let changed = false
    const generation = managed ? this.generation : undefined
    await this.commit(async nextTasks => {
      const nextTask = nextTasks.get(taskId)
      if (managed?.scriptJob) {
        managed.scriptJob.assertCurrent()
        if (!nextTask || nextTask.scheduledOrigin || nextTask.wechatOrigin || nextTask.workDir !== managed.scriptJob.workDir ||
          nextTask.subscriptionId !== managed.scriptJob.subscriptionId ||
          managed.callId !== undefined || managed.external) throw new Error('The script publication owner or destination changed.')
      }
      // C9：去重判断必须与写入同处一个闭包，否则并发两次同名文件都会被追加。
      if (!nextTask) return
      if (managed && !managed.scriptJob && nextTask.activeRunId !== managed.runId) {
        if (managed.callId) throw new Error('Inactive native delivery.')
        return
      }
      const index = await findTaskFileIndex(nextTask.workDir, nextTask.files, filePath)
      const path = index < 0 ? filePath : nextTask.files[index]!
      managed?.signal.throwIfAborted()
      managed?.scriptJob?.assertCurrent()
      if (managed && !nextTask.scheduledOrigin && !nextTask.wechatOrigin) {
        const rows = nextTask.conversationFileDeliveries ??= []
        let row = rows.find(item => item.runId === managed.runId && item.callId === managed.callId)
        if (row?.publication) throw new Error('Bound native publication requires a final receipt.')
        if (!row) {
          if (managed.callId !== undefined) throw new Error('Native call was not started.')
          rows.push(row = { runId: managed.runId, fileIndexes: [] })
        }
        const position = index < 0 ? nextTask.files.length : index
        if (!row.fileIndexes.includes(position)) { row.fileIndexes.push(position); changed = true }
      }
      if (managed?.localMedia) {
        nextTask.localMediaReceipts = { ...nextTask.localMediaReceipts, [path]: managed.localMedia }
        changed = true
      }
      if (managed?.followupHash && nextTask.scheduledFollowup) {
        nextTask.scheduledFollowupHashes = { ...nextTask.scheduledFollowupHashes, [path]: managed.followupHash }
        changed = true
      }
      if (managed?.external) {
        nextTask.externalFileReceipts = { ...nextTask.externalFileReceipts, [path]: managed.external }
        changed = true
      }
      const intent = await beforeSave?.(nextTask, path, index < 0 ? nextTask.files.length : index)
      if (intent) nextTask.fileSaveIntents = { ...nextTask.fileSaveIntents, [path]: intent }
      if (managed) {
        const fileIndex = index < 0 ? nextTask.files.length : index
        const deliveries = nextTask.conversationFileDeliveries ??= []
        let row = deliveries.find(item => item.runId === managed.runId && item.callId === undefined)
        if (!row) {
          row = { runId: managed.runId, fileIndexes: [] }
          deliveries.push(row)
        }
        if (!row.fileIndexes.includes(fileIndex)) {
          row.fileIndexes.push(fileIndex)
          changed = true
        }
      }
      if (index >= 0) return
      nextTask.files.push(filePath)
      nextTask.logs.push({ timestamp: Date.now(), message: `生成文件: ${filePath}`, level: 'info' })
      changed = true
    }, generation)
    if (changed) this.notifyTaskUpdate(taskId)
  }

  async addCloudDocument(taskId: string, document: import('../../src/shared/cloud-document-result').CloudDocumentResult,
    runId: string, signal: AbortSignal): Promise<void> {
    let changed = false
    await this.commit(nextTasks => {
      signal.throwIfAborted()
      const task = nextTasks.get(taskId)
      if (task?.activeRunId !== runId) return
      const previous = task.cloudDocuments ?? []
      const index = previous.findIndex(item => item.provider === document.provider && item.fileId === document.fileId)
      if (index >= 0 && previous[index].name === document.name && previous[index].url === document.url) return
      task.cloudDocuments = index < 0 ? [...previous, { ...document }] : previous.map((item, i) => i === index ? { ...document } : item)
      changed = true
    }, this.generation)
    if (changed) this.notifyTaskUpdate(taskId)
  }

  async updateTaskProgress(taskId: string, progress: number): Promise<void> {
    await this.requireTask(taskId)
    await this.commit(nextTasks => {
      const nextTask = nextTasks.get(taskId)
      if (nextTask) nextTask.progress = Math.max(0, Math.min(100, progress))
    })
    this.notifyTaskUpdate(taskId)
  }

  async pauseTask(taskId: string): Promise<void> {
    let changed = false
    await this.commit(nextTasks => {
      const nextTask = nextTasks.get(taskId)
      if (!nextTask) return
      // C9：原来这里有两处判断——闭包外一个"不可暂停就静默返回"，闭包内一个
      // assertTaskTransition 会抛。两者之间状态一变，用户看到的就是 INTERNAL_ERROR
      // 而不是 INVALID_STATE。现在只有这一个检查点，语义取原来对外的那个：静默忽略。
      const pausable = nextTask.status === TaskStatus.RUNNING ||
        nextTask.status === TaskStatus.WAITING_APPROVAL ||
        (nextTask.status === TaskStatus.PENDING && nextTask.activeRunId !== null)
      if (!pausable || !canTransitionTask(nextTask.status, TaskStatus.PAUSED)) return
      nextTask.status = TaskStatus.PAUSED
      nextTask.logs.push({ timestamp: Date.now(), message: 'Task paused.', level: 'warning' })
      changed = true
    })
    if (changed) this.notifyTaskUpdate(taskId)
  }

  async deleteTask(taskId: string): Promise<boolean> {
    let deleted = false
    await this.commit(nextTasks => {
      const nextTask = nextTasks.get(taskId)
      // C9：准入可能在检查与删除之间发生，闭包外判断会删掉正在跑的任务。
      if (!nextTask || nextTask.activeRunId) return
      const deletable = isTaskTerminal(nextTask.status)
        || nextTask.status === TaskStatus.PAUSED || nextTask.status === TaskStatus.INTERRUPTED
        || nextTask.status === TaskStatus.PENDING
        // A running status without a run id is a stale persisted record. The
        // current runtime owns live execution through activeRunId; once that
        // ownership is gone, the record can be removed like an interrupted run.
        || isTaskExecutionStatus(nextTask.status)
      if (!deletable) return
      nextTasks.delete(taskId)
      deleted = true
    })
    if (deleted) this.notifyTaskListUpdate()
    return deleted
  }

  async updateTaskDetails(taskId: string, input: { title?: string; pinned?: boolean }): Promise<Task> {
    const generation = this.generation
    const scope = await this.requireCurrentUser()
    this.assertCurrentScope(scope, generation)
    await this.requireTask(taskId)
    await this.commit(nextTasks => {
      const task = nextTasks.get(taskId)
      if (!task || this.hiddenTaskIds.has(taskId)) throw new TaskScopeError('Task not found.')
      if (input.title !== undefined) task.title = input.title
      if (input.pinned !== undefined) {
        if (input.pinned) task.pinnedAt ??= Date.now()
        else task.pinnedAt = null
      }
    }, generation)
    this.assertCurrentScope(scope, generation)
    const updated = this.tasks.get(taskId)
    if (!updated || this.hiddenTaskIds.has(taskId)) throw new TaskScopeError('Task not found.')
    this.notifyTaskUpdate(taskId)
    return cloneTask(updated)
  }

  async recordArrangementDiscussionActivity(taskId: string, at: number, assertCurrent: () => void): Promise<void> {
    const generation = this.generation
    let changed = false
    await this.commit(nextTasks => {
      assertCurrent()
      const task = nextTasks.get(taskId)
      if (!task || this.hiddenTaskIds.has(taskId) || (task.lastArrangementDiscussionAt ?? 0) >= at) return false
      task.lastArrangementDiscussionAt = at
      changed = true
    }, generation)
    assertCurrent()
    if (changed && this.generation === generation) this.notifyTaskUpdate(taskId)
  }

  /** Delete a topic atomically so a newly admitted member cannot cause partial deletion. */
  async deleteTaskRecords(taskIds: readonly string[], archivedIds: readonly string[], scope: TaskOwnerScope): Promise<boolean> {
    const generation = this.generation
    const currentScope = await this.requireCurrentUser()
    this.assertCurrentScope(currentScope, generation)
    if (currentScope.memberId !== scope.memberId || currentScope.enterpriseId !== scope.enterpriseId) throw new TaskScopeError()
    const archived = new Set(archivedIds)
    let deleted = false
    await this.commit(nextTasks => {
      if (taskIds.some(id => {
        const task = nextTasks.get(id)
        return !task || task.activeRunId || isTaskExecutionStatus(task.status)
      })) return
      for (const id of taskIds) if (!archived.has(id)) nextTasks.delete(id)
      deleted = true
    }, generation)
    this.assertCurrentScope(currentScope, generation)
    if (deleted) {
      // Media history remains available internally, as with single-record archival.
      for (const id of archived) this.hiddenTaskIds.add(id)
      this.notifyTaskListUpdate()
    }
    return deleted
  }

  /** Called only after the service has durably archived the record. History stays readable internally. */
  hideTaskRecord(taskId: string, scope: TaskOwnerScope): void {
    if (!this.currentUser || this.currentUser.memberId !== scope.memberId || this.currentUser.enterpriseId !== scope.enterpriseId) {
      throw new TaskScopeError()
    }
    if (!this.tasks.has(taskId)) throw new TaskScopeError('Task not found.')
    this.hiddenTaskIds.add(taskId)
    this.notifyTaskListUpdate()
  }

  async clearCompletedTasks(): Promise<number> {
    let removed = 0
    await this.commit(nextTasks => {
      for (const [id, task] of nextTasks) {
        if (task.status !== TaskStatus.COMPLETED || task.activeRunId) continue
        nextTasks.delete(id)
        removed += 1
      }
    })
    if (removed > 0) this.notifyTaskListUpdate()
    return removed
  }

  private async reconcileTaskLifecycle(input: {
    scope: TaskOwnerScope
    generation: number
    taskId: string
    expectedRunId: string | null
    expectedRevision: number
    expectedStatus: ClientTaskStatus
    targetStatus: ClientTaskStatus
    endedAt: number
    startedAt: number
    error?: string
    runtime: (taskId: string) => TaskLifecycleRuntimeEvidence | null
  }): Promise<boolean> {
    let changed = false
    await this.serialize(async () => {
      const matches = (): boolean => {
        const task = this.tasks.get(input.taskId)
        return this.currentUser === input.scope && this.generation === input.generation &&
          !this.hiddenTaskIds.has(input.taskId) && !!task && task.activeRunId === input.expectedRunId &&
          task.status === input.expectedStatus && (task.stateRevision ?? 0) === input.expectedRevision &&
          input.runtime(input.taskId) === null
      }
      if (!matches() || !input.expectedRunId) return
      if (this.persistenceDegraded) throw new TaskPersistenceError('Task history needs recovery before it can be changed.')
      const [run, checkpoint] = await Promise.all([
        this.runStore.get(input.scope, input.taskId, input.expectedRunId),
        this.checkpoints.get(input.scope, input.taskId, { readOnly: true }),
      ])
      if (!matches()) return
      const current = this.tasks.get(input.taskId)!
      const evidence = classifyTaskLifecycle({ task: current, run, runtime: null,
        checkpoint: checkpoint ? { activeRunId: checkpoint.activeRunId, lastRunId: checkpoint.lastRunId ?? null,
          status: checkpoint.state.status, updatedAt: checkpoint.updatedAt } : null,
        missingForMs: null, missingGraceMs: 60_000 })
      if (evidence.kind !== 'terminal-evidence' || evidence.targetStatus !== input.targetStatus ||
          evidence.endedAt !== input.endedAt || evidence.startedAt !== input.startedAt) return
      const nextTasks = cloneTasks(this.tasks)
      const task = nextTasks.get(input.taskId)!
      if (task.activeRunId !== input.expectedRunId || task.status !== input.expectedStatus ||
          (task.stateRevision ?? 0) !== input.expectedRevision ||
          task.status === TaskStatus.PAUSED || task.status === TaskStatus.INTERRUPTED ||
          isTaskTerminal(task.status)) return
      // Durable terminal evidence can repair a snapshot that missed intermediate transitions.
      task.status = input.targetStatus
      task.activeRunId = null
      task.error = input.error ?? null
      task.lastRunId = input.expectedRunId
      task.lastRunStartedAt = input.startedAt
      task.lastRunEndedAt = input.endedAt
      task.currentRunStartedAt = null
      task.queuedAt = null
      task.completedAt = input.targetStatus === TaskStatus.COMPLETED || input.targetStatus === TaskStatus.FAILED
        ? input.endedAt : null
      task.logs.push({ timestamp: Date.now(), message: `Task lifecycle reconciled as ${input.targetStatus}.`, level: 'warning' })
      task.stateRevision = (task.stateRevision ?? 0) + 1
      await this.store.save(input.scope, Array.from(nextTasks.values()))
      if (this.currentUser !== input.scope || this.generation !== input.generation) return
      this.tasks = nextTasks
      this.lifecycleMissingSince.delete(input.taskId)
      changed = true
    })
    if (changed) this.notifyTaskUpdate(input.taskId)
    return changed
  }

  async getTasksByStatus(status: ClientTaskStatus): Promise<Task[]> {
    return (await this.getAllTasks()).filter(task => task.status === status)
  }

  async getTaskStats(): Promise<ClientTaskStats> {
    const tasks = await this.getAllTasks()
    return {
      total: tasks.length,
      pending: tasks.filter(t => t.status === TaskStatus.PENDING).length,
      running: tasks.filter(t => t.status === TaskStatus.RUNNING).length,
      waitingApproval: tasks.filter(t => t.status === TaskStatus.WAITING_APPROVAL).length,
      paused: tasks.filter(t => t.status === TaskStatus.PAUSED).length,
      interrupted: tasks.filter(t => t.status === TaskStatus.INTERRUPTED).length,
      completed: tasks.filter(t => t.status === TaskStatus.COMPLETED).length,
      failed: tasks.filter(t => t.status === TaskStatus.FAILED).length,
    }
  }

  private async commit(mutate: (nextTasks: Map<string, Task>) => void | false | Promise<void | false>, expectedGeneration?: number): Promise<void> {
    const scope = await this.requireCurrentUser()
    const generation = this.generation
    if (expectedGeneration !== undefined) this.assertCurrentScope(scope, expectedGeneration)
    await this.serialize(async () => {
      if (expectedGeneration !== undefined) this.assertCurrentScope(scope, expectedGeneration)
      // C8：排队期间 scope 可能已经切走。世代号变了就放弃这次写入——否则会把新 scope
      // 的内存快照写进旧 scope 的文件，并把新 scope 的内存状态覆盖回去。
      if (this.generation !== generation) {
        log.warn('discarded an in-flight commit from a previous scope', {
          committedGeneration: generation,
          currentGeneration: this.generation,
        })
        return
      }
      if (this.persistenceDegraded) throw new TaskPersistenceError('Task history needs recovery before it can be changed.')
      const nextTasks = cloneTasks(this.tasks)
      if (await mutate(nextTasks) === false) return
      if (this.generation !== generation) return
      for (const [id, task] of nextTasks) {
        const previous = this.tasks.get(id)
        if (!previous) {
          task.stateRevision = Math.max(0, task.stateRevision ?? 0)
          continue
        }
        const lifecycleChanged = previous.status !== task.status || previous.activeRunId !== task.activeRunId ||
          previous.queuedAt !== task.queuedAt || previous.currentRunStartedAt !== task.currentRunStartedAt ||
          previous.completedAt !== task.completedAt || previous.executionHealth !== task.executionHealth
        task.stateRevision = lifecycleChanged ? (previous.stateRevision ?? 0) + 1 : previous.stateRevision ?? 0
      }
      await this.store.save(scope, Array.from(nextTasks.values()))
      this.tasks = nextTasks
    })
  }

  /** commit 与 scope 切换共用的串行链。前一个失败不影响后一个排队（C8）。 */
  private async serialize(operation: () => Promise<void>): Promise<void> {
    const next = this.mutationChain.catch(() => undefined).then(operation)
    this.mutationChain = next.then(() => undefined, () => undefined)
    await next
  }

  private async requireTask(taskId: string): Promise<Task> {
    const task = await this.getTask(taskId)
    if (!task) throw new TaskScopeError('Task not found.')
    return task
  }

  private async requireCurrentUser(): Promise<TaskOwnerScope> {
    await this.ensureInitialized()
    if (!this.currentUser) throw new TaskScopeError()
    return this.currentUser
  }

  private assertCurrentScope(scope: TaskOwnerScope, generation: number): void {
    if (this.currentUser !== scope || this.generation !== generation) {
      throw new TaskScopeError('Task scope changed during directory preparation.')
    }
  }

  private validateScope(scope: TaskOwnerScope): void {
    if (!scope.memberId || !scope.enterpriseId) throw new TaskScopeError()
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) await this.initialize()
    if (!this.initialized) throw new TaskPersistenceError('Task manager is not initialized.')
  }

  private notifyTaskUpdate(taskId: string): void {
    const task = this.tasks.get(taskId)
    if (task && !this.hiddenTaskIds.has(taskId)) this.notifier.taskUpdated(cloneTask(task))
  }

  private notifyTaskListUpdate(): void {
    const tasks = this.currentUser
      ? Array.from(this.tasks.values()).filter(task => !this.hiddenTaskIds.has(task.id))
        .sort((a, b) => b.createdAt - a.createdAt).map(cloneTask)
      : []
    this.notifier.taskListUpdated(tasks)
  }
}


