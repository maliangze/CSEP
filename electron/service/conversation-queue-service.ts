import { createHash, randomUUID } from 'node:crypto'
import type { ClientTask } from '../../src/shared/types'
import { CONVERSATION_QUEUE_LIMIT, type ConversationQueueView, type ConversationStopConfirmation } from '../../src/shared/conversation-queue'
import type { ConversationQueueEntry, ConversationQueueRecord, ConversationQueueStorePort } from '../data/conversation-queue-store'
import { WriteChain } from '../data/write-chain'
import type { TaskOwnerScope } from '../data/scope-path'
import { AppError } from '../errors/app-error'
import { logger } from '../common/logger'
import { requireScope, type ScopeSource } from './scope-guard'
import { ConversationRecoveryError } from '../runtime/conversation-recovery-error'

interface Options {
  scope: ScopeSource
  /** Set only on the queue instance owned by the current WeChat binding. */
  wechatBindingId?: string
  store: ConversationQueueStorePort
  getTask(taskId: string): Promise<ClientTask | null>
  hasInitialAttachments?(scope: TaskOwnerScope, taskId: string): Promise<boolean>
  isBusy?(taskId: string): boolean
  start(taskId: string, entry: ConversationQueueEntry, signal: AbortSignal): Promise<void>
  retry(taskId: string, signal: AbortSignal): Promise<void>
  assertReplayAllowed?(owner: TaskOwnerScope, task: ClientTask, runId?: string | null): Promise<void>
  interruptCurrent?(taskId: string, runId: string, mode?: 'steer' | 'discard'): Promise<void>
  startInitial?(taskId: string, signal: AbortSignal, fullFileAccess?: boolean): Promise<void>
  onInitialFailure?(taskId: string, error: unknown, scope: TaskOwnerScope, signal: AbortSignal): Promise<void>
  onFailure?(taskId: string, entry: ConversationQueueEntry, error: unknown, scope: TaskOwnerScope, subscriptionId: string): void
}
type Prepared = Pick<ConversationQueueEntry, 'attachmentRefs' | 'attachmentNames' | 'knowledge' | 'mode' | 'confirmed' | 'scheduleDraftAction'>
const log = logger.child('conversation-queue')

/** Serializes only queue transitions; model execution continues outside this write chain. */
export class ConversationQueueService {
  private readonly writes = new WriteChain()
  private readonly loaded = new Set<string>()
  private controller = new AbortController()
  private readonly initialStarts = new Map<string, AbortController>()
  private readonly startingEntryControllers = new Map<string, AbortController>()
  private readonly priorityHandoffs = new Set<string>()
  constructor(private readonly options: Options) {}

  stop(): void {
    this.controller.abort()
    for (const controller of this.initialStarts.values()) controller.abort()
    this.initialStarts.clear()
    for (const controller of this.startingEntryControllers.values()) controller.abort()
    this.startingEntryControllers.clear()
    this.priorityHandoffs.clear()
    this.loaded.clear()
  }

  waitForWrites(owner: TaskOwnerScope, taskId: string): Promise<void> {
    return this.writes.run(JSON.stringify([owner.enterpriseId, owner.memberId, taskId]), async () => {})
  }

  start(): void {
    if (this.controller.signal.aborted) this.controller = new AbortController()
  }

  /** Own startup outside the page, while reserving the first position ahead of follow-ups. */
  scheduleInitial(taskId: string, fullFileAccess?: boolean): void {
    if (this.initialStarts.has(taskId)) return
    const scope = requireScope(this.options.scope)
    const start = this.options.startInitial
    if (!start) throw new AppError('INVALID_STATE')
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, this.controller.signal])
    signal.throwIfAborted()
    this.initialStarts.set(taskId, controller)
    const current = () => {
      const owner = this.options.scope.currentScope()
      return !signal.aborted && owner?.memberId === scope.memberId && owner.enterpriseId === scope.enterpriseId
    }
    void (async () => {
      try {
        const task = await this.options.getTask(taskId)
        if (!current() || !task || task.wechatOrigin || task.ownerId !== scope.memberId || task.ownerEnterpriseId !== scope.enterpriseId
          || task.status !== 'pending' || task.activeRunId || task.executionHealth === 'start-failed') return
        if (!await this.hasInitialInput(scope, task) || !current()) return
        await start(taskId, signal, fullFileAccess)
      } catch (error) {
        if (!current()) return
        await this.options.onInitialFailure?.(taskId, error, scope, signal)
        if (!current()) return
        await this.access(taskId, async (record, _task, assert) => {
          if (!current()) return
          record.paused = true
          await this.options.store.save(scope, record)
          assert()
        })
      }
    })().catch(error => {
      if (current()) log.error('initial conversation preparation failed', { taskId, error })
    }).finally(() => {
      if (this.initialStarts.get(taskId) === controller) this.initialStarts.delete(taskId)
      if (current()) void this.drain(taskId).catch(error => {
        if (current()) log.warn('queue scheduling after initial preparation failed', { taskId, error })
      })
    })
  }

  private async access<T>(taskId: string, operation: (record: ConversationQueueRecord, task: ClientTask, assert: () => void, signal: AbortSignal) => Promise<T>): Promise<T> {
    const scope = requireScope(this.options.scope), signal = this.controller.signal
    const key = JSON.stringify([scope.enterpriseId, scope.memberId, taskId])
    const assert = () => {
      const current = requireScope(this.options.scope)
      if (signal.aborted || current.memberId !== scope.memberId || current.enterpriseId !== scope.enterpriseId) throw new AppError('AUTH_REQUIRED')
    }
    return this.writes.run(key, async () => {
      assert()
      const task = await this.options.getTask(taskId)
      assert()
      if (!task || task.ownerId !== scope.memberId || task.ownerEnterpriseId !== scope.enterpriseId) throw new AppError('NOT_FOUND')
      if (task.wechatOrigin?.bindingId !== this.options.wechatBindingId) throw new AppError('INVALID_STATE')
      const saved = await this.options.store.get(scope, taskId)
      assert()
      const record: ConversationQueueRecord = saved ?? { version: 1, taskId, owner: { ...scope }, paused: ['failed', 'interrupted', 'paused'].includes(task.status) || task.executionHealth === 'start-failed', entries: [] }
      if (!this.loaded.has(key)) {
        // A new process/login must never replay a previously active message automatically.
        if (saved && record.entries.some(entry => ['waiting', 'active', 'failed'].includes(entry.status))) {
          record.paused = !this.options.wechatBindingId
          for (const entry of record.entries) if (entry.status === 'active') entry.status = task.lastRunId === entry.runId && task.status === 'completed' ? 'completed' : 'failed'
          await this.options.store.save(scope, record)
          assert()
        }
        if (record.priorityInterruptRunId) {
          delete record.priorityInterruptRunId
          record.paused = true
          await this.options.store.save(scope, record)
          assert()
        }
        this.loaded.add(key)
      }
      return operation(record, task, assert, signal)
    })
  }

  private skippedRun(record: ConversationQueueRecord, task: ClientTask): boolean {
    return !!task.lastRunId && task.lastRunId === record.skippedRunId
  }

  private skipToken(record: ConversationQueueRecord, task: ClientTask): string | undefined {
    if (!record.paused || !task.lastRunId || task.activeRunId || this.initialStarts.has(task.id)
      || this.priorityHandoffs.has(task.id)
      || this.options.isBusy?.(task.id) || task.executionHealth === 'start-failed'
      || record.entries.some(entry => entry.status === 'active')) return undefined
    const pending = record.entries.filter(entry => entry.status === 'failed' || entry.status === 'waiting')
    if (!pending.some(entry => entry.status === 'failed') && (this.skippedRun(record, task)
      || !['failed', 'interrupted', 'paused'].includes(task.status))) return undefined
    return createHash('sha256').update(JSON.stringify([record.owner, task.id, task.lastRunId, pending.map(entry => [entry.id, entry.runId, entry.status])])).digest('hex')
  }

  private viewOf(record: ConversationQueueRecord, task: ClientTask): ConversationQueueView {
    const visible = (entry: ConversationQueueEntry) => ({ id: entry.id, prompt: entry.prompt, createdAt: entry.createdAt, attachmentNames: entry.attachmentNames,
      ...(entry.recoveryConfirmationRequired ? { recoveryConfirmationRequired: true } : {}),
      ...(entry.scheduleDraftAction ? { editable: false } : {}) })
    const failed = record.entries.find(entry => entry.status === 'failed')
    const skipToken = this.skipToken(record, task)
    return { preparing: this.initialStarts.has(record.taskId), paused: record.paused, items: record.entries.filter(entry => entry.status === 'waiting').map(visible), failed: failed ? visible(failed) : null,
      ...(this.priorityHandoffs.has(record.taskId) ? { switching: true } : {}),
      ...(skipToken ? { skipToken } : {}),
      ...(!failed && !task.activeRunId && this.skippedRun(record, task) ? { skipped: true } : {}) }
  }

  view(taskId: string): Promise<ConversationQueueView> {
    return this.access(taskId, async (record, task) => this.viewOf(record, task))
  }

  private async hasBlockedMediaReplay(record: ConversationQueueRecord, task: ClientTask, failedRunId?: string | null): Promise<boolean> {
    if (!this.options.assertReplayAllowed) return false
    try {
      await this.options.assertReplayAllowed(record.owner, task, failedRunId ?? task.lastRunId)
      return false
    } catch {
      return true
    }
  }

  async enqueue(taskId: string, input: Pick<ConversationQueueEntry, 'id' | 'prompt' | 'requestKey' | 'wechat' | 'wecom'>, prepare: () => Promise<Partial<Prepared>>): Promise<ConversationQueueView & { queued: boolean }> {
    const lifecycle = this.controller.signal
    const view = await this.access(taskId, async (record, task, assert) => {
      const duplicate = record.entries.find(entry => entry.id === input.id)
      if (duplicate) {
        if (duplicate.prompt !== input.prompt || duplicate.requestKey !== input.requestKey || duplicate.wechat?.bindingId !== input.wechat?.bindingId ||
            duplicate.wechat?.revision !== input.wechat?.revision || duplicate.wechat?.image !== input.wechat?.image ||
            duplicate.wecom?.revision !== input.wecom?.revision || duplicate.wecom?.group !== input.wecom?.group) throw new AppError('INVALID_ARGUMENT')
        return { ...this.viewOf(record, task), queued: duplicate.status === 'waiting' }
      }
      if (record.entries.filter(entry => entry.status === 'waiting').length >= CONVERSATION_QUEUE_LIMIT) throw new AppError('CONVERSATION_QUEUE_FULL')
      const awaitingInitial = await this.awaitingInitialInput(record.owner, task)
      assert()
      const prepared = await prepare()
      assert()
      const idleWithNoPending = !this.options.wechatBindingId
        && !task.activeRunId && !this.initialStarts.has(taskId) && !this.options.isBusy?.(taskId)
        && !awaitingInitial
        && !record.entries.some(entry => entry.status === 'waiting' || entry.status === 'active')
      const failedEntry = record.entries.find(entry => entry.status === 'failed')
      if (idleWithNoPending && !failedEntry?.recoveryConfirmationRequired) {
        const needsMediaCheck = !!failedEntry || ['failed', 'interrupted'].includes(task.status)
        const blockedMedia = needsMediaCheck ? await this.hasBlockedMediaReplay(record, task, failedEntry?.runId) : false
        assert()
        if (!blockedMedia) {
          for (const entry of record.entries) if (entry.status === 'failed') entry.status = 'cancelled'
          if (task.lastRunId && ['failed', 'interrupted', 'paused'].includes(task.status)) {
            record.skippedRunId = task.lastRunId
          }
          record.paused = false
        }
      } else if (!task.activeRunId && !record.entries.some(entry => ['waiting', 'active', 'failed'].includes(entry.status)) && !['failed', 'interrupted'].includes(task.status) && task.executionHealth !== 'start-failed') {
        record.paused = false
      }
      const queued = !!task.activeRunId || this.initialStarts.has(taskId) || !!this.options.isBusy?.(taskId)
        || record.paused || awaitingInitial
        || record.entries.some(entry => ['waiting', 'active', 'failed'].includes(entry.status))
      record.entries.push({ ...prepared, ...input, runId: input.id, createdAt: Date.now(), status: 'waiting', attachmentNames: prepared.attachmentNames ?? [] })
      await this.options.store.save(record.owner, record)
      assert()
      return { ...this.viewOf(record, task), queued }
    })
    if (!lifecycle.aborted) void this.drain(taskId).catch(error => {
      if (!lifecycle.aborted) log.warn('queue scheduling failed', { taskId, error })
    })
    return view
  }

  private async advance(record: ConversationQueueRecord, task: ClientTask, assert: () => void, signal: AbortSignal, retryFailed = false): Promise<void> {
    if (record.paused || task.activeRunId || this.initialStarts.has(task.id) || this.options.isBusy?.(task.id)
      || record.entries.some(entry => entry.status === 'active')) return
    const entry = (retryFailed ? record.entries.find(item => item.status === 'failed') : undefined) ?? record.entries.find(item => item.status === 'waiting')
    if (!entry) return
    if (await this.awaitingInitialInput(record.owner, task)) return
    assert()
    entry.status = 'active'
    await this.options.store.save(record.owner, record)
    assert()
    const runController = new AbortController()
    const runSignal = AbortSignal.any([signal, runController.signal])
    this.startingEntryControllers.set(entry.id, runController)
    try {
      await this.options.start(task.id, entry, runSignal)
      assert()
    } catch (error) {
      assert()
      if (runController.signal.aborted && !signal.aborted) {
        entry.status = 'cancelled'
        await this.options.store.save(record.owner, record)
        return
      }
      entry.status = 'failed'; record.paused = !this.options.wechatBindingId
      entry.recoveryConfirmationRequired = error instanceof ConversationRecoveryError && error.code === 'RECOVERY_CONFIRMATION_REQUIRED'
      await this.options.store.save(record.owner, record)
      if (!entry.recoveryConfirmationRequired) this.options.onFailure?.(task.id, entry, error, record.owner, task.subscriptionId ?? task.id)
    } finally {
      if (this.startingEntryControllers.get(entry.id) === runController) {
        this.startingEntryControllers.delete(entry.id)
      }
    }
  }

  private async hasInitialInput(scope: TaskOwnerScope, task: ClientTask): Promise<boolean> {
    return !!task.prompt.trim() || await this.options.hasInitialAttachments?.(scope, task.id) === true
  }

  private async awaitingInitialInput(scope: TaskOwnerScope, task: ClientTask): Promise<boolean> {
    return !this.options.wechatBindingId && task.status === 'pending' && !task.lastRunId && task.executionHealth !== 'start-failed' && this.hasInitialInput(scope, task)
  }

  /** The binding owner calls this to drain waiting entries after reconnect; active entries are never replayed. */
  drain(taskId: string): Promise<void> {
    return this.access(taskId, (record, task, assert, signal) => this.advance(record, task, assert, signal))
  }

  admitScriptSummary(taskId: string, start: () => Promise<void>): Promise<'busy' | 'blocked' | 'started'> {
    return this.access(taskId, async (record, task, assert) => {
      if (record.paused || task.scheduledOrigin || this.options.wechatBindingId) return 'blocked'
      if (task.activeRunId || this.initialStarts.has(taskId) || this.options.isBusy?.(taskId) ||
          record.entries.some(entry => entry.status === 'waiting' || entry.status === 'active')) return 'busy'
      assert()
      await start()
      return 'started'
    })
  }

  settled(taskId: string, runId: string, owner?: TaskOwnerScope): Promise<void> {
    const current = this.options.scope.currentScope()
    if (this.controller.signal.aborted || !current || owner && (owner.memberId !== current.memberId || owner.enterpriseId !== current.enterpriseId)) return Promise.resolve()
    return this.access(taskId, async (record, task, assert, signal) => {
      if (task.activeRunId || task.lastRunId !== runId) {
        if (record.priorityInterruptRunId === runId && task.activeRunId !== runId) {
          delete record.priorityInterruptRunId
          await this.options.store.save(record.owner, record)
          assert()
        }
        return
      }
      const priorityInterrupt = record.priorityInterruptRunId === runId && task.status === 'interrupted'
      const entry = record.entries.find(item => item.runId === runId && ['active', 'failed'].includes(item.status))
      if (entry) entry.status = task.status === 'completed' ? 'completed' : priorityInterrupt ? 'cancelled' : 'failed'
      if (record.priorityInterruptRunId === runId) delete record.priorityInterruptRunId
      if (priorityInterrupt) record.paused = false
      else if (!this.options.wechatBindingId && !this.skippedRun(record, task) && ['failed', 'interrupted', 'paused'].includes(task.status)) record.paused = true
      await this.options.store.save(record.owner, record)
      assert()
      await this.advance(record, task, assert, signal)
    })
  }

  resume(taskId: string, options: { retryOriginal?: boolean; messageId?: string; confirmed?: true } = {}): Promise<void> {
    return this.access(taskId, async (record, task, assert, signal) => {
      if (task.activeRunId || this.initialStarts.has(task.id) || this.options.isBusy?.(task.id)) return
      const failed = record.entries.find(item => item.status === 'failed')
      const recovery = options.messageId !== undefined || options.confirmed !== undefined
      if (recovery && (!failed?.recoveryConfirmationRequired || failed.id !== options.messageId || options.confirmed !== true)) throw new AppError('INVALID_STATE')
      if (failed?.recoveryConfirmationRequired && !recovery) throw new AppError('RECOVERY_CONFIRMATION_REQUIRED')
      const skipped = !failed && this.skippedRun(record, task)
      if (skipped && options.retryOriginal) throw new AppError('INVALID_STATE', { message: '这轮已跳过，请发送新消息继续对话。' })
      const unstarted = task.executionHealth !== 'start-failed' && await this.awaitingInitialInput(record.owner, task)
      const retryOriginal = !skipped && !unstarted && !failed && (['failed', 'interrupted'].includes(task.status) || task.executionHealth === 'start-failed'
        || options.retryOriginal && !record.entries.some(item => item.status === 'waiting') && await this.hasInitialInput(record.owner, task))
      assert()
      if (failed || retryOriginal) {
        await this.options.assertReplayAllowed?.(record.owner, task, failed?.runId ?? task.lastRunId)
        assert()
      }
      if (failed?.recoveryConfirmationRequired) {
        failed.mode = 'confirm_rebuild'
        failed.confirmed = true
        delete failed.recoveryConfirmationRequired
      }
      if (failed) failed.runId = randomUUID()
      record.paused = false
      await this.options.store.save(record.owner, record)
      assert()
      if (unstarted) {
        this.scheduleInitial(taskId)
        return
      }
      if (retryOriginal) {
        try { await this.options.retry(taskId, signal); assert() }
        catch (error) { assert(); record.paused = true; await this.options.store.save(record.owner, record); throw error }
        return
      }
      await this.advance(record, task, assert, signal, !!failed)
    })
  }

  skip(taskId: string, expectedToken: string): Promise<ConversationQueueView> {
    return this.access(taskId, async (record, task, assert) => {
      if (this.skipToken(record, task) !== expectedToken || !task.lastRunId) {
        throw new AppError('INVALID_STATE', { message: '当前对话状态已变化，请查看队列后重新操作。' })
      }
      for (const entry of record.entries) if (entry.status === 'waiting' || entry.status === 'failed') entry.status = 'cancelled'
      record.skippedRunId = task.lastRunId
      record.paused = false
      delete record.priorityInterruptRunId
      await this.options.store.save(record.owner, record)
      assert()
      return this.viewOf(record, task)
    })
  }

  async prioritize(taskId: string, entryId: string): Promise<void> {
    const plan = await this.access(taskId, async (record, task, assert) => {
      const existing = record.entries.find(entry => entry.id === entryId)
      if (existing && (existing.status === 'active' || existing.status === 'completed')) {
        return { mode: 'already-started' as const }
      }
      if (record.priorityInterruptRunId) {
        const previousRunSettled = task.lastRunId === record.priorityInterruptRunId
          && ['completed', 'failed', 'interrupted', 'paused'].includes(task.status)
        const previousRunReplaced = !!task.activeRunId && task.activeRunId !== record.priorityInterruptRunId
        if (!previousRunSettled && !previousRunReplaced) throw new AppError('INVALID_STATE')
        delete record.priorityInterruptRunId
      }
      const index = record.entries.findIndex(entry => entry.id === entryId && entry.status === 'waiting')
      if (index < 0) throw new AppError('CONFLICT', { feedback: { reason: 'queue-entry-unavailable' } })
      const activeRunId = task.activeRunId
      if (!activeRunId) {
        const failed = record.entries.find(entry => entry.status === 'failed')
        if (failed?.recoveryConfirmationRequired) throw new AppError('RECOVERY_CONFIRMATION_REQUIRED')
        if (failed || ['failed', 'interrupted'].includes(task.status)) {
          await this.options.assertReplayAllowed?.(record.owner, task, failed?.runId ?? task.lastRunId)
          assert()
        }
        for (const item of record.entries) if (item.status === 'failed') item.status = 'cancelled'
        if (task.lastRunId && ['failed', 'interrupted', 'paused'].includes(task.status)) {
          record.skippedRunId = task.lastRunId
        }
        record.paused = false
      }
      const [entry] = record.entries.splice(index, 1)
      record.entries.unshift(entry!)
      if (activeRunId) {
        record.priorityInterruptRunId = activeRunId
        record.paused = false
      }
      await this.options.store.save(record.owner, record)
      assert()
      return { mode: activeRunId ? 'interrupt' as const : 'drain' as const, activeRunId }
    })
    if (plan.mode === 'already-started') return
    const shouldInterrupt = plan.mode === 'interrupt' ? plan.activeRunId : null
    if (!shouldInterrupt) {
      await this.drain(taskId)
      return
    }
    if (!this.options.interruptCurrent) throw new AppError('INVALID_STATE')
    this.priorityHandoffs.add(taskId)
    try {
      try {
        await this.options.interruptCurrent(taskId, shouldInterrupt, 'steer')
        await this.access(taskId, async (record, task, assert) => {
          if (record.priorityInterruptRunId !== shouldInterrupt) return
          const interrupted = record.entries.find(entry => entry.runId === shouldInterrupt && entry.status === 'active')
          const rollbackFailed = task.lastRunId === shouldInterrupt && task.status === 'failed'
          const completed = task.lastRunId === shouldInterrupt && task.status === 'completed'
          if (interrupted) interrupted.status = completed ? 'completed' : rollbackFailed ? 'failed' : 'cancelled'
          if (rollbackFailed) {
            delete record.priorityInterruptRunId
            record.paused = true
          }
          await this.options.store.save(record.owner, record)
          assert()
        })
      } catch (error) {
        await this.access(taskId, async (record, _task, assert) => {
          if (record.priorityInterruptRunId === shouldInterrupt) {
            delete record.priorityInterruptRunId
            record.paused = true
            await this.options.store.save(record.owner, record)
            assert()
          }
        })
        throw error
      }
      await this.drain(taskId)
    } finally {
      this.priorityHandoffs.delete(taskId)
    }
  }

  async remove(taskId: string, entryId: string): Promise<ConversationQueueView> {
    const abortedDuringStart = this.startingEntryControllers.has(entryId)
    this.startingEntryControllers.get(entryId)?.abort()
    const plan = await this.access(taskId, async (record, task, assert) => {
      const entry = record.entries.find(item => item.id === entryId)
      if (!entry) throw new AppError('CONFLICT', { feedback: { reason: 'queue-entry-unavailable' } })
      if (entry.status === 'waiting') {
        entry.status = 'cancelled'
        if (!task.activeRunId && task.status === 'completed' && task.executionHealth !== 'start-failed'
          && !record.entries.some(item => ['waiting', 'active', 'failed'].includes(item.status))) {
          record.paused = false
        }
        await this.options.store.save(record.owner, record)
        assert()
        return { view: this.viewOf(record, task), drain: false }
      }
      if (entry.status === 'cancelled') {
        return { view: this.viewOf(record, task), drain: abortedDuringStart }
      }
      if (entry.status === 'active') {
        if (!this.options.interruptCurrent) {
          throw new AppError('CONFLICT', { feedback: { reason: 'queue-entry-already-started' } })
        }
        if (record.priorityInterruptRunId && record.priorityInterruptRunId !== entry.runId) {
          throw new AppError('CONFLICT', { feedback: { reason: 'queue-entry-unavailable' } })
        }
        record.priorityInterruptRunId = entry.runId
        await this.options.store.save(record.owner, record)
        assert()
        return { interruptRunId: entry.runId, hasNextWaiting: record.entries.some(item => item.status === 'waiting') }
      }
      if (entry.status === 'completed') {
        throw new AppError('CONFLICT', { feedback: { reason: 'queue-entry-already-finished' } })
      }
      throw new AppError('CONFLICT', { feedback: { reason: 'queue-entry-unavailable' } })
    })
    if (plan.view) {
      if (plan.drain) {
        await this.drain(taskId)
        return this.view(taskId)
      }
      return plan.view
    }

    const runId = plan.interruptRunId!
    let alreadyFinished = false
    if (plan.hasNextWaiting) this.priorityHandoffs.add(taskId)
    try {
      await this.options.interruptCurrent!(taskId, runId, 'discard')
      const view = await this.access(taskId, async (record, task, assert) => {
        const entry = record.entries.find(item => item.id === entryId && item.runId === runId)
        const completed = task.lastRunId === runId && task.status === 'completed'
        const rollbackFailed = task.lastRunId === runId && task.status === 'failed'
        if (record.priorityInterruptRunId === runId) delete record.priorityInterruptRunId
        if (entry && entry.status === 'active') {
          entry.status = completed ? 'completed' : rollbackFailed ? 'failed' : 'cancelled'
        }
        if (rollbackFailed) record.paused = true
        await this.options.store.save(record.owner, record)
        assert()
        if (completed) {
          alreadyFinished = true
          throw new AppError('CONFLICT', { feedback: { reason: 'queue-entry-already-finished' } })
        }
        return this.viewOf(record, task)
      })
      await this.drain(taskId)
      if (plan.hasNextWaiting) {
        this.priorityHandoffs.delete(taskId)
        return await this.view(taskId)
      }
      return view
    } catch (error) {
      if (!alreadyFinished) {
        await this.access(taskId, async (record, _task, assert) => {
          if (record.priorityInterruptRunId === runId) {
            delete record.priorityInterruptRunId
            record.paused = true
            await this.options.store.save(record.owner, record)
            assert()
          }
        }).catch(() => undefined)
      }
      throw error
    } finally {
      if (plan.hasNextWaiting) this.priorityHandoffs.delete(taskId)
    }
  }

  update(taskId: string, entryId: string, prompt: string): Promise<ConversationQueueView> {
    return this.access(taskId, async (record, task, assert) => {
      const entry = record.entries.find(item => item.id === entryId)
      if (!entry || entry.status !== 'waiting') {
        const reason = entry && (entry.status === 'active' || entry.status === 'completed')
          ? 'queue-entry-already-started'
          : 'queue-entry-unavailable'
        throw new AppError('CONFLICT', { feedback: { reason } })
      }
      if (entry.scheduleDraftAction) throw new AppError('INVALID_STATE', { feedback: { reason: 'queue-entry-not-editable' } })
      const trimmed = prompt.trim()
      if (!trimmed && !entry.attachmentRefs?.length) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'queue-entry-empty' } })
      entry.prompt = trimmed
      await this.options.store.save(record.owner, record)
      assert()
      return this.viewOf(record, task)
    })
  }

  reorder(taskId: string, entryId: string, toIndex: number): Promise<ConversationQueueView> {
    return this.access(taskId, async (record, task, assert) => {
      const waitingIndices: number[] = []
      for (let i = 0; i < record.entries.length; i++) {
        if (record.entries[i]!.status === 'waiting') waitingIndices.push(i)
      }
      const fromSlot = waitingIndices.findIndex(index => record.entries[index]!.id === entryId)
      if (fromSlot < 0) throw new AppError('CONFLICT', { feedback: { reason: 'queue-entry-unavailable' } })
      const clampedTarget = Math.max(0, Math.min(toIndex, waitingIndices.length - 1))
      if (fromSlot !== clampedTarget) {
        const waitingEntries = waitingIndices.map(index => record.entries[index]!)
        const [moved] = waitingEntries.splice(fromSlot, 1)
        waitingEntries.splice(clampedTarget, 0, moved!)
        waitingIndices.forEach((entryIndex, slot) => { record.entries[entryIndex] = waitingEntries[slot]! })
        await this.options.store.save(record.owner, record)
        assert()
      }
      return this.viewOf(record, task)
    })
  }

  cancel(taskId: string, stop?: () => Promise<void>, confirmationToken?: string | null): Promise<ConversationStopConfirmation | undefined> {
    if (confirmationToken === undefined) this.initialStarts.get(taskId)?.abort()
    return this.access(taskId, async (record, task, assert) => {
      if (confirmationToken !== undefined) {
        const pending = record.entries.filter(entry => entry.status === 'waiting' || entry.status === 'failed')
        const token = pending.length ? createHash('sha256').update(JSON.stringify([record.owner, taskId, task.activeRunId, task.lastRunId,
          pending.map(entry => [entry.id, entry.runId, entry.status])])).digest('hex') : null
        if (token !== confirmationToken) {
          if (token) return { token, count: pending.length }
          throw new AppError('CONFLICT', { feedback: { reason: 'queue-stop-changed' } })
        }
        this.initialStarts.get(taskId)?.abort()
      }
      for (const entry of record.entries) if (['waiting', 'active', 'failed'].includes(entry.status)) entry.status = 'cancelled'
      record.paused = true
      await this.options.store.save(record.owner, record)
      assert()
      await stop?.()
      assert()
    })
  }

  whenIdle(taskId: string, operation: () => Promise<void>): Promise<void> {
    return this.access(taskId, async (record, task, assert) => {
      // Legacy WeChat failures are final replies to the transport, not replayable queue entries.
      const pending = record.entries.some(entry => entry.status === 'waiting' || entry.status === 'active' ||
        (!this.options.wechatBindingId && entry.status === 'failed'))
      if (task.activeRunId || this.initialStarts.has(task.id) || this.options.isBusy?.(task.id) || pending) {
        throw new AppError('INVALID_STATE', { message: '还有等待处理的信息，请先处理或终止后再切换伙伴或模型。' })
      }
      await operation()
      assert()
    })
  }
}
