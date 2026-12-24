import type { ScheduledDefinition, ScheduledOccurrence, ScheduledRunStatus } from './scheduled-tasks'
import { hasScheduledFullFileAccess } from './scheduled-tasks'

export const scheduledTaskGroups = ['enabled', 'disabled', 'history'] as const
export type ScheduledTaskGroup = typeof scheduledTaskGroups[number]
export const scheduledTaskGroupLabels = { disabled: '未启用', enabled: '已启用', history: '历史记录' } satisfies Record<ScheduledTaskGroup, string>
export const scheduledTaskStateLabels = { draft: '待生成计划', pending: '待启用', paused: '已暂停', enabled: '已启用', ended: '已结束', deleted: '已删除' } as const
export type ScheduledTaskState =
  | { group: 'disabled'; state: 'draft' | 'pending' | 'paused' }
  | { group: 'enabled'; state: 'enabled' }
  | { group: 'enabled'; state: 'executing'; runStatus: ScheduledRunStatus }
  | { group: 'history'; state: 'ended' | 'deleted' }

export const terminalScheduledRuns: ReadonlySet<ScheduledRunStatus> = new Set(['completed', 'failed', 'cancelled', 'timed_out', 'missed', 'review'])

export function scheduledRunOutcomeUncertain(run: Pick<ScheduledOccurrence, 'status' | 'error'>): boolean {
  return run.status === 'review' || run.error?.action === 'review' || run.error?.outcomeUncertain === true
}

export function indexScheduledRuns<T extends { definitionId: string }>(occurrences: readonly T[]): Map<string, T[]> {
  const index = new Map<string, T[]>()
  for (const run of occurrences) {
    const runs = index.get(run.definitionId)
    if (runs) runs.push(run)
    else index.set(run.definitionId, [run])
  }
  return index
}

type StateRun = Pick<ScheduledOccurrence, 'status' | 'scheduledAt' | 'manualRetry'>

export const scheduledRetryMessages = {
  notFound: '未找到该执行记录，或定时任务已删除。',
  invalidStatus: '仅执行失败或已取消的记录可以立即重试。',
  retiredConfig: '此记录使用已停用的配置，无法立即重试。',
  schedulerStopped: '调度器未运行，请先恢复调度器再重试。',
  rerunConfigChanged: '当前定时任务配置尚未确认，请先生成并确认新的工作计划，再重试或重新执行。',
  retryAccessExpanded: '当前任务的文件权限已扩大，不能直接重试这条历史记录。请核对权限后从当前任务发起新执行。',
  rerunAlreadyActive: '这条记录已提交重新执行，请等待本次执行结束。',
} as const

export function isManualRetryStatus(status: ScheduledRunStatus): boolean {
  return status === 'failed' || status === 'cancelled'
}

export function manualRetryRestriction(run: ScheduledOccurrence): string | undefined {
  if (!isManualRetryStatus(run.status)) return scheduledRetryMessages.invalidStatus
  return manualExecutionConfigRestriction(run)
}

export function manualExecutionConfigRestriction(run: Pick<ScheduledOccurrence, 'input'>): string | undefined {
  if (run.input.mode === 'empty-text' || run.input.actions?.length ||
      (run.input.permissions.preset === 'full-local' && !hasScheduledFullFileAccess(run.input.permissions))) return scheduledRetryMessages.retiredConfig
}

export function scheduledRunNowRestriction(definition: ScheduledDefinition, runs: readonly (StateRun & Pick<ScheduledOccurrence, 'revision'>)[]): string | undefined {
  if (definition.deleted) return scheduledRetryMessages.notFound
  const configRestriction = manualExecutionConfigRestriction(definition)
  if (configRestriction) return configRestriction
  const ended = (definition.input.recurrence?.frequency ?? 'once') === 'once' && runs.some(run =>
    !run.manualRetry && run.revision === definition.revision && run.scheduledAt === definition.input.scheduledAt)
  if (!definition.plan || (!definition.enabled && definition.pausedAt == null && !ended)) return '请先生成并确认工作计划。'
  if (runs.some(run => !terminalScheduledRuns.has(run.status))) return '此任务已有未结束的执行，请处理后再试。'
}

export function scheduledRunRecordedAt(run: Pick<ScheduledOccurrence, 'scheduledAt' | 'firstEligibleAt' | 'manualRetry'>): number {
  return run.manualRetry ? run.firstEligibleAt : run.scheduledAt
}

export function scheduledTaskState(item: ScheduledDefinition, runs: readonly StateRun[]): ScheduledTaskState {
  if (item.deleted) return { group: 'history', state: 'deleted' }
  if (item.enabled) return { group: 'enabled', state: 'enabled' }
  if (item.pausedAt != null) return { group: 'disabled', state: 'paused' }

  const unfinished = runs.filter(run => !run.manualRetry && !terminalScheduledRuns.has(run.status))
    .reduce<StateRun | undefined>((latest, run) => !latest || run.scheduledAt > latest.scheduledAt ? run : latest, undefined)
  if (unfinished) return { group: 'enabled', state: 'executing', runStatus: unfinished.status }

  // The one-off scheduler disables the definition on dispatch. Only a run for
  // its current time can end that arrangement; old runs survive a reschedule.
  const once = (item.input.recurrence?.frequency ?? 'once') === 'once'
  if (once && runs.some(run => !run.manualRetry && run.scheduledAt === item.input.scheduledAt)) return { group: 'history', state: 'ended' }
  return { group: 'disabled', state: item.plan ? 'pending' : 'draft' }
}

export interface ScheduledTaskEntry { definition: ScheduledDefinition; status: ScheduledTaskState }

export function groupScheduledTasks(definitions: readonly ScheduledDefinition[], runs: ReadonlyMap<string, readonly StateRun[]>): Record<ScheduledTaskGroup, ScheduledTaskEntry[]> {
  const groups: Record<ScheduledTaskGroup, ScheduledTaskEntry[]> = { disabled: [], enabled: [], history: [] }
  for (const definition of definitions) {
    const status = scheduledTaskState(definition, runs.get(definition.id) ?? [])
    groups[status.group].push({ definition, status })
  }
  const priority = (entry: ScheduledTaskEntry) => entry.status.state === 'pending' ? 0 : entry.status.state === 'draft' ? 1 : 2
  const latest = (a: ScheduledTaskEntry, b: ScheduledTaskEntry) => b.definition.updatedAt - a.definition.updatedAt || a.definition.id.localeCompare(b.definition.id)
  groups.disabled.sort((a, b) => priority(a) - priority(b) || latest(a, b))
  groups.enabled.sort(latest)
  groups.history.sort(latest)
  return groups
}
