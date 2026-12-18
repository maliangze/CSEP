import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { scheduledInstant, localDateTime, definitionLabel, recurrenceLabel, runActions, scheduledFollowupConversation, scheduledRunPresentation, scheduledTaskActions, scheduledWorkRecords } from './scheduled-task-model'
import { groupScheduledTasks, indexScheduledRuns, scheduledTaskState } from '../../shared/scheduled-task-state'
import type { WorkItem } from './types'

test('linked chat updates the scheduled work row while keeping its original identity and execution data', () => {
  const origin = { definitionId: 'schedule', occurrenceId: 'occurrence' }
  const source: WorkItem = { id: 'source', title: '经营日报', goal: '生成日报', kind: 'flow',
    status: 'completed', isActive: false, progress: 100, updatedAt: 10, pinnedAt: 5,
    createdAt: 1, startedAt: 2, completedAt: 10, scheduledOrigin: origin, workType: { state: 'resolved', kind: 'arrangement' },
    currentEmployeeId: 'author', currentEmployeeName: '作者', participants: ['author'], messages: [], steps: [], deliverables: [],
    nextUserAction: null, stopReason: null, workDir: null, timeline: [], activities: [],
    sharedContext: { goal: '生成日报', confirmedInputs: [], previousResults: [], userNotes: [] } }
  const followup: WorkItem = { ...source, id: 'followup', title: '优化', kind: 'conversation', scheduledOrigin: undefined,
    scheduledFollowup: { taskId: source.id, ...origin }, workType: { state: 'resolved', kind: 'conversation' },
    status: 'running', isActive: true, completedAt: null, updatedAt: 20,
    messages: [{ id: 'message', role: 'user', content: '优化日报', createdAt: 20 }], participants: ['editor'],
    currentEmployeeId: 'editor', currentEmployeeName: '编辑' }
  const unrelated = { ...followup, id: 'unrelated', scheduledFollowup: { taskId: source.id, ...origin, occurrenceId: 'different' } }
  const { records, sourceByFollowupId } = scheduledWorkRecords([followup, source, unrelated])

  assert.deepEqual(records.map(work => work.id), ['source', 'unrelated'])
  assert.equal(records[0]?.title, source.title)
  assert.equal(records[0]?.workType, source.workType)
  assert.equal(records[0]?.pinnedAt, source.pinnedAt)
  assert.equal(records[0]?.status, 'running')
  assert.equal(records[0]?.updatedAt, 20)
  assert.equal(records[0]?.messages, followup.messages)
  assert.deepEqual(records[0]?.participants, ['author', 'editor'])
  assert.equal(source.status, 'completed')
  assert.equal(sourceByFollowupId.get(followup.id), source)
  assert.equal(scheduledFollowupConversation(source, [unrelated, followup]), followup)
  assert.deepEqual(scheduledWorkRecords([followup]).records, [followup])
})

test('completed runs with warnings are shown as partially completed', () => {
  assert.deepEqual(scheduledRunPresentation({ status: 'completed', error: { action: 'warn', code: 'READ', message: 'read diagnostic rejected' } }), { label: '部分完成', tone: 'partial' })
  assert.deepEqual(scheduledRunPresentation({ status: 'completed', error: { action: 'warn', code: 'SCHEDULED_OUTCOMES_VERIFIED_WITH_WARNINGS', message: 'verified' } }), { label: '已完成（有警告）', tone: 'partial' })
  assert.deepEqual(scheduledRunPresentation({ status: 'completed', error: null }), { label: '已完成', tone: 'completed' })
  assert.deepEqual(scheduledRunPresentation({ status: 'completed', error: { action: 'warn', code: 'SCHEDULED_OPERATION_SUBMITTED', message: 'submitted' } }), { label: '已提交，待核验', tone: 'partial' })
  const submitted = { tool: 'wechat_send', key: 'a'.repeat(64), target: 'bound-wechat', status: 'succeeded' } as const
  assert.deepEqual(scheduledRunPresentation({ status: 'completed', error: null, operations: [submitted] }), { label: '微信已提交，待核验', tone: 'partial' })
  assert.deepEqual(scheduledRunPresentation({ status: 'completed', error: { action: 'warn', code: 'SCHEDULED_WECHAT_SUBMITTED', message: 'submitted' } }), { label: '微信已提交，待核验', tone: 'partial' })
  assert.deepEqual(scheduledRunPresentation({ status: 'failed', error: { action: 'fail', code: 'SEND', message: 'send failed' } }), { label: '执行失败', tone: 'failed' })
})
import type { ScheduledDefinition, ScheduledOccurrence } from '../../shared/scheduled-tasks'

test('one-off wall times use the selected timezone, rejecting DST gaps and ambiguous hours', () => {
  assert.equal(scheduledInstant('2026-10-21T09:00', 'Asia/Shanghai'), Date.parse('2026-10-21T01:00:00Z'))
  assert.equal(localDateTime(Date.parse('2026-10-21T01:00:00Z'), 'Asia/Shanghai'), '2026-10-21T09:00')
  for (const [value, timezone] of [['2026-03-08T02:30', 'America/New_York'], ['2026-11-01T01:30', 'America/New_York'], ['2026-02-30T09:00', 'UTC'], ['bad', 'UTC']]) {
    assert.throws(() => scheduledInstant(value, timezone))
  }
})

test('homepage groups include each task exactly once and prioritize pending confirmation', () => {
  const base = { enabled: false, deleted: false, nextRunAt: null, plan: {}, updatedAt: 1, input: { scheduledAt: 100 } } as ScheduledDefinition
  const items = [
    { ...base, id: 'draft', plan: null, updatedAt: 20 }, { ...base, id: 'unconfirmed' },
    { ...base, id: 'enabled', enabled: true }, { ...base, id: 'paused', pausedAt: 10, updatedAt: 30 },
    { ...base, id: 'executing' }, { ...base, id: 'finished', updatedAt: 10 },
    { ...base, id: 'deleted', deleted: true, enabled: true },
  ]
  const runs = [
    { definitionId: 'executing', scheduledAt: 100, status: 'waiting_retry' },
    { definitionId: 'finished', scheduledAt: 100, status: 'failed' },
    { definitionId: 'paused', scheduledAt: 100, status: 'running' },
  ] as const
  const grouped = groupScheduledTasks(items, indexScheduledRuns(runs))
  const summary = (rows: typeof grouped.disabled) => rows.map(({ definition, status }) => [definition.id, definitionLabel(status)])
  assert.deepEqual(summary(grouped.disabled), [['unconfirmed', '待启用'], ['draft', '待生成计划'], ['paused', '已暂停']])
  assert.deepEqual(summary(grouped.enabled), [['enabled', '已启用'], ['executing', '等待重试']])
  assert.deepEqual(summary(grouped.history), [['finished', '已结束'], ['deleted', '已删除']])
})

test('rescheduling a single or recurring task does not classify it by old executions', () => {
  const base = { enabled: false, deleted: false, plan: {}, input: { scheduledAt: 200 } } as ScheduledDefinition
  const oldRun = { scheduledAt: 100, status: 'completed' } as const
  assert.deepEqual(scheduledTaskState(base, [oldRun]), { group: 'disabled', state: 'pending' })
  const recurring = { ...base, input: { ...base.input, recurrence: { frequency: 'daily' as const, interval: 1 } } }
  assert.deepEqual(scheduledTaskState(recurring, [oldRun]), { group: 'disabled', state: 'pending' })
  assert.deepEqual(scheduledTaskState(base, [{ scheduledAt: 200, status: 'missed' }]), { group: 'history', state: 'ended' })
})

test('recurrence labels distinguish one-off and recurring definitions', () => {
  const definition = { input: { scheduledAt: 1000 } } as ScheduledDefinition
  assert.equal(recurrenceLabel(definition), '仅执行一次')
  assert.equal(recurrenceLabel({ ...definition, input: { ...definition.input, recurrence: { frequency: 'daily', interval: 1 } } } as ScheduledDefinition), '每天执行')
  assert.equal(recurrenceLabel({ ...definition, input: { ...definition.input, recurrence: { frequency: 'weekly', interval: 2 } } } as ScheduledDefinition), '每 2 周执行')
})

const uncertain = { action: 'fail', outcomeUncertain: true, code: 'EXECUTION_UNCERTAIN', message: '结果未确认' } as const

test('uncertain failures and legacy review records are terminal and only offer inspection', () => {
  for (const status of ['failed', 'review'] as const) {
    const run = { status, error: uncertain }
    assert.deepEqual(scheduledRunPresentation(run), { label: '执行失败', tone: 'failed' })
    assert.deepEqual(runActions(run), ['inspect'])
  }
  assert.equal(definitionLabel({ group: 'enabled', state: 'executing', runStatus: 'review' }), '执行失败')
  assert.deepEqual(runActions({ status: 'blocked' }), ['inspect', 'check', 'cancel'])
  assert.deepEqual(runActions({ status: 'completed' }), ['inspect'])
  assert.deepEqual(runActions({ status: 'running' }), ['inspect', 'cancel'])
})

const task = { input: { scheduledAt: 200, permissions: { preset: 'workspace-edit' } }, revision: 3, enabled: false, deleted: false, plan: {}, pausedAt: null } as ScheduledDefinition
const menuOptions = { inHistory: false, now: 100, schedulerState: 'running' as const }

test('task list menu matches the definition state and keeps deletion last', () => {
  const actions = (definition: ScheduledDefinition, inHistory = false) => scheduledTaskActions(definition, [], { ...menuOptions, inHistory }).map(action => action.id)
  assert.deepEqual(actions({ ...task, plan: null }), ['run-now', 'edit', 'archive'])
  assert.deepEqual(actions({ ...task, enabled: true }), ['run-now', 'edit', 'pause', 'archive'])
  assert.deepEqual(actions({ ...task, pausedAt: 10 }), ['run-now', 'edit', 'resume', 'archive'])
  assert.deepEqual(actions(task, true), ['run-now', 'history', 'reschedule', 'archive'])
  assert.deepEqual(actions({ ...task, deleted: true }, true), ['history'])
})

test('run-now requires a confirmed plan but does not require a future trigger', () => {
  const runNow = (definition: ScheduledDefinition, runs: ScheduledOccurrence[] = [], schedulerState: 'running' | 'stopped' = 'running') =>
    scheduledTaskActions(definition, runs, { ...menuOptions, now: 300, schedulerState }).find(action => action.id === 'run-now')?.disabledReason
  assert.match(runNow(task) ?? '', /确认工作计划/)
  assert.match(runNow({ ...task, enabled: true, plan: null }) ?? '', /确认工作计划/)
  assert.equal(runNow({ ...task, pausedAt: 10 }), undefined)
  const previous = { status: 'completed', revision: task.revision, scheduledAt: 200 } as ScheduledOccurrence
  assert.equal(runNow(task, [previous]), undefined)
  assert.match(runNow(task, [{ ...previous, revision: 1 }]) ?? '', /确认工作计划/)
  assert.match(runNow({ ...task, enabled: true }, [], 'stopped') ?? '', /恢复调度器/)
})

test('only unfinished runs block mutations other than pausing future executions', () => {
  for (const status of ['running', 'waiting_approval', 'cancelling'] as const) {
    const runs = [{ status }] as ScheduledOccurrence[]
    const enabled = scheduledTaskActions({ ...task, enabled: true }, runs, menuOptions)
    assert.deepEqual(enabled.filter(action => !action.disabledReason).map(action => action.id), ['pause'])
    assert.ok(scheduledTaskActions({ ...task, pausedAt: 10 }, runs, menuOptions).every(action => action.disabledReason))
  }
  const done = [{ status: 'completed' }] as ScheduledOccurrence[]
  const failed = [{ status: 'failed', error: uncertain }, { status: 'review' }] as ScheduledOccurrence[]
  assert.ok(scheduledTaskActions({ ...task, enabled: true }, failed, menuOptions).every(action => !action.disabledReason))
  assert.ok(scheduledTaskActions({ ...task, enabled: true }, done, menuOptions).every(action => !action.disabledReason))
  assert.ok(scheduledTaskActions({ ...task, enabled: true }, done, { ...menuOptions, operation: 'save' }).every(action => action.disabledReason))
})

test('resume requires an existing plan and an unused future time for one-off tasks', () => {
  const paused = { ...task, pausedAt: 10 }
  const resumeAction = (definition: ScheduledDefinition, runs: ScheduledOccurrence[] = [], now = 100) => scheduledTaskActions(definition, runs, { ...menuOptions, now }).find(action => action.id === 'resume')
  assert.equal(resumeAction(paused)?.disabledReason, undefined)
  assert.match(resumeAction(paused, [], 200)?.disabledReason ?? '', /未来/)
  assert.match(resumeAction(paused, [{ status: 'completed', scheduledAt: 200 }] as ScheduledOccurrence[])?.disabledReason ?? '', /未来/)
  assert.match(resumeAction({ ...paused, plan: null })?.disabledReason ?? '', /工作计划/)
  const recurring = { ...paused, input: { ...paused.input, recurrence: { frequency: 'daily' as const, interval: 1 } } }
  assert.equal(resumeAction(recurring, [], 200)?.disabledReason, undefined)
})
