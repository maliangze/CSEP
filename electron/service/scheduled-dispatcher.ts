import { randomUUID } from 'node:crypto'
import type { ScheduledIssue, ScheduledOccurrence, ScheduledRunStatus, ScheduledSnapshot } from '../../src/shared/scheduled-tasks'
import { retiredScheduledExecutionMessage, scheduledContentEvidenceSchema, scheduledManualRetryQueuedCode } from '../../src/shared/scheduled-tasks'
import { scheduledRunOutcomeUncertain, terminalScheduledRuns } from '../../src/shared/scheduled-task-state'
import { resolveScheduledDataRange } from '../../src/shared/scheduled-data-range'
import type { ScheduledRepository } from '../data/scheduled-task-store'
import type { TaskOwnerScope } from '../data/scope-path'
import { classifyScheduledError } from '../domain/scheduled-task'
import { AppError } from '../errors/app-error'
import { logger } from '../common/logger'
import { withTimeout } from '../common/with-timeout'
import { SCHEDULED_RUN_TIMEOUT_MS } from '../runtime/script-run-limits'
import { scheduledEffectsAuthorized } from './scheduled-operations'

const log = logger.child('scheduled-dispatcher')
const active = new Set<ScheduledRunStatus>(['preparing', 'launching', 'running', 'waiting_approval', 'cancelling'])
const cleanupIntervalMs = 30_000
const scheduledTimeout: ScheduledIssue = { code: 'SCHEDULED_RUN_TIMEOUT', action: 'fail', message: '本次定时任务已达到 4 小时执行上限，未自动重跑。' }
const executionUncertain: ScheduledIssue = {
  code: 'EXECUTION_UNCERTAIN', action: 'fail', outcomeUncertain: true, message: '执行已中断或结果无法确认，本次未自动重跑。',
}
const interactionUnavailable: ScheduledIssue = {
  code: 'SCHEDULED_INTERACTION_UNAVAILABLE', action: 'fail', outcomeUncertain: true, message: '本次执行遇到需要人工确认的步骤，已停止执行，未自动重跑。',
}
const isLegacyReview = (run: ScheduledOccurrence) => run.status === 'review' || run.error?.action === 'review' || run.attempts.some(attempt => attempt.error?.action === 'review')
const convertLegacyIssue = (issue: ScheduledIssue): ScheduledIssue => ({ code: issue.code,
  message: issue.code === interactionUnavailable.code ? interactionUnavailable.message : executionUncertain.message,
  action: 'fail', outcomeUncertain: true })
export interface ScheduledRunnerPort {
  prepare(run: ScheduledOccurrence, guard: () => void): Promise<void>
  launch(run: ScheduledOccurrence, guard: () => void, remainingScheduledTime: () => number): Promise<void>
  inspect(run: ScheduledOccurrence): Promise<{ state: 'pending' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'interrupted' | 'missing'; error?: ScheduledIssue; contentEvidence?: ScheduledOccurrence['contentEvidence'] }>
  cancel(run: ScheduledOccurrence): Promise<void>
  conflicts?(left: ScheduledOccurrence, right: ScheduledOccurrence): Promise<boolean>
  hasActiveExecution?(run: ScheduledOccurrence): Promise<boolean>
}
export interface ScheduledRunIntent { expectedStatus: ScheduledRunStatus; expectedAttemptId?: string; guard(): void }
/** Only the adapter can certify that the failed call never admitted an Agent. */
export class BeforeScheduledAdmissionError extends Error {
  constructor(readonly failure: unknown) { super('Scheduled execution was not admitted'); this.name = 'BeforeScheduledAdmissionError' }
}
interface ScheduledStart {
  scope: TaskOwnerScope
  cancelled: boolean
  completion?: Promise<void>
}

export class ScheduledDispatcher {
  private readonly starts = new Map<string, ScheduledStart>()
  private readonly admissions = new Set<string>()
  private readonly automaticStops = new Map<string, Promise<void>>()
  private readonly cleanups = new Map<string, { retryAt: number; pending: boolean }>()
  private nextCleanupAt: number | null = null
  constructor(private readonly repository: ScheduledRepository, private readonly runner: ScheduledRunnerPort,
    private readonly now: () => number, private readonly scope: () => TaskOwnerScope | null) {}
  private assertScope(scope: TaskOwnerScope): void {
    const current = this.scope()
    if (current?.memberId !== scope.memberId || current.enterpriseId !== scope.enterpriseId) throw new AppError('AUTH_REQUIRED')
  }
  private async change(scope: TaskOwnerScope, id: string, mutate: (run: ScheduledOccurrence, data: ScheduledSnapshot) => void): Promise<ScheduledOccurrence> {
    const run = await this.repository.update(scope, data => {
      this.assertScope(scope)
      const run = data.occurrences.find(item => item.id === id)
      if (!run) throw new AppError('NOT_FOUND')
      mutate(run, data)
      return run
    })
    log.info(`========== [SCHEDULED TASK] STATE ${run.status.toUpperCase()} ==========`, {
      scheduledTaskId: run.definitionId, occurrenceId: run.id, taskId: run.taskId,
      attemptId: run.attempts.at(-1)?.id, status: run.status, errorCode: run.error?.code ?? null,
      nextRetryAt: run.nextRetryAt, startedAt: run.startedAt, finishedAt: run.finishedAt,
    })
    return run
  }
  private startsForScope(scope: TaskOwnerScope): Promise<void>[] {
    return [...this.starts.values()].flatMap(start =>
      start.scope.memberId === scope.memberId && start.scope.enterpriseId === scope.enterpriseId && start.completion ? [start.completion] : [])
  }
  async recover(scope: TaskOwnerScope, guard: () => void): Promise<void> {
    await Promise.allSettled(this.startsForScope(scope))
    guard()
    let snapshot = await this.repository.read(scope)
    if (snapshot.occurrences.some(isLegacyReview)) snapshot = await this.repository.update(scope, data => {
      guard()
      for (const run of data.occurrences.filter(isLegacyReview)) {
        if (run.status === 'review' || run.status === 'failed' && run.error?.action === 'review') {
          this.markUncertain(run, run.error ? convertLegacyIssue(run.error) : executionUncertain)
        } else if (run.error?.action === 'review') run.error = convertLegacyIssue(run.error)
        for (const attempt of run.attempts) if (attempt.error?.action === 'review') attempt.error = convertLegacyIssue(attempt.error)
      }
      return data
    })
    const stops: Promise<void>[] = []
    const stop = (run: ScheduledOccurrence) => {
      const completion = this.stopAutomatically(scope, run, guard)
      void completion.catch(() => undefined)
      stops.push(completion)
    }
    for (const run of snapshot.occurrences) {
      guard()
      if (run.status === 'preparing' || run.status === 'waiting_auth') {
        log.warn('========== [SCHEDULED TASK] RECOVERY REQUEUE ==========', {
          scheduledTaskId: run.definitionId, occurrenceId: run.id, taskId: run.taskId, previousStatus: run.status,
        })
        await this.change(scope, run.id, item => {
          guard()
          if (item.status !== run.status || item.attempts.at(-1)?.id !== run.attempts.at(-1)?.id) return
          item.status = 'pending'; item.nextRetryAt = null
          const attempt = item.attempts.at(-1)
          if (attempt && !attempt.finishedAt) { attempt.status = 'interrupted'; attempt.finishedAt = this.now() }
        })
      } else if (active.has(run.status)) {
        log.warn('========== [SCHEDULED TASK] RECOVERY RECONCILE ==========', {
          scheduledTaskId: run.definitionId, occurrenceId: run.id, taskId: run.taskId, previousStatus: run.status,
        })
        if (run.status === 'launching') {
          const result = await this.runner.inspect(run)
          guard()
          if (result.state === 'completed') await this.finish(scope, run.id, 'completed', result.error?.action === 'warn' ? result.error : undefined, result.contentEvidence, guard)
          else if (result.state === 'failed') await this.finish(scope, run.id, run.stopReason ?? 'failed', result.error, result.contentEvidence, guard)
          else if (result.state === 'waiting_approval') await this.stopForInteraction(scope, run, guard, stop)
          else await this.failUncertain(scope, run.id, result.error, guard)
        } else await this.reconcile(scope, run, guard, stop)
      }
    }
    await Promise.all(stops)
  }
  async scan(scope: TaskOwnerScope, guard: () => void, onDispatchError: (error: unknown) => void): Promise<Promise<void>[]> {
    const stops: Promise<void>[] = []
    const stop = (run: ScheduledOccurrence) => {
      const completion = this.stopAutomatically(scope, run, guard)
      void completion.catch(onDispatchError)
      stops.push(completion)
    }
    let data = await this.repository.read(scope)
    for (const run of data.occurrences) {
      guard()
      // Preparing/launching belong to their start attempt until it hands off or recovery runs.
      if (run.status === 'running' || run.status === 'waiting_approval' || run.status === 'cancelling') await this.reconcile(scope, run, guard, stop)
    }
    data = await this.repository.read(scope)
    const { live: liveFailures, settled: settledFailures } = await this.cleanUpFailedExecutions(data.occurrences, guard)
    const checkedFailures = new Set([...settledFailures, ...liveFailures.map(run => run.id)])
    const earlierQueued = new Set<string>()
    const completions = this.startsForScope(scope).concat(stops)
    for (const run of data.occurrences.filter(item => ['pending', 'waiting_retry', 'waiting_auth', 'blocked'].includes(item.status))) {
      guard()
      if (run.input.mode === 'empty-text') {
        await this.finish(scope, run.id, 'cancelled', { code: 'SCHEDULED_EXECUTION_RETIRED', message: retiredScheduledExecutionMessage, action: 'blocked' }, undefined, guard)
        continue
      }
      if (this.now() >= run.startDeadline) { await this.finish(scope, run.id, 'failed', { code: 'START_DEADLINE_EXCEEDED', message: '等待启动已超时，本次没有重新执行。', action: 'blocked' }, undefined, guard); continue }
      if (['waiting_auth', 'blocked'].includes(run.status)) continue
      const manualWaitingForQueue = run.manualRetry && run.error?.code === scheduledManualRetryQueuedCode && run.status === 'waiting_retry'
      if (!manualWaitingForQueue && run.nextRetryAt !== null && run.nextRetryAt > this.now()) {
        earlierQueued.add(run.definitionId)
        continue
      }
      // Only a live execution can continue to reserve the workspace of a failed occurrence.
      let resourceOccupied = false
      for (const uncertain of liveFailures) {
        if (uncertain.definitionId === run.definitionId) continue
        if (await this.conflicts(uncertain, run)) {
          resourceOccupied = true
          break
        }
      }
      const attemptId = randomUUID()
      const start: ScheduledStart = { scope, cancelled: false }
      const claimed = await this.change(scope, run.id, (item, current) => {
        guard()
        if (!['pending', 'waiting_retry'].includes(item.status)) return
        // A start can become uncertain after the scan's read. Check its runtime and resources on the next scan.
        if (current.occurrences.some(other => other.definitionId !== item.definitionId &&
          scheduledRunOutcomeUncertain(other) && !checkedFailures.has(other.id))) return
        const sameDefinition = current.occurrences.filter(other => other.id !== item.id && other.definitionId === item.definitionId)
        const previousActive = sameDefinition.some(other => active.has(other.status))
        if (!item.manualRetry && previousActive) {
          item.status = 'missed'; item.finishedAt = this.now(); item.nextRetryAt = null
          item.error = { code: 'PREVIOUS_OCCURRENCE_ACTIVE', message: '同一定时任务上一次执行尚未结束，本次已跳过。', action: 'blocked' }
          return
        }
        if (previousActive || resourceOccupied || (item.manualRetry && earlierQueued.has(item.definitionId)) ||
          sameDefinition.some(other => scheduledRunOutcomeUncertain(other) && !settledFailures.has(other.id))) {
          this.waitForConflict(item)
          return
        }
        if (item.manualRetry && !scheduledEffectsAuthorized(item, current.definitions.find(definition => definition.id === item.definitionId))) {
          item.status = 'cancelled'; item.finishedAt = this.now(); item.nextRetryAt = null
          const action = item.manualRetry.kind === 'run-now' ? '立即执行' : item.manualRetry.kind === 'rerun' ? '重新执行' : '手动重试'
          item.error = { code: 'SCHEDULE_CHANGED', message: `定时任务配置已变化，本次${action}已取消。`, action: 'blocked' }
          return
        }
        item.status = 'preparing'; item.error = null; item.nextRetryAt = null
        item.attempts.push({ id: attemptId, number: item.attempts.length + 1, startedAt: this.now(), finishedAt: null, status: 'preparing', error: null })
        this.starts.set(attemptId, start)
      }).catch(error => {
        this.starts.delete(attemptId)
        throw error
      })
      if (claimed.status === 'waiting_retry') earlierQueued.add(run.definitionId)
      if (claimed.attempts.at(-1)?.id !== attemptId) continue
      const completion = this.start(scope, claimed, attemptId, start, checkedFailures, guard).finally(() => { this.starts.delete(attemptId) })
      start.completion = completion
      void completion.catch(onDispatchError)
      completions.push(completion)
    }
    return completions
  }

  private waitForConflict(run: ScheduledOccurrence): void {
    run.status = 'waiting_retry'; run.nextRetryAt = Math.min(this.now() + 30000, run.startDeadline)
    run.error = { code: run.manualRetry ? scheduledManualRetryQueuedCode : 'CONFLICT', message: '等待其他任务结束。', action: 'retry' }
  }

  private async conflicts(left: ScheduledOccurrence, right: ScheduledOccurrence): Promise<boolean> {
    return left.definitionId === right.definitionId || !this.runner.conflicts || this.runner.conflicts(left, right)
  }

  private async claimLaunch(scope: TaskOwnerScope, run: ScheduledOccurrence, attemptId: string,
    previouslyChecked: ReadonlySet<string>, guard: () => void): Promise<ScheduledOccurrence> {
    const checked = new Set<string>()
    let resourceOccupied = false
    while (true) {
      let unchecked: ScheduledOccurrence[] = []
      const launch = await this.change(scope, run.id, (item, data) => {
        guard()
        if (item.status !== 'preparing' || item.attempts.at(-1)?.id !== attemptId) throw new AppError('INVALID_STATE')
        if (resourceOccupied) {
          // Preflight never admitted this attempt. Keep the retry budget and the original deadline.
          item.attempts.pop()
          this.waitForConflict(item)
          return
        }
        // Check for uncertainty that appeared after the claim or during a runtime check below.
        unchecked = data.occurrences.filter(other => other.id !== item.id && scheduledRunOutcomeUncertain(other) &&
          !previouslyChecked.has(other.id) && !checked.has(other.id))
        if (!unchecked.length) item.status = 'launching'
      })
      if (launch.status !== 'preparing') return launch
      for (const other of unchecked) {
        guard()
        const { executing, admitting } = await this.executionState(other, guard)
        if ((executing !== false || admitting) && await this.conflicts(other, run)) {
          resourceOccupied = true
          break
        }
        checked.add(other.id)
      }
    }
  }

  private async start(scope: TaskOwnerScope, run: ScheduledOccurrence, attemptId: string, start: ScheduledStart,
    checkedFailures: ReadonlySet<string>, guard: () => void): Promise<void> {
    const check = () => {
      guard()
      if (start.cancelled) throw new AppError('INVALID_STATE')
    }
    log.info('========== [SCHEDULED TASK] PREFLIGHT START ==========', {
      scheduledTaskId: run.definitionId, occurrenceId: run.id, taskId: run.taskId,
      attemptId, attemptNumber: run.attempts.at(-1)?.number,
      mode: run.input.mode ?? 'employee', planKind: run.plan.kind,
    })
    let failureStage: 'preflight' | 'runtime-admission' = 'preflight'
    try {
      check()
      let preparation = run
      if (run.input.dataRange && !run.resolvedDataRange) {
        preparation = await this.change(scope, run.id, item => {
          check()
          if (item.status !== 'preparing' || item.attempts.at(-1)?.id !== attemptId || !item.input.dataRange) throw new AppError('INVALID_STATE')
          try {
            item.resolvedDataRange = resolveScheduledDataRange(item.input.dataRange, item.input.timezone,
              item.manualRetry?.referenceAt ?? item.scheduledAt, item.attempts.at(-1)!.startedAt)
          } catch (cause) {
            throw new AppError('INVALID_ARGUMENT', { message: '无法在任务时区内确定有效的数据范围。', cause })
          }
        })
      }
      let setupExpired = false
      const setupGuard = () => { check(); if (setupExpired) throw new AppError('INVALID_STATE') }
      try { await withTimeout(this.runner.prepare(preparation, setupGuard), 60000, 'scheduled-prepare') }
      catch (error) {
        setupExpired = true
        if (error instanceof Error && error.name === 'TimeoutError') throw { code: 'SERVICE_UNAVAILABLE' }
        throw error
      }
      check()
      log.info('========== [SCHEDULED TASK] PREFLIGHT PASSED ==========', {
        scheduledTaskId: run.definitionId, occurrenceId: run.id, taskId: run.taskId, attemptId,
      })
      const launch = await this.claimLaunch(scope, run, attemptId, checkedFailures, check)
      if (launch.status !== 'launching') return
      failureStage = 'runtime-admission'
      const runtimeStartedAt = this.now()
      try {
        let expired = false
        this.admissions.add(attemptId)
        const launching = Promise.resolve().then(() => this.runner.launch(launch, () => {
          check(); if (expired) throw new AppError('INVALID_STATE')
        }, () => runtimeStartedAt + SCHEDULED_RUN_TIMEOUT_MS - this.now())).finally(() => {
          this.admissions.delete(attemptId)
        })
        // A timed-out admission may still be committing its runtime record.
        try { await withTimeout(launching, 60000, 'scheduled-admission') }
        finally { expired = true }
      } catch (error) {
        if (error instanceof BeforeScheduledAdmissionError) throw error.failure
        guard()
        await this.failUncertain(scope, run.id, executionUncertain, guard)
        return
      }
      guard()
      log.info('========== [SCHEDULED TASK] RUNTIME ADMITTED ==========', {
        scheduledTaskId: launch.definitionId, occurrenceId: launch.id, taskId: launch.taskId,
        attemptId: launch.attempts.at(-1)?.id,
      })
      await this.change(scope, run.id, item => {
        guard()
        if (item.status !== 'launching' || item.attempts.at(-1)?.id !== attemptId) return
        item.status = 'running'; item.startedAt = runtimeStartedAt; item.attempts.at(-1)!.status = 'admitted'
      })
    } catch (error) {
      guard()
      const issue = classifyScheduledError(error)
      log.warn('========== [SCHEDULED TASK] START FAILED ==========', {
        scheduledTaskId: run.definitionId, occurrenceId: run.id, taskId: run.taskId,
        attemptId, errorCode: issue.code, action: issue.action,
        stage: failureStage,
        errorType: error instanceof Error ? error.name : typeof error,
      })
      await this.change(scope, run.id, item => {
        guard()
        if (!['preparing', 'launching'].includes(item.status) || item.attempts.at(-1)?.id !== attemptId) return
        const attempt = item.attempts.at(-1)!
        attempt.status = 'failed'; attempt.finishedAt = this.now(); attempt.error = issue; item.error = issue
        const delay = Math.max(issue.retryAfterMs ?? 0, Math.min(60000, 5000 * 2 ** (attempt.number - 1)) * (0.8 + Math.random() * 0.4))
        if (issue.action === 'retry' && attempt.number < 4 && this.now() + delay < item.startDeadline) {
          item.status = 'waiting_retry'; item.nextRetryAt = this.now() + Math.ceil(delay)
        } else if (issue.action === 'auth') item.status = 'waiting_auth'
        else if (issue.action === 'blocked') item.status = 'blocked'
        else { item.status = 'failed'; item.finishedAt = attempt.finishedAt; item.nextRetryAt = null }
      })
    }
  }
  cleanupDeadline(): number | null { return this.nextCleanupAt }

  private async executionState(run: ScheduledOccurrence, guard: () => void) {
    const attemptId = run.attempts.at(-1)?.id ?? ''
    const wasAdmitting = this.admissions.has(attemptId)
    const executing = await this.runner.hasActiveExecution?.(run)
    guard()
    return { executing, admitting: wasAdmitting || this.admissions.has(attemptId) }
  }

  private async cleanUpFailedExecutions(runs: readonly ScheduledOccurrence[], guard: () => void) {
    const live: ScheduledOccurrence[] = []
    const settled = new Set<string>()
    const tracked = new Set<string>()
    this.nextCleanupAt = null
    for (const run of runs) {
      if (!terminalScheduledRuns.has(run.status) || !scheduledRunOutcomeUncertain(run)) continue
      guard()
      const { executing, admitting } = await this.executionState(run, guard)
      if (executing === false && !admitting) {
        settled.add(run.id)
        continue
      }
      live.push(run)
      if (!executing && !admitting) continue
      const key = run.taskId
      tracked.add(key)
      let cleanup = this.cleanups.get(key)
      if (!cleanup) {
        cleanup = { retryAt: this.now(), pending: false }
        this.cleanups.set(key, cleanup)
      }
      if (executing && !cleanup.pending && !this.automaticStops.has(key) && cleanup.retryAt <= this.now()) {
        const attempt = cleanup
        attempt.pending = true
        // Do not hold the scheduler scan open while waiting for the runtime to stop.
        void this.runner.cancel(run).catch(() => {
          log.warn('scheduled execution cleanup failed; will retry', { occurrenceId: run.id, taskId: run.taskId })
        }).finally(() => { attempt.pending = false; attempt.retryAt = this.now() + cleanupIntervalMs })
      }
      const next = cleanup.pending || !executing ? this.now() + cleanupIntervalMs : cleanup.retryAt
      this.nextCleanupAt = Math.min(this.nextCleanupAt ?? next, next)
    }
    for (const id of this.cleanups.keys()) if (!tracked.has(id)) this.cleanups.delete(id)
    return { live, settled }
  }

  private async reconcile(scope: TaskOwnerScope, run: ScheduledOccurrence, guard: () => void, stop: (run: ScheduledOccurrence) => void): Promise<void> {
    const attemptId = run.attempts.at(-1)?.id ?? ''
    if (run.status === 'cancelling' && (this.starts.has(attemptId) || this.admissions.has(attemptId) || this.automaticStops.has(run.taskId))) return
    const result = await this.runner.inspect(run)
    guard()
    if (result.state === 'completed') {
      await this.finish(scope, run.id, run.stopReason ?? 'completed', !run.stopReason && result.error?.action === 'warn' ? result.error : undefined, result.contentEvidence, guard)
    } else if (result.state === 'failed') {
      await this.finish(scope, run.id, run.stopReason ?? 'failed', result.error, result.contentEvidence, guard)
    } else if (result.state === 'interrupted' || result.state === 'missing') {
      await this.failUncertain(scope, run.id, result.error, guard)
    } else if (result.state === 'waiting_approval' && run.status !== 'cancelling') {
      await this.stopForInteraction(scope, run, guard, stop)
    } else if (run.status === 'cancelling') {
      if (result.state === 'pending') await this.finish(scope, run.id, run.stopReason ?? 'cancelled', undefined, undefined, guard)
      else if (this.now() - (run.nextRetryAt ?? this.now()) > 15000) await this.failUncertain(scope, run.id, undefined, guard)
    } else if ((run.startedAt !== null && this.now() - run.startedAt >= SCHEDULED_RUN_TIMEOUT_MS) || (run.startedAt === null && this.now() >= run.startDeadline)) {
      const stopping = await this.change(scope, run.id, item => {
        guard()
        if (item.status !== run.status || item.stopReason) return
        item.status = 'cancelling'; item.stopReason = 'timed_out'; item.nextRetryAt = this.now()
      })
      if (stopping.status === 'cancelling' && stopping.stopReason === 'timed_out') stop(stopping)
    } else if (result.state === 'running' && run.status === 'waiting_approval') {
      await this.change(scope, run.id, item => {
        guard()
        if (item.status === 'waiting_approval') item.status = 'running'
      })
    }
  }
  private async stopForInteraction(scope: TaskOwnerScope, run: ScheduledOccurrence, guard: () => void, stop: (run: ScheduledOccurrence) => void): Promise<void> {
    const stopping = await this.change(scope, run.id, item => {
      guard()
      if (item.status !== run.status || item.stopReason) return
      item.status = 'cancelling'; item.stopReason = 'cancelled'; item.error = interactionUnavailable; item.nextRetryAt = this.now()
    })
    if (stopping.status === 'cancelling' && stopping.error?.code === interactionUnavailable.code) stop(stopping)
  }
  private stopAutomatically(scope: TaskOwnerScope, run: ScheduledOccurrence, guard: () => void): Promise<void> {
    const existing = this.automaticStops.get(run.taskId)
    if (existing) return existing
    const issue = run.error?.code === interactionUnavailable.code ? interactionUnavailable : undefined
    const completion = Promise.resolve().then(async () => {
      guard()
      const stopped = await withTimeout(Promise.resolve().then(() => { guard(); return this.runner.cancel(run) }), 15000,
        issue ? 'scheduled-interaction-stop' : 'scheduled-stop')
        .then(() => true, () => false)
      if (issue || !stopped) await this.failUncertain(scope, run.id, issue, guard)
    }).finally(() => { this.automaticStops.delete(run.taskId) })
    this.automaticStops.set(run.taskId, completion)
    return completion
  }
  private markUncertain(run: ScheduledOccurrence, issue: ScheduledIssue): void {
    const attempt = run.attempts.at(-1)
    const finishedAt = run.finishedAt ?? attempt?.finishedAt ?? this.now()
    run.status = 'failed'; run.finishedAt = finishedAt; run.nextRetryAt = null
    run.error = { code: issue.code, message: issue.message, action: 'fail', outcomeUncertain: true }
    if (attempt && attempt.finishedAt === null) {
      attempt.status = 'interrupted'; attempt.finishedAt = finishedAt; attempt.error = run.error
    }
  }
  private async failUncertain(scope: TaskOwnerScope, id: string, issue: ScheduledIssue = executionUncertain, guard?: () => void): Promise<void> {
    await this.finish(scope, id, 'failed', { ...issue, outcomeUncertain: true }, undefined, guard)
  }
  private async finish(scope: TaskOwnerScope, id: string, status: ScheduledRunStatus, error?: ScheduledIssue,
    contentEvidence?: ScheduledOccurrence['contentEvidence'], guard?: () => void): Promise<void> {
    let uncertain = false
    const run = await this.change(scope, id, item => {
      guard?.()
      if (terminalScheduledRuns.has(item.status)) return
      // The persisted interaction stop still wins after the original stop's guard goes stale.
      const issue = item.status === 'cancelling' && item.error?.code === interactionUnavailable.code
        ? interactionUnavailable : error?.outcomeUncertain ? error : undefined
      if (issue) {
        this.markUncertain(item, issue)
        uncertain = true
        return
      }
      // The live stop intent wins even when it arrived after the inspection snapshot.
      const stoppedWhileSettling = item.stopReason && status !== item.stopReason
      item.status = item.stopReason ?? status; item.finishedAt = this.now(); item.nextRetryAt = null
      item.error = item.status === 'timed_out' && item.startedAt !== null ? scheduledTimeout : stoppedWhileSettling ? null : error ?? null
      const evidence = item.stopReason ? undefined : scheduledContentEvidenceSchema.parse(contentEvidence)
      if (evidence?.length) item.contentEvidence = evidence
      const attempt = item.attempts.at(-1)
      if (attempt && !attempt.finishedAt) { attempt.finishedAt = this.now(); attempt.status = item.status === 'completed' ? 'completed' : 'failed'; attempt.error = item.error }
    })
    if (!uncertain) return
    if (this.runner.hasActiveExecution) this.nextCleanupAt = this.now()
    log.error('========== [SCHEDULED TASK] EXECUTION STATE UNCERTAIN ==========',
      { scheduledTaskId: run.definitionId, occurrenceId: run.id, taskId: run.taskId,
        attemptId: run.attempts.at(-1)?.id, decision: 'automatic-replay-disabled' })
  }
  async cancel(scope: TaskOwnerScope, id: string, intent?: ScheduledRunIntent): Promise<void> {
    let automaticStop: Promise<void> | undefined
    const run = await this.change(scope, id, item => {
      intent?.guard()
      if (intent && (item.status !== intent.expectedStatus || item.attempts.at(-1)?.id !== intent.expectedAttemptId)) {
        throw new AppError('CONFLICT', { message: '执行状态已变化，请重新查看后再取消。' })
      }
      const start = this.starts.get(item.attempts.at(-1)?.id ?? '')
      if (terminalScheduledRuns.has(item.status)) throw new AppError('INVALID_STATE')
      automaticStop = this.automaticStops.get(item.taskId)
      if (automaticStop) return
      if (start) start.cancelled = true
      if (['pending', 'waiting_retry', 'waiting_auth', 'blocked', 'preparing'].includes(item.status)) {
        item.status = 'cancelled'; item.finishedAt = this.now(); item.nextRetryAt = null
        const attempt = item.attempts.at(-1)
        if (attempt && !attempt.finishedAt) { attempt.status = 'interrupted'; attempt.finishedAt = this.now() }
      } else { item.status = 'cancelling'; item.stopReason = 'cancelled'; item.nextRetryAt = this.now() }
    })
    if (run.status === 'cancelling') {
      automaticStop ??= this.automaticStops.get(run.taskId)
      if (automaticStop) await automaticStop
      else await withTimeout(this.runner.cancel(run), 15000, 'scheduled-cancel').catch(() => this.failUncertain(scope, run.id))
    }
  }
}
