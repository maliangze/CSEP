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
export class ScheduledDispatcher {
  private readonly admissions = new Map<string, { cancelled: boolean }>()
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
  async recover(scope: TaskOwnerScope): Promise<void> {
    let snapshot = await this.repository.read(scope)
    if (snapshot.occurrences.some(isLegacyReview)) snapshot = await this.repository.update(scope, data => {
      this.assertScope(scope)
      for (const run of data.occurrences.filter(isLegacyReview)) {
        if (run.status === 'review' || run.status === 'failed' && run.error?.action === 'review') {
          this.markUncertain(run, run.error ? convertLegacyIssue(run.error) : executionUncertain)
        } else if (run.error?.action === 'review') run.error = convertLegacyIssue(run.error)
        for (const attempt of run.attempts) if (attempt.error?.action === 'review') attempt.error = convertLegacyIssue(attempt.error)
      }
      return data
    })
    for (const run of snapshot.occurrences) {
      if (run.status === 'preparing' || run.status === 'waiting_auth') {
        log.warn('========== [SCHEDULED TASK] RECOVERY REQUEUE ==========', {
          scheduledTaskId: run.definitionId, occurrenceId: run.id, taskId: run.taskId, previousStatus: run.status,
        })
        await this.change(scope, run.id, item => {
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
          if (result.state === 'completed') await this.finish(scope, run.id, 'completed', result.error?.action === 'warn' ? result.error : undefined, result.contentEvidence)
          else if (result.state === 'failed') await this.finish(scope, run.id, run.stopReason ?? 'failed', result.error, result.contentEvidence)
          else if (result.state === 'waiting_approval') await this.stopForInteraction(scope, run)
          else await this.failUncertain(scope, run.id, result.error)
        } else await this.reconcile(scope, run)
      }
    }
  }
  async scan(scope: TaskOwnerScope, guard: () => void): Promise<void> {
    let data = await this.repository.read(scope)
    for (const run of data.occurrences.filter(item => active.has(item.status))) { guard(); await this.reconcile(scope, run) }
    data = await this.repository.read(scope)
    const liveFailures = await this.cleanUpFailedExecutions(data.occurrences, guard)
    let earlierQueued = false
    for (const run of data.occurrences.filter(item => ['pending', 'waiting_retry', 'waiting_auth', 'blocked'].includes(item.status))) {
      guard()
      if (run.input.mode === 'empty-text') {
        await this.finish(scope, run.id, 'cancelled', { code: 'SCHEDULED_EXECUTION_RETIRED', message: retiredScheduledExecutionMessage, action: 'blocked' })
        continue
      }
      if (this.now() >= run.startDeadline) { await this.finish(scope, run.id, 'failed', { code: 'START_DEADLINE_EXCEEDED', message: '等待启动已超时，本次没有重新执行。', action: 'blocked' }); continue }
      if (['waiting_auth', 'blocked'].includes(run.status)) continue
      const manualWaitingForQueue = run.manualRetry && run.error?.code === scheduledManualRetryQueuedCode && run.status === 'waiting_retry'
      if (!manualWaitingForQueue && run.nextRetryAt !== null && run.nextRetryAt > this.now()) { earlierQueued = true; continue }
      if (!run.manualRetry && data.occurrences.some(item => item.id !== run.id && item.definitionId === run.definitionId && active.has(item.status))) {
        await this.finish(scope, run.id, 'missed', { code: 'PREVIOUS_OCCURRENCE_ACTIVE', message: '同一定时任务上一次执行尚未结束，本次已跳过。', action: 'blocked' })
        continue
      }
      // Only a live execution can continue to reserve the workspace of a failed occurrence.
      let occupied = (Boolean(run.manualRetry) && earlierQueued) || data.occurrences.some(item => item.id !== run.id && active.has(item.status))
      if (!occupied) for (const uncertain of liveFailures) {
        if (this.runner.conflicts && !await this.runner.conflicts(uncertain, run)) continue
        occupied = true
        break
      }
      guard()
      if (occupied) {
        await this.change(scope, run.id, item => {
          if (!['pending', 'waiting_retry'].includes(item.status)) return
          item.status = 'waiting_retry'; item.nextRetryAt = Math.min(this.now() + 30000, item.startDeadline)
          item.error = { code: run.manualRetry ? scheduledManualRetryQueuedCode : 'CONFLICT', message: '等待其他任务结束。', action: 'retry' }
        })
        earlierQueued = true
        continue
      }
      const claimed = await this.change(scope, run.id, (item, current) => {
        guard()
        if (!['pending', 'waiting_retry'].includes(item.status)) return
        if (item.manualRetry && !scheduledEffectsAuthorized(item, current.definitions.find(definition => definition.id === item.definitionId))) {
          item.status = 'cancelled'; item.finishedAt = this.now(); item.nextRetryAt = null
          const action = item.manualRetry.kind === 'run-now' ? '立即执行' : item.manualRetry.kind === 'rerun' ? '重新执行' : '手动重试'
          item.error = { code: 'SCHEDULE_CHANGED', message: `定时任务配置已变化，本次${action}已取消。`, action: 'blocked' }
          return
        }
        item.status = 'preparing'; item.error = null; item.nextRetryAt = null
        item.attempts.push({ id: randomUUID(), number: item.attempts.length + 1, startedAt: this.now(), finishedAt: null, status: 'preparing', error: null })
      })
      if (claimed.status !== 'preparing') continue
      log.info('========== [SCHEDULED TASK] PREFLIGHT START ==========', {
        scheduledTaskId: claimed.definitionId, occurrenceId: claimed.id, taskId: claimed.taskId,
        attemptId: claimed.attempts.at(-1)?.id, attemptNumber: claimed.attempts.at(-1)?.number,
        mode: claimed.input.mode ?? 'employee', planKind: claimed.plan.kind,
      })
      let failureStage: 'preflight' | 'runtime-admission' = 'preflight'
      try {
        let preparation = claimed
        if (claimed.input.dataRange && !claimed.resolvedDataRange) {
          preparation = await this.change(scope, run.id, item => {
            guard()
            if (item.status !== 'preparing' || !item.input.dataRange) throw new AppError('INVALID_STATE')
            try {
              item.resolvedDataRange = resolveScheduledDataRange(item.input.dataRange, item.input.timezone,
                item.manualRetry?.referenceAt ?? item.scheduledAt, item.attempts.at(-1)!.startedAt)
            } catch (cause) {
              throw new AppError('INVALID_ARGUMENT', { message: '无法在任务时区内确定有效的数据范围。', cause })
            }
          })
        }
        let setupExpired = false
        const setupGuard = () => { guard(); if (setupExpired) throw new AppError('INVALID_STATE') }
        try { await withTimeout(this.runner.prepare(preparation, setupGuard), 60000, 'scheduled-prepare') }
        catch (error) {
          setupExpired = true
          if (error instanceof Error && error.name === 'TimeoutError') throw { code: 'SERVICE_UNAVAILABLE' }
          throw error
        }
        guard()
        log.info('========== [SCHEDULED TASK] PREFLIGHT PASSED ==========', {
          scheduledTaskId: claimed.definitionId, occurrenceId: claimed.id, taskId: claimed.taskId,
          attemptId: claimed.attempts.at(-1)?.id,
        })
        const launch = await this.change(scope, run.id, item => {
          guard()
          if (item.status !== 'preparing') throw new AppError('INVALID_STATE')
          item.status = 'launching'
        })
        failureStage = 'runtime-admission'
        const runtimeStartedAt = this.now()
        try {
          let expired = false
          const admission = { cancelled: false }
          this.admissions.set(run.id, admission)
          const launching = Promise.resolve().then(() => this.runner.launch(launch, () => {
            guard(); if (expired || admission.cancelled) throw new AppError('INVALID_STATE')
          }, () => runtimeStartedAt + SCHEDULED_RUN_TIMEOUT_MS - this.now())).finally(() => {
            if (this.admissions.get(run.id) === admission) this.admissions.delete(run.id)
          })
          // A timed-out admission may still be committing its runtime record.
          try { await withTimeout(launching, 60000, 'scheduled-admission') }
          finally { expired = true }
        } catch (error) {
          if (error instanceof BeforeScheduledAdmissionError) throw error.failure
          await this.failUncertain(scope, run.id)
          return
        }
        guard()
        log.info('========== [SCHEDULED TASK] RUNTIME ADMITTED ==========', {
          scheduledTaskId: launch.definitionId, occurrenceId: launch.id, taskId: launch.taskId,
          attemptId: launch.attempts.at(-1)?.id,
        })
        await this.change(scope, run.id, item => {
          if (item.status !== 'launching') return
          item.status = 'running'; item.startedAt = runtimeStartedAt; item.attempts.at(-1)!.status = 'admitted'
        })
      } catch (error) {
        guard()
        const issue = classifyScheduledError(error)
        log.warn('========== [SCHEDULED TASK] START FAILED ==========', {
          scheduledTaskId: claimed.definitionId, occurrenceId: claimed.id, taskId: claimed.taskId,
          attemptId: claimed.attempts.at(-1)?.id, errorCode: issue.code, action: issue.action,
          stage: failureStage,
          errorType: error instanceof Error ? error.name : typeof error,
        })
        await this.change(scope, run.id, item => {
          if (!['preparing', 'launching'].includes(item.status)) return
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
      return
    }
  }
  cleanupDeadline(): number | null { return this.nextCleanupAt }

  private async cleanUpFailedExecutions(runs: readonly ScheduledOccurrence[], guard: () => void): Promise<ScheduledOccurrence[]> {
    const live: ScheduledOccurrence[] = []
    const tracked = new Set<string>()
    this.nextCleanupAt = null
    for (const run of runs) {
      if (!terminalScheduledRuns.has(run.status) || !scheduledRunOutcomeUncertain(run)) continue
      guard()
      const executing = await this.runner.hasActiveExecution?.(run)
      guard()
      const admitting = this.admissions.has(run.id)
      if (executing === false && !admitting) continue
      live.push(run)
      if (!executing && !admitting) continue
      const key = run.taskId
      tracked.add(key)
      let cleanup = this.cleanups.get(key)
      if (!cleanup) {
        cleanup = { retryAt: this.now(), pending: false }
        this.cleanups.set(key, cleanup)
      }
      if (executing && !cleanup.pending && cleanup.retryAt <= this.now()) {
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
    return live
  }

  private async reconcile(scope: TaskOwnerScope, run: ScheduledOccurrence): Promise<void> {
    const result = await this.runner.inspect(run)
    this.assertScope(scope)
    if (result.state === 'completed') {
      await this.finish(scope, run.id, run.stopReason ?? 'completed', !run.stopReason && result.error?.action === 'warn' ? result.error : undefined, result.contentEvidence)
    } else if (result.state === 'failed') {
      await this.finish(scope, run.id, run.stopReason ?? 'failed', result.error, result.contentEvidence)
    } else if (result.state === 'interrupted' || result.state === 'missing') {
      await this.failUncertain(scope, run.id, result.error)
    } else if (result.state === 'waiting_approval' && run.status !== 'cancelling') {
      await this.stopForInteraction(scope, run)
    } else if (run.status === 'cancelling') {
      if (result.state === 'pending') await this.finish(scope, run.id, run.stopReason ?? 'cancelled')
      else if (this.now() - (run.nextRetryAt ?? this.now()) > 15000) await this.failUncertain(scope, run.id)
    } else if ((run.startedAt !== null && this.now() - run.startedAt >= SCHEDULED_RUN_TIMEOUT_MS) || (run.startedAt === null && this.now() >= run.startDeadline)) {
      const stopping = await this.change(scope, run.id, item => { item.status = 'cancelling'; item.stopReason = 'timed_out'; item.nextRetryAt = this.now() })
      await withTimeout(this.runner.cancel(stopping), 15000, 'scheduled-stop').catch(() => this.failUncertain(scope, run.id))
    } else if (result.state === 'running' && run.status === 'waiting_approval') {
      await this.change(scope, run.id, item => { item.status = 'running' })
    }
  }
  private async stopForInteraction(scope: TaskOwnerScope, run: ScheduledOccurrence): Promise<void> {
    const stopping = await this.change(scope, run.id, item => {
      if (!active.has(item.status) || item.stopReason) return
      item.status = 'cancelling'; item.stopReason = 'cancelled'; item.error = interactionUnavailable; item.nextRetryAt = this.now()
    })
    if (stopping.error?.code !== interactionUnavailable.code) return
    await withTimeout(this.runner.cancel(stopping), 15000, 'scheduled-interaction-stop').catch(() => undefined)
    await this.failUncertain(scope, run.id, interactionUnavailable)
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
  private async failUncertain(scope: TaskOwnerScope, id: string, issue: ScheduledIssue = executionUncertain): Promise<void> {
    const run = await this.change(scope, id, item => {
      if (terminalScheduledRuns.has(item.status)) return
      this.markUncertain(item, issue)
    })
    if (!scheduledRunOutcomeUncertain(run)) return
    if (this.runner.hasActiveExecution) this.nextCleanupAt = this.now()
    log.error('========== [SCHEDULED TASK] EXECUTION STATE UNCERTAIN ==========', {
      scheduledTaskId: run.definitionId, occurrenceId: run.id, taskId: run.taskId,
      attemptId: run.attempts.at(-1)?.id, decision: 'automatic-replay-disabled',
    })
  }
  private async finish(scope: TaskOwnerScope, id: string, status: ScheduledRunStatus, error?: ScheduledIssue,
    contentEvidence?: ScheduledOccurrence['contentEvidence']): Promise<void> {
    if (error?.outcomeUncertain) return this.failUncertain(scope, id, error)
    await this.change(scope, id, item => {
      if (terminalScheduledRuns.has(item.status)) return
      // The live stop intent wins even when it arrived after the inspection snapshot.
      const stoppedWhileSettling = item.stopReason && status !== item.stopReason
      item.status = item.stopReason ?? status; item.finishedAt = this.now(); item.nextRetryAt = null
      item.error = item.status === 'timed_out' && item.startedAt !== null ? scheduledTimeout : stoppedWhileSettling ? null : error ?? null
      const evidence = item.stopReason ? undefined : scheduledContentEvidenceSchema.parse(contentEvidence)
      if (evidence?.length) item.contentEvidence = evidence
      const attempt = item.attempts.at(-1)
      if (attempt && !attempt.finishedAt) { attempt.finishedAt = this.now(); attempt.status = item.status === 'completed' ? 'completed' : 'failed'; attempt.error = item.error }
    })
  }
  async cancel(scope: TaskOwnerScope, id: string, intent?: ScheduledRunIntent): Promise<void> {
    const run = await this.change(scope, id, item => {
      intent?.guard()
      if (intent && (item.status !== intent.expectedStatus || item.attempts.at(-1)?.id !== intent.expectedAttemptId)) {
        throw new AppError('CONFLICT', { message: '执行状态已变化，请重新查看后再取消。' })
      }
      const admission = this.admissions.get(id)
      if (terminalScheduledRuns.has(item.status)) throw new AppError('INVALID_STATE')
      if (admission) admission.cancelled = true
      if (['pending', 'waiting_retry', 'waiting_auth', 'blocked', 'preparing'].includes(item.status)) {
        item.status = 'cancelled'; item.finishedAt = this.now(); item.nextRetryAt = null
        const attempt = item.attempts.at(-1)
        if (attempt && !attempt.finishedAt) { attempt.status = 'interrupted'; attempt.finishedAt = this.now() }
      } else { item.status = 'cancelling'; item.stopReason = 'cancelled'; item.nextRetryAt = this.now() }
    })
    if (run.status === 'cancelling') await withTimeout(this.runner.cancel(run), 15000, 'scheduled-cancel').catch(() => this.failUncertain(scope, run.id))
  }
}
