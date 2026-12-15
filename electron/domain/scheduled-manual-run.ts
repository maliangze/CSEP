import type { ScheduledDefinition, ScheduledOccurrence, ScheduledSnapshot } from '../../src/shared/scheduled-tasks'
import { manualExecutionConfigRestriction, manualRetryRestriction, scheduledRetryMessages, terminalScheduledRuns } from '../../src/shared/scheduled-task-state'
import { AppError } from '../errors/app-error'
import { occurrenceId, planInputKey } from './scheduled-task'

export function prepareManualRun(data: Pick<ScheduledSnapshot, 'definitions' | 'occurrences'>,
  schedulerState: ScheduledSnapshot['schedulerState'], runId: string, requestId?: string, expectedRevision?: number,
): { id: string; source: ScheduledOccurrence; definition: ScheduledDefinition; usesCurrentDefinition: boolean; existing?: ScheduledOccurrence } {
  const source = data.occurrences.find(run => run.id === runId)
  const definition = source && data.definitions.find(item => item.id === source.definitionId)
  if (!source || !definition || definition.deleted) throw new AppError('NOT_FOUND', { message: scheduledRetryMessages.notFound })
  const rerun = requestId !== undefined
  const usesCurrentDefinition = rerun || (source.manualRetry?.definitionRevision ?? source.revision) !== definition.revision
  const completedRerun = rerun && source.status === 'completed'
  const reason = completedRerun ? manualExecutionConfigRestriction(source) : manualRetryRestriction(source)
  if (reason) throw new AppError('INVALID_STATE', { message: reason })
  // Failure recovery is idempotent per source; a fresh rerun is idempotent per request.
  const id = occurrenceId(rerun ? `manual-rerun:${JSON.stringify([runId, requestId])}` : `manual-retry:${runId}`, 0)
  const existing = data.occurrences.find(run => run.id === id)
  if (existing) return { id, source, definition, usesCurrentDefinition, existing }
  if (expectedRevision !== undefined && expectedRevision !== definition.revision) {
    throw new AppError('CONFLICT', { message: '定时任务配置已更新，请核对后重新发起。' })
  }
  if (usesCurrentDefinition && (!definition.plan || definition.planInputKey !== planInputKey(definition.input) ||
    (definition.revision !== (source.manualRetry?.definitionRevision ?? source.revision) && !definition.enabled && definition.pausedAt == null))) {
    throw new AppError('INVALID_STATE', { message: scheduledRetryMessages.rerunConfigChanged })
  }
  if (data.occurrences.some(run => run.manualRetry?.sourceRunId === runId && !terminalScheduledRuns.has(run.status))) {
    throw new AppError('INVALID_STATE', { message: scheduledRetryMessages.rerunAlreadyActive })
  }
  if (schedulerState !== 'running') throw new AppError('INVALID_STATE', { message: scheduledRetryMessages.schedulerStopped })
  return { id, source, definition, usesCurrentDefinition }
}
