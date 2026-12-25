import type { ScheduledDefinition, ScheduledOccurrence, ScheduledRunStatus, ScheduledSnapshot } from '../../shared/scheduled-tasks'
import { scheduledManualRetryQueuedCode } from '../../shared/scheduled-tasks'
import { scheduledOperationRows, scheduledSendProblems } from '../../shared/scheduled-operation-outcome'
import { scheduledWechatSubmittedCode } from '../../shared/scheduled-wechat-delivery'
import { scheduledOperationSubmittedCode } from '../../shared/scheduled-assessment'
export { scheduledFollowupFilePermission } from '../../shared/scheduled-tasks'
import { scheduledRunNowRestriction, scheduledRunRecordedAt, scheduledTaskStateLabels, terminalScheduledRuns, type ScheduledTaskState } from '../../shared/scheduled-task-state'
import type { ScheduledFollowup } from '../../shared/scheduled-output-requirements'
import type { ScheduledTaskOperation } from './scheduled-task-client'
import type { AppRoute, WorkItem } from './types'
export { localDateTime, scheduledInstant } from '../../shared/zoned-time'
export { terminalScheduledRuns as TERMINAL_RUNS } from '../../shared/scheduled-task-state'

export function scheduledResultFiles(work: WorkItem) {
  return work.deliverables.flatMap(({ category, name, nodeId, deliverableId }) =>
    category === 'final' && nodeId && deliverableId ? [{ name, file: { taskId: work.id, nodeId, deliverableId } }] : [])
}

function followsScheduledWork(work: WorkItem, source: WorkItem): boolean {
  const origin = source.scheduledOrigin
  const followup = work.scheduledFollowup
  return !!origin && !!followup && work.id !== source.id && !work.scheduledOrigin &&
    (work.workType.state !== 'resolved' || work.workType.kind === 'conversation') &&
    followup.taskId === source.id && followup.definitionId === origin.definitionId && followup.occurrenceId === origin.occurrenceId
}

export function scheduledFollowupConversation(source: WorkItem, works: readonly WorkItem[]): WorkItem | undefined {
  return works.find(work => followsScheduledWork(work, source))
}

/** The work list represents a scheduled execution and its chat with the execution's identity. */
export function scheduledWorkRecords(works: readonly WorkItem[]): {
  records: WorkItem[]
  sourceByFollowupId: ReadonlyMap<string, WorkItem>
} {
  const byId = new Map(works.map(work => [work.id, work]))
  const sourceByFollowupId = new Map<string, WorkItem>()
  const followupBySourceId = new Map<string, WorkItem>()
  for (const work of works) {
    const source = work.scheduledFollowup && byId.get(work.scheduledFollowup.taskId)
    if (!source || !followsScheduledWork(work, source) || followupBySourceId.has(source.id)) continue
    sourceByFollowupId.set(work.id, source)
    followupBySourceId.set(source.id, work)
  }
  const records = works.filter(work => !sourceByFollowupId.has(work.id)).map(work => {
    const followup = followupBySourceId.get(work.id)
    if (!followup) return work
    return { ...work,
      status: followup.status, isActive: followup.isActive, queuedAt: followup.queuedAt,
      currentRunStartedAt: followup.currentRunStartedAt, nextUserAction: followup.nextUserAction,
      messages: followup.messages.length ? followup.messages : work.messages,
      currentEmployeeId: followup.currentEmployeeId, currentEmployeeName: followup.currentEmployeeName,
      participants: [...new Set([work.currentEmployeeId, ...work.participants, ...followup.participants])],
      updatedAt: Math.max(work.updatedAt, followup.updatedAt),
    }
  })
  return { records, sourceByFollowupId }
}

export function scheduledHistoryRoute(source: Pick<ScheduledFollowup, 'definitionId' | 'occurrenceId'>): AppRoute {
  return { name: 'scheduled', taskId: source.definitionId, runId: source.occurrenceId, view: 'history' }
}

export function scheduledTaskRuns(data: ScheduledSnapshot | null, definitionId: string): ScheduledOccurrence[] {
  return data?.occurrences.filter(run => run.definitionId === definitionId)
    .sort((a, b) => scheduledRunRecordedAt(b) - scheduledRunRecordedAt(a) || Number(Boolean(b.manualRetry)) - Number(Boolean(a.manualRetry))) ?? []
}

export const RUN_LABELS: Record<ScheduledRunStatus, string> = {
  pending: '等待执行', preparing: '检查执行条件', launching: '正在启动', running: '正在执行',
  waiting_approval: '等待审批', waiting_retry: '等待重试', waiting_auth: '等待登录', blocked: '需要处理',
  review: '执行失败', cancelling: '正在停止', completed: '已完成', failed: '执行失败',
  cancelled: '已取消', timed_out: '已超时', missed: '已错过',
}

export function scheduledRunPresentation(run: Pick<ScheduledOccurrence, 'status' | 'error' | 'manualRetry' | 'operations'>): { label: string; tone: string } {
  if (run.manualRetry && run.status === 'waiting_retry' && run.error?.code === scheduledManualRetryQueuedCode) return { label: '等待执行', tone: 'pending' }
  return { label: RUN_LABELS[run.status], tone: run.status === 'review' ? 'failed' : run.status }
}

export function scheduledNotice(run: Pick<ScheduledOccurrence, 'status' | 'error' | 'operations'>): string | undefined {
  if (run.status !== 'completed') return run.error?.message
  const problems = scheduledSendProblems(scheduledOperationRows(run))
  if (problems.length) return `任务已完成，但${problems.join('、')}。`
  if (run.error?.action === 'warn' && [scheduledWechatSubmittedCode, scheduledOperationSubmittedCode].includes(run.error.code)) return
  return run.error?.message
}

export function definitionLabel(status: ScheduledTaskState): string {
  return status.state === 'executing' ? RUN_LABELS[status.runStatus] : scheduledTaskStateLabels[status.state]
}

type ScheduledTaskAction = 'run-now' | 'edit' | 'pause' | 'resume' | 'history' | 'reschedule' | 'archive'

export function canResumeSchedule(definition: ScheduledDefinition, seenTime: boolean, now = Date.now()): boolean {
  if (definition.input.mode === 'empty-text') return false
  const frequency = definition.input.recurrence?.frequency ?? 'once'
  return Boolean(definition.plan && (frequency !== 'once' || (!seenTime && definition.input.scheduledAt > now)))
}

export function scheduledTaskRestrictions(runs: readonly ScheduledOccurrence[], operation?: ScheduledTaskOperation) {
  const busyReason = operation === 'plan' ? '正在生成计划，请稍后再试。' : operation ? '正在处理此任务，请稍后再试。' : undefined
  const active = runs.some(run => !terminalScheduledRuns.has(run.status))
  return { busyReason, active, editReason: busyReason ?? (active ? '请先处理或停止当前执行。' : undefined) }
}

export function scheduledTaskActions(definition: ScheduledDefinition, runs: readonly ScheduledOccurrence[], { inHistory, operation, now, schedulerState }: {
  inHistory: boolean; operation?: ScheduledTaskOperation; now?: number; schedulerState: ScheduledSnapshot['schedulerState']
}): { id: ScheduledTaskAction; disabledReason?: string }[] {
  if (definition.deleted) return [{ id: 'history' }]
  const { busyReason, editReason } = scheduledTaskRestrictions(runs, operation)
  const actions: ReturnType<typeof scheduledTaskActions> = inHistory
    ? [{ id: 'history' }, { id: 'reschedule', disabledReason: editReason }]
    : [{ id: 'edit', disabledReason: editReason }]
  actions.unshift({ id: 'run-now', disabledReason: busyReason ?? scheduledRunNowRestriction(definition, runs) ??
    (schedulerState !== 'running' ? '请先恢复调度器。' : undefined) })
  if (definition.enabled) actions.push({ id: 'pause', disabledReason: busyReason })
  else if (definition.pausedAt != null && definition.input.mode !== 'empty-text') {
    const seenTime = runs.some(run => !run.manualRetry && run.scheduledAt === definition.input.scheduledAt)
    actions.push({ id: 'resume', disabledReason: editReason ?? (canResumeSchedule(definition, seenTime, now) ? undefined
      : definition.plan ? '请先将任务改为未来的执行时间。' : '请先生成并确认工作计划。') })
  }
  return [...actions, { id: 'archive', disabledReason: editReason }]
}

export function recurrenceLabel(definition: { input: Pick<ScheduledDefinition['input'], 'recurrence'> }): string {
  const recurrence = definition.input.recurrence
  if (!recurrence || recurrence.frequency === 'once') return '仅执行一次'
  if (recurrence.frequency === 'cron') {
    const [minute, hour, , , weekdays] = recurrence.expression.split(/\s+/)
    if (recurrence.preset === 'hourly') return `每小时第 ${minute} 分钟`
    if (recurrence.preset === 'daily') return `每天 ${hour!.padStart(2, '0')}:${minute!.padStart(2, '0')}`
    if (recurrence.preset === 'weekly') return `每周 ${weekdays!.split(',').map(day => ['日', '一', '二', '三', '四', '五', '六'][Number(day)]).join('、')} ${hour!.padStart(2, '0')}:${minute!.padStart(2, '0')}`
    return recurrence.description ?? '自定义时间'
  }
  const frequency = recurrence.frequency === 'daily' ? '天' : recurrence.frequency === 'weekly' ? '周' : '月'
  return recurrence.interval === 1 ? `每${frequency}执行` : `每 ${recurrence.interval} ${frequency}执行`
}

export function runActions(run: Pick<ScheduledOccurrence, 'status'>): ('inspect' | 'check' | 'cancel')[] {
  const { status } = run
  if (terminalScheduledRuns.has(status)) return ['inspect']
  if (status === 'blocked' || status === 'waiting_auth') return ['inspect', 'check', 'cancel']
  return status === 'cancelling' ? ['inspect'] : ['inspect', 'cancel']
}

export function scheduleTime(value: number | null, timezone: string): string {
  return value === null ? '—' : new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(value)
}
