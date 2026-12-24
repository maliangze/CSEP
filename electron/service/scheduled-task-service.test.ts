import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import type { ArrangementWorkPlan, ScheduledSnapshot, ScheduleInput, EmployeeWorkPlan, ScheduledOccurrence } from '../../src/shared/scheduled-tasks'
import { ScheduledTaskService } from './scheduled-task-service'
import { ScheduledTaskStore, type ScheduledRepository } from '../data/scheduled-task-store'
import type { ScheduledServiceOptions } from './scheduled-task-service'
import { BeforeScheduledAdmissionError, type ScheduledRunnerPort } from './scheduled-dispatcher'
import { setLogSink, type LogRecord } from '../common/logger'
import { toEnvelope } from '../errors/error-mapper'
import { AppError } from '../errors/app-error'
import { planInputKey } from '../domain/scheduled-task'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bindConversationScheduleManagement } from '../runtime/conversation-schedule-management'
import { DELETE_SCHEDULED_TASK_TOOL, RUN_SCHEDULED_TASK_NOW_TOOL, UPDATE_SCHEDULED_TASK_TOOL, type ScheduleManagementApproval } from '../../src/shared/scheduled-management'
import { scheduledRetryMessages } from '../../src/shared/scheduled-task-state'
import { defaultScheduledPermissions } from '../../src/shared/scheduled-tasks'
import type { ScheduledFollowup, ScheduledOutputRequirement } from '../../src/shared/scheduled-output-requirements'
import { scheduledEffectsAuthorized } from './scheduled-operations'
import type { ScheduledConnectorCatalog } from '../../src/shared/scheduled-tasks'

const input: ScheduleInput = { name: 'Report', goal: 'Produce report', subscriptionId: 'sub', modelId: 'model', workDir: 'D:/reports', scheduledAt: 2000, timezone: 'Asia/Shanghai', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } }
const plan: EmployeeWorkPlan = { status: 'ready', objective: 'Report', instruction: 'Produce report', expectedOutput: 'File', deliverables: [{ id: 'file', name: 'Report', format: 'md', path: 'report.md', contentOutline: ['Summary'], acceptanceCriteria: ['Sources'] }] }

const timeRequest = { requestId: 'de60b42c-7871-4ff3-a618-aebf2e51c94a', subscriptionId: 'sub', modelId: 'model', timezone: 'UTC', description: 'Every day at 9' }

test('an old PNG-only plan cannot be re-enabled or reused for an explicit client image task', async t => {
  const image = { ...plan.deliverables[0]!, id: 'cover', format: 'png', path: 'cover.png' }
  const legacy: EmployeeWorkPlan = { ...plan, deliverables: [image] }
  const valid: EmployeeWorkPlan = { ...legacy, deliverables: [{ ...image, artifact: { kind: 'image', source: 'media-output', operation: 'generate' } }],
    mediaRequirements: [{ id: image.id, kind: 'image', operation: 'generate', specRevision: 1, requiredSpec: { outputFormat: 'image/png', count: 1 } }] }
  let candidate = legacy, calls = 0
  const h = harness({}, { authorizeModel: async () => ({ subscriptionId: 'sub' }), planner: async () => { calls++; return candidate } })
  t.after(() => h.service.stop())
  const { subscriptionId: _subscriptionId, ...base } = input
  const created = await h.service.create('client-image', { ...base, mode: 'general' })
  const legacyInput = { ...created.input, goal: '实际调用客户端生图工具生成一张封面。' }
  Object.assign(h.data.definitions[0]!, { input: legacyInput, plan: legacy, planInputKey: planInputKey(legacyInput) })
  await assert.rejects(h.service.confirm(created.id, created.revision), /缺少客户端生图交付物/)
  await assert.rejects(h.service.plan(created.id, created.revision), /不能作为普通 PNG 交付/)
  assert.equal(h.data.definitions[0]!.revision, created.revision)
  candidate = valid
  const repaired = await h.service.plan(created.id, created.revision)
  assert.deepEqual(repaired.plan, valid)
  assert.equal((await h.service.plan(repaired.id, repaired.revision)).revision, repaired.revision)
  assert.equal(calls, 2)
  await h.service.confirm(repaired.id, repaired.revision)
  assert.equal(h.data.definitions[0]!.enabled, true)
  assert.equal(h.starts, 0)
})

test('structured image delivery rejects missing, ordinary PNG, and substituted outputs and reuses a valid plan on time-only edits', async t => {
  const operations = ['edit', 'generate', 'generate', 'generate'] as const
  const images = operations.map((operation, index) => ({ ...plan.deliverables[0]!, id: `image-${index}`, format: 'png', path: `image-${index}.png`,
    artifact: { kind: 'image' as const, source: 'media-output' as const, operation } }))
  const requirements = images.map(({ id, artifact }) => ({ id, kind: 'image' as const, operation: artifact.operation, specRevision: 1,
    requiredSpec: { outputFormat: 'image/png' as const, count: 1 } }))
  const documents = [...plan.deliverables, { ...plan.deliverables[0]!, id: 'summary', path: 'summary.md' }]
  const complete = { ...plan, deliverables: [...documents, ...images], mediaRequirements: requirements }
  const wrongOperation: EmployeeWorkPlan = { ...complete,
    deliverables: [...documents, ...images.map(image => ({ ...image, artifact: { ...image.artifact, operation: 'generate' as const } }))],
    mediaRequirements: requirements.map(requirement => ({ ...requirement, operation: 'generate' })),
  }
  let candidate: EmployeeWorkPlan = complete, calls = 0
  const h = harness({}, { planner: async () => { calls++; return candidate } })
  t.after(() => h.service.stop())
  const created = await h.service.create('structured-images', { ...input, clientImages: { generate: 3, edit: 1 } })
  for (const invalid of [
    { ...plan, deliverables: documents },
    { ...plan, deliverables: [...documents, ...images.map(({ artifact: _artifact, ...image }) => image)] },
    { ...complete, deliverables: complete.deliverables.slice(0, -1), mediaRequirements: requirements.slice(0, -1) },
    wrongOperation,
  ]) {
    candidate = invalid
    await assert.rejects(h.service.plan(created.id, created.revision), /要求生成 3 张、参考图编辑 1 张/)
    assert.equal(h.data.definitions[0]!.plan, null)
    assert.equal(h.data.definitions[0]!.enabled, false)
  }
  Object.assign(h.data.definitions[0]!, { plan: wrongOperation, planInputKey: planInputKey(created.input) })
  await assert.rejects(h.service.confirm(created.id, created.revision), /当前计划登记生成 4 张、编辑 0 张/)
  candidate = complete
  const planned = await h.service.plan(created.id, created.revision)
  assert.equal(calls, 5)
  const { clientImages: _clientImages, ...timeEdit } = planned.input
  const edited = await h.service.edit(planned.id, planned.revision, { ...timeEdit, scheduledAt: 3000 })
  assert.deepEqual(edited.input.clientImages, { generate: 3, edit: 1 })
  const reused = await h.service.plan(edited.id, edited.revision)
  assert.equal(reused.revision, edited.revision)
  assert.equal(calls, 5)
  const enabled = await h.service.confirm(reused.id, reused.revision)
  const retimed = await h.service.updateConversationSchedule(enabled.id, enabled.revision,
    { timing: { scheduledAt: 4000, recurrence: { frequency: 'once', interval: 1 } } }, () => {})
  assert.equal(retimed.enabled, true)
  assert.equal(retimed.plan?.kind === 'arrangement' ? 0 : retimed.plan?.deliverables.length, 6)
  assert.equal(calls, 5)
  assert.equal(h.starts, 0)
  assert.ok(retimed.input.mode !== 'empty-text')
  const changed = await h.service.edit(retimed.id, retimed.revision, { ...retimed.input, clientImages: { generate: 2, edit: 1 } })
  assert.equal(changed.plan, null)
  assert.equal(changed.enabled, false)
})

test('retires stored local schedules without discarding records or blocking ordinary schedules', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-retired-schedule-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const scope = { memberId: 'm', enterpriseId: 'e' }
  const store = new ScheduledTaskStore(root)
  const { subscriptionId: _subscription, modelId: _model, actions: _actions, clientImages: _clientImages, ...base } = input
  const legacy: ScheduleInput = { ...base, workDir: root, mode: 'empty-text', emptyText: { naming: 'fixed', filename: 'empty.txt' },
    permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } }
  const admitted: string[] = []
  const h = harness({ async prepare(run) { admitted.push(run.definitionId) } }, { repository: store })
  t.after(() => h.service.stop())
  const normal = await h.service.create('normal', { ...input, workDir: root })
  const planned = await h.service.plan(normal.id, normal.revision)
  await h.service.confirm(planned.id, planned.revision)
  await store.update(scope, data => {
    data.definitions.push({ id: 'legacy', revision: 1, enabled: true, deleted: false, nextRunAt: 3000,
      input: legacy, plan, planInputKey: null, createdAt: 1000, updatedAt: 1000 })
    const run = { definitionId: 'legacy', revision: 1, scheduledAt: 1500, input: legacy, plan,
      firstEligibleAt: 1500, startDeadline: 4000, startedAt: null, finishedAt: null, nextRetryAt: null, error: null, attempts: [], stopReason: null }
    data.occurrences.push({ ...run, id: 'old-pending', taskId: 'old-pending-task', status: 'pending' },
      { ...run, id: 'old-complete', taskId: 'old-complete-task', scheduledAt: 1200, startedAt: 1200, finishedAt: 1300, status: 'completed' })
  })
  await assert.rejects(h.service.create('legacy-new', legacy), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(h.service.edit('legacy', 1, legacy), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(h.service.plan('legacy', 1), { code: 'INVALID_STATE' })
  await assert.rejects(h.service.confirm('legacy', 1), { code: 'INVALID_STATE' })
  h.advance(2000)
  await h.service.scan()
  const snapshot = await store.read(scope)
  const retired = snapshot.definitions.find(item => item.id === 'legacy')!
  assert.equal(retired.enabled, false)
  assert.equal(retired.nextRunAt, null)
  assert.deepEqual(retired.input, legacy)
  assert.equal(snapshot.occurrences.find(run => run.id === 'old-complete')?.status, 'completed')
  assert.equal(snapshot.occurrences.find(run => run.id === 'old-pending')?.status, 'cancelled')
  assert.equal(snapshot.occurrences.find(run => run.id === 'old-pending')?.error?.code, 'SCHEDULED_EXECUTION_RETIRED')
  assert.deepEqual(admitted, [normal.id])
  h.advance(3000)
  await h.service.scan()
  assert.equal((await store.read(scope)).occurrences.filter(run => run.definitionId === 'legacy').length, 2)
  const updated = await h.service.edit(retired.id, retired.revision, { ...base, mode: 'general', modelId: 'model', workDir: root, scheduledAt: 4000 })
  assert.equal(updated.id, retired.id)
  assert.equal(updated.input.mode, 'general')
  assert.equal(updated.enabled, false)
})

test('update recovery requires exactly one stop of a running scheduler and rechecks after creation recovery', async t => {
  let memberId = 'member'
  const { service } = harness({}, { scope: { currentScope: () => ({ memberId, enterpriseId: 'enterprise' }) } })
  t.after(() => service.stop())
  let recoveries = 0
  const recover = async () => { recoveries++ }
  const disabled = service.captureUpdateRecovery()
  service.stop(); await disabled(recover)
  assert.equal(recoveries, 0)
  await service.resume()
  const restore = service.captureUpdateRecovery()
  service.stop(); await restore(recover); await restore(recover)
  assert.equal(recoveries, 1)
  assert.equal((await service.list()).schedulerState, 'running')
  const stale = service.captureUpdateRecovery()
  service.stop(); service.stop(); await stale(recover)
  assert.equal(recoveries, 1)
  await service.resume()
  const interrupted = service.captureUpdateRecovery()
  service.stop(); await interrupted(async () => service.stop())
  assert.equal((await service.list()).schedulerState, 'stopped')
  await service.resume()
  const switched = service.captureUpdateRecovery()
  service.stop(); memberId = 'other'; await switched(recover)
  assert.equal(recoveries, 1)
  assert.equal((await service.list()).schedulerState, 'stopped')
})

test('stopping during scheduler recovery cannot restart its timer', async () => {
  let release!: (data: ScheduledSnapshot) => void
  let recovering = true
  const service = new ScheduledTaskService({
    repository: { read: () => recovering ? new Promise(resolve => { release = resolve }) : Promise.resolve({ definitions: [], occurrences: [] }), update: async () => { throw new Error('unused') } },
    scope: { currentScope: () => ({ memberId: 'm', enterpriseId: 'e' }) }, employee: async () => ({}), planner: async () => plan,
    runner: { async prepare() {}, async launch() { assert.fail('must not launch after stop') }, async inspect() { return { state: 'missing' } }, async cancel() {} },
  })
  try {
    const pending = service.resume()
    const rejection = assert.rejects(pending, { code: 'AUTH_REQUIRED' })
    for (let i = 0; !release && i < 20; i++) await new Promise(resolve => setImmediate(resolve))
    assert.ok(release)
    service.stop(); recovering = false; release({ definitions: [], occurrences: [] })
    await rejection
    assert.equal((await service.list()).schedulerState, 'stopped')
  } finally { service.stop() }
})

test('time interpretation authorizes before model access and never persists or starts work', async () => {
  let calls = 0
  const h = harness({}, { timeInterpreter: async () => { calls++; return { status: 'ready', expression: '0 9 * * *' } } })
  try {
    assert.deepEqual(await h.service.interpretTime(timeRequest), { status: 'ready', expression: '0 9 * * *' })
    assert.equal(calls, 1)
    assert.deepEqual(h.data, { definitions: [], occurrences: [] })
    assert.equal(h.starts, 0)
  } finally { h.service.stop() }
  const denied = harness({}, { employee: async () => { throw { code: 'PERMISSION_DENIED' } }, timeInterpreter: async () => { calls++; return { status: 'ready', expression: '0 9 * * *' } } })
  try {
    await assert.rejects(denied.service.interpretTime(timeRequest), { code: 'PERMISSION_DENIED' })
    assert.equal(calls, 1)
  } finally { denied.service.stop() }
})

test('time interpretation is bounded and discards results after logout', async () => {
  let scope: { memberId: string; enterpriseId: string } | null = { memberId: 'm', enterpriseId: 'e' }
  let finish!: () => void
  const h = harness({}, { scope: { currentScope: () => scope }, timeInterpreter: (_input, signal) => new Promise(resolve => {
    finish = () => { assert.equal(signal.aborted, true); resolve({ status: 'ready', expression: '0 9 * * *' }) }
  }) })
  const pending = h.service.interpretTime(timeRequest)
  for (let i = 0; !finish && i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  assert.ok(finish)
  await assert.rejects(h.service.interpretTime(timeRequest), { code: 'CONFLICT' })
  scope = null
  h.service.stop()
  finish()
  await assert.rejects(pending, { code: 'AUTH_REQUIRED' })
  assert.deepEqual(h.data, { definitions: [], occurrences: [] })
})

test('time interpretation rejects empty authorization results before calling the model', async () => {
  for (const employee of [null, undefined, false]) {
    const h = harness({}, { employee: async () => employee, timeInterpreter: async () => { assert.fail('authorization must precede model access') } })
    try { await assert.rejects(h.service.interpretTime(timeRequest), { code: 'EMPLOYEE_UNAVAILABLE' }) }
    finally { h.service.stop() }
  }
})
test('list cannot disclose a snapshot after the signed-in scope changes', async () => {
  let scope: { memberId: string; enterpriseId: string } | null = { memberId: 'first', enterpriseId: 'e' }
  let resolve!: (value: ScheduledSnapshot) => void
  const service = new ScheduledTaskService({
    repository: { read: () => new Promise(done => { resolve = done }), update: async () => { throw new Error('unused') } },
    scope: { currentScope: () => scope }, employee: async () => ({}), planner: async () => plan,
    runner: { async prepare() {}, async launch() {}, async inspect() { return { state: 'missing' } }, async cancel() {} },
  })
  const pending = service.list()
  scope = { memberId: 'second', enterpriseId: 'e' }
  resolve({ definitions: [], occurrences: [] })
  await assert.rejects(pending, { code: 'AUTH_REQUIRED' })
  service.stop()
})
function harness(overrides: Partial<ScheduledRunnerPort> = {}, serviceOverrides: Partial<ScheduledServiceOptions> = {}) {
  let data: ScheduledSnapshot = { definitions: [], occurrences: [] }
  let now = 1000
  let starts = 0
  let plans = 0
  const scope = { memberId: 'm', enterpriseId: 'e' }
  const repo: ScheduledRepository = { async read() { return structuredClone(data) }, async update(_scope, change) {
    const next = structuredClone(data); const result = change(next); data = next; return structuredClone(result)
  } }
  const service = new ScheduledTaskService({ repository: repo, scope: { currentScope: () => scope }, now: () => now,
    planner: async () => { plans++; return plan }, employee: async () => ({ name: 'Researcher' }),
    runner: { async prepare() {}, async launch() { starts++ }, async inspect() { return { state: 'running' as const } }, async cancel() {}, ...overrides },
    ...serviceOverrides,
  })
  return { service, repository: repo, get data() { return data }, get starts() { return starts }, get plans() { return plans }, advance(value: number) { now = value } }
}

test('editing the body keeps existing website access without granting a replacement origin', async t => {
  const h = harness()
  t.after(() => h.service.stop())
  const browserSources = ['https://merchant.example.org/reports']
  const original = await h.service.create('website', { ...input, browserSources })
  const edited = await h.service.edit(original.id, original.revision, { ...input, goal: 'Produce an Excel report' })
  assert.deepEqual(edited.input.browserSources, browserSources)
  const revised = await h.service.updateConversationSchedule(edited.id, edited.revision,
    { goal: 'Summarize https://merchant.example.org/orders' }, () => {})
  assert.deepEqual(revised.input.browserSources, browserSources)
  const replaced = await h.service.edit(revised.id, revised.revision, { ...revised.input, goal: 'Visit https://other.example.net/' })
  assert.equal(replaced.input.browserSources, undefined)
})

test('native policy is assigned only to new candidate two-tier definitions and is not restored for legacy tasks', async t => {
  const legacy = harness()
  const candidate = harness({}, { nativeScriptsForNewDefinitions: async () => 'windows-v1' })
  t.after(() => { legacy.service.stop(); candidate.service.stop() })
  const existing = await legacy.service.create('existing', input)
  candidate.data.definitions.push(existing)
  assert.equal((await candidate.service.create('existing', input)).nativeScriptPolicy, undefined)
  assert.equal((await candidate.service.edit(existing.id, existing.revision, { ...input, scheduledAt: 3000 })).nativeScriptPolicy, undefined)

  const fullLocal: ScheduleInput = { ...input, permissions: defaultScheduledPermissions }
  assert.equal((await candidate.service.create('initial-full-local', fullLocal)).nativeScriptPolicy, 'windows-v1')
  const created = await candidate.service.create('new-workspace', input)
  assert.equal(created.nativeScriptPolicy, 'windows-v1')
  const retimed = await candidate.service.edit(created.id, created.revision, { ...input, scheduledAt: 4000 })
  assert.equal(retimed.nativeScriptPolicy, 'windows-v1')
  const changed = await candidate.service.edit(retimed.id, retimed.revision, fullLocal)
  assert.equal(changed.nativeScriptPolicy, undefined)
  const unauthorizedFullLocal: ScheduleInput = { ...input, permissions: { preset: 'full-local', approvalMode: 'confirm-each' } }
  const unauthorized = await candidate.service.edit(changed.id, changed.revision, unauthorizedFullLocal)
  assert.equal(unauthorized.nativeScriptPolicy, undefined)
  assert.equal((await candidate.service.edit(unauthorized.id, unauthorized.revision, input)).nativeScriptPolicy, undefined)
  assert.equal((await candidate.service.create('unauthorized-full-local', unauthorizedFullLocal)).nativeScriptPolicy, undefined)
})

test('retry cannot inherit expanded direct access from a later confirmed definition', async t => {
  const h = harness({ async inspect() { return { state: 'failed' } } }, { nativeScriptsForNewDefinitions: async () => 'windows-v1' })
  t.after(() => h.service.stop())
  await enable(h, 'workspace-before-direct')
  await h.service.scan()
  await h.service.scan()
  const source = h.data.occurrences[0]!
  assert.equal(source.status, 'failed')
  const current = h.data.definitions[0]!
  const edited = await h.service.edit(current.id, current.revision, { ...input, scheduledAt: 5000, permissions: defaultScheduledPermissions })
  const planned = await h.service.plan(edited.id, edited.revision)
  const enabled = await h.service.confirm(planned.id, planned.revision)
  assert.equal(enabled.nativeScriptPolicy, undefined)
  await h.service.resume()
  await assert.rejects(h.service.retryFailedRun(source.id), { code: 'INVALID_STATE', message: scheduledRetryMessages.retryAccessExpanded })
  assert.deepEqual(h.data.occurrences, [source])
})

test('retry does not acquire new native rights or restore a revoked grant', async t => {
  for (const missing of ['source', 'definition', 'read-only']) {
    const h = harness({ async inspect() { return { state: 'failed' } } }, { nativeScriptsForNewDefinitions: async () => 'windows-v1' })
    t.after(() => h.service.stop())
    await enable(h, missing)
    await h.service.scan()
    await h.service.scan()
    const source = h.data.occurrences[0]!
    const definition = h.data.definitions[0]!
    if (missing === 'definition') delete definition.nativeScriptPolicy
    else delete source.nativeScriptPolicy
    if (missing === 'read-only') source.input.permissions = { preset: 'read-only', approvalMode: 'confirm-each' }
    definition.revision++
    definition.pausedAt = 2000
    await h.service.resume()
    if (missing === 'read-only') {
      await assert.rejects(h.service.retryFailedRun(source.id), { message: scheduledRetryMessages.retryAccessExpanded })
      assert.equal(h.data.occurrences.length, 1)
    } else {
      const retry = await h.service.retryFailedRun(source.id)
      const run = h.data.occurrences.find(item => item.id === retry)
      assert.ok(run)
      assert.equal(run.nativeScriptPolicy, undefined)
    }
  }
})

for (const permissions of [input.permissions, defaultScheduledPermissions]) {
  test(`candidate scheduling preserves ${permissions.preset} through a time-only edit and dispatch`, async t => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'csep-scheduled-tier-')))
    const repository = new ScheduledTaskStore(folder)
    const scope = { memberId: 'm', enterpriseId: 'e' }
    const admitted: ScheduledOccurrence[] = []
    const h = harness({ async launch(run) { admitted.push(run) } }, { repository, nativeScriptsForNewDefinitions: async () => 'windows-v1' })
    t.after(async () => { h.service.stop(); await rm(folder, { recursive: true, force: true }) })
    const draft = await h.service.create('retime', { ...input, workDir: folder, permissions })
    const edited = await h.service.edit(draft.id, draft.revision, { ...draft.input, scheduledAt: 3000 })
    assert.deepEqual(edited.input.permissions, permissions)
    const planned = await h.service.plan(edited.id, edited.revision)
    const enabled = await h.service.confirm(planned.id, planned.revision)
    h.advance(3000)
    await h.service.scan()
    const reloaded = await new ScheduledTaskStore(folder).read(scope)
    assert.deepEqual(reloaded.definitions[0]?.input.permissions, permissions)
    assert.equal(reloaded.occurrences.length, 1)
    const [run] = reloaded.occurrences
    assert.equal(run?.definitionId, enabled.id)
    assert.equal(run?.revision, enabled.revision)
    assert.equal(run?.scheduledAt, 3000)
    assert.equal(run?.nativeScriptPolicy, 'windows-v1')
    assert.deepEqual(run?.input.permissions, permissions)
    assert.deepEqual(admitted.map(item => [item.id, item.input.permissions]), [[run?.id, permissions]])
  })
}

test('macOS native scheduling grants staged workspace access only, without upgrading old definitions', async t => {
  const h = harness({}, { nativeScriptsForNewDefinitions: async () => 'mac-staged-v1' })
  t.after(() => h.service.stop())
  const full = { ...input, permissions: defaultScheduledPermissions }
  const ignored = await h.service.create('mac-full-local', full)
  assert.equal(ignored.nativeScriptPolicy, undefined)
  const saved = await h.service.create('mac-staged', input)
  assert.equal(saved.nativeScriptPolicy, 'mac-staged-v1')
  const retimed = await h.service.edit(saved.id, saved.revision, { ...input, scheduledAt: 3000 })
  assert.equal(retimed.nativeScriptPolicy, 'mac-staged-v1')
  const revoked = await h.service.edit(retimed.id, retimed.revision, full)
  assert.equal(revoked.nativeScriptPolicy, undefined)
  assert.equal((await h.service.edit(ignored.id, ignored.revision, input)).nativeScriptPolicy, undefined)
  assert.equal((await h.service.edit(revoked.id, revoked.revision, input)).nativeScriptPolicy, undefined)
})

test('macOS direct schedules require separate unattended authorization and do not regain it after narrowing', async t => {
  const h = harness({}, { nativeScriptsForNewDefinitions: async () => 'mac-direct-v1' })
  t.after(() => h.service.stop())
  const full = { ...input, permissions: defaultScheduledPermissions }
  assert.equal((await h.service.create('workspace-only', input)).nativeScriptPolicy, undefined)
  assert.equal((await h.service.create('unconfirmed-direct', { ...input, permissions: { preset: 'full-local', approvalMode: 'confirm-each' } })).nativeScriptPolicy, undefined)
  const saved = await h.service.create('mac-direct', full)
  assert.equal(saved.nativeScriptPolicy, 'mac-direct-v1')
  const retimed = await h.service.edit(saved.id, saved.revision, { ...full, scheduledAt: 3000 })
  assert.equal(retimed.nativeScriptPolicy, 'mac-direct-v1')
  const narrowed = await h.service.edit(saved.id, retimed.revision, input)
  assert.equal(narrowed.nativeScriptPolicy, undefined)
  assert.equal((await h.service.edit(saved.id, narrowed.revision, full)).nativeScriptPolicy, undefined)
})

for (const policy of [undefined, 'windows-v1', 'mac-staged-v1', 'mac-direct-v1'] as const) {
  test(`scheduled policy snapshot survives reload and manual retry (${policy ?? 'legacy'})`, async t => {
    const folder = await mkdtemp(join(tmpdir(), 'csep-scheduled-policy-'))
    const repository = new ScheduledTaskStore(folder)
    const scope = { memberId: 'm', enterpriseId: 'e' }
    const h = harness({ async inspect() { return { state: 'failed' } } }, { repository, nativeScriptsForNewDefinitions: async () => policy })
    t.after(async () => { h.service.stop(); await rm(folder, { recursive: true, force: true }) })
    await enable(h, 'snapshot', { ...input, workDir: folder, ...(policy === 'mac-direct-v1' ? { permissions: defaultScheduledPermissions } : {}) })
    await h.service.scan()
    await h.service.scan()
    const reloaded = await new ScheduledTaskStore(folder).read(scope)
    assert.equal(reloaded.definitions[0]?.nativeScriptPolicy, policy)
    const source = reloaded.occurrences[0]!
    assert.equal(source.status, 'failed')
    assert.equal(source.nativeScriptPolicy, policy)
    await h.service.resume()
    const retryId = await h.service.retryFailedRun(source.id)
    const retry = (await repository.read(scope)).occurrences.find(item => item.id === retryId)
    assert.ok(retry)
    assert.equal(retry.nativeScriptPolicy, policy)
    assert.notEqual(retry.taskId, source.taskId)
  })
}

test('optional assessment items are planned once, carried to the run and never gate completion', async t => {
  const goal = 'Produce report and send it to a@example.com; send a different file to b@example.com'
  const candidates: EmployeeWorkPlan['assessmentItems'] = [
    { kind: 'file', title: 'Report', source: 'Produce report', deliverableId: 'file' },
    { kind: 'file', title: 'Invalid file', source: 'Produce report', deliverableId: 'missing' },
    { kind: 'external', title: 'Send', source: 'send it to a@example.com', target: 'a@example.com', includesFile: true, attachment: { deliverableId: 'file' } },
    { kind: 'external', title: 'Invented scope', source: 'send it to a@example.com', target: 'b@example.com' },
    { kind: 'external', title: 'Invalid attachment', source: 'send a different file to b@example.com', target: 'b@example.com',
      includesFile: true, attachment: { deliverableId: 'missing' } },
  ]
  let planningCalls = 0
  const h = harness({ async inspect() { return { state: 'completed' } } }, {
    planner: async () => ({ ...plan, assessmentItems: ++planningCalls === 1 ? candidates : [] }),
  })
  t.after(() => h.service.stop())
  const created = await h.service.create('advisory-assessment', { ...input, goal })
  const planned = await h.service.plan(created.id, created.revision)
  assert.deepEqual(planned.plan?.assessmentItems, [candidates[0], candidates[2]])
  await h.service.confirm(planned.id, planned.revision)
  const other = await h.service.create('invalid-assessment', { ...input, scheduledAt: 3000 })
  const fallback = await h.service.plan(other.id, other.revision)
  assert.deepEqual(fallback.plan, plan)
  h.advance(2000)
  await h.service.scan()
  await h.service.scan()
  const run = h.data.occurrences[0]
  assert.deepEqual(run.plan.assessmentItems, planned.plan?.assessmentItems)
  assert.equal(run.status, 'completed')
  assert.equal(run.error, null)
  assert.equal(h.starts, 1)
  assert.equal(planningCalls, 2)
})

test('conversation can query, change time, enable, and pause the same definition', async t => {
  const h = harness()
  t.after(() => h.service.stop())
  const created = await h.service.create('conversation-lifecycle', input)
  const id = created.id
  const target = { id }
  const planned = await h.service.plan(id, created.revision)
  const labels: string[] = []
  const manage = bindConversationScheduleManagement({ service: h.service, signal: new AbortController().signal, now: () => 1000,
    isCurrent: () => true, conversationIds: async () => new Set([id]), approve: async () => true,
    approveAction: async (_tool, data) => { labels.push(data.label); return true } })
  assert.equal((await manage({ tool: 'query_scheduled_tasks', input: { view: 'task', target: { fromConversation: true } } })).status, 'ok')
  assert.deepEqual(labels, [])
  const update = await manage({ tool: UPDATE_SCHEDULED_TASK_TOOL, input: { target, expectedRevision: planned.revision,
    time: { kind: 'once', localDateTime: '2026-11-26T13:24' } } })
  assert.equal(update.status, 'updated')
  assert.equal(update.enabled, false)
  const confirmed = await manage({ tool: 'enable_scheduled_task', input: { target } })
  assert.equal(confirmed.status, 'applied')
  assert.deepEqual(h.data.definitions.map(item => [item.id, item.enabled, item.nextRunAt]), [[id, true, Date.parse('2026-11-26T05:24:00Z')]])
  assert.equal((await manage({ tool: 'enable_scheduled_task', input: { target } })).status, 'unchanged')
  assert.equal((await manage({ tool: 'pause_scheduled_task', input: { target } })).status, 'applied')
  assert.equal(h.data.definitions[0]?.enabled, false)
  assert.equal(h.data.definitions[0]?.nextRunAt, null)
  assert.deepEqual(labels, ['启用任务', '暂停任务'])
  assert.equal(h.starts, 0)
})

test('conversation enable rejects missing plans, past times, ambiguous names and stale approvals', async t => {
  const h = harness()
  t.after(() => h.service.stop())
  const task = await h.service.create('revision', input)
  const target = { id: task.id }
  let approvals = 0
  let accept = false
  const manage = bindConversationScheduleManagement({ service: h.service, signal: new AbortController().signal, now: () => now,
    isCurrent: () => true, conversationIds: async () => new Set(), approve: async () => true,
    approveAction: async () => { approvals++; if (accept) await h.service.pause(task.id, h.data.definitions[0]!.revision); return accept } })
  let now = 1000
  const enableTask = () => manage({ tool: 'enable_scheduled_task', input: { target } })
  assert.equal((await enableTask()).status, 'needs_input')
  await h.service.plan(task.id, task.revision)
  await h.service.create('same-name', input)
  assert.equal((await manage({ tool: 'enable_scheduled_task', input: { target: { title: input.name } } })).status, 'needs_input')
  now = 2500
  assert.equal((await enableTask()).status, 'needs_input')
  assert.equal(approvals, 0)
  now = 1000
  assert.equal((await enableTask()).status, 'cancelled')
  accept = true
  assert.equal((await enableTask()).status, 'failed')
  assert.equal(approvals, 2)
  assert.equal(h.data.definitions[0]?.enabled, false)
})

test('schedule query paginates safe data and read-only sessions cannot write', async t => {
  const h = harness()
  t.after(() => h.service.stop())
  const task = await h.service.create('private', { ...input, goal: 'Bearer sensitive-fixture\nProduce report' })
  await h.service.create('public', { ...input, name: 'Daily' })
  const manage = bindConversationScheduleManagement({ service: h.service, signal: new AbortController().signal, readOnly: true,
    isCurrent: () => true, conversationIds: async () => new Set(), approve: async () => assert.fail('no write approvals') })
  const page = await manage({ tool: 'query_scheduled_tasks', input: { view: 'tasks', limit: 1 } })
  assert.equal(page.status, 'ok')
  assert.match(JSON.stringify(page), /"nextOffset":1/)
  const detail = await manage({ tool: 'query_scheduled_tasks', input: { view: 'task', target: { id: task.id }, includeGoal: true } })
  assert.equal(detail.status, 'ok')
  assert.doesNotMatch(JSON.stringify(detail), /sensitive-fixture|D:\/reports|permissions|planInputKey/)
  assert.equal((await manage({ tool: DELETE_SCHEDULED_TASK_TOOL, input: { target: { id: task.id } } })).status, 'failed')
})

test('schedule queries separate execution from recorded operations without exposing private data or changing history', async t => {
  const h = harness()
  t.after(() => h.service.stop())
  const task = await h.service.create('original', input)
  const planned = await h.service.plan(task.id, task.revision)
  await h.service.confirm(planned.id, planned.revision)
  h.advance(input.scheduledAt)
  await h.service.scan()
  const run = h.data.occurrences[0]!
  run.status = 'completed'
  run.error = null
  const manage = bindConversationScheduleManagement({ service: h.service, signal: new AbortController().signal, readOnly: true,
    isCurrent: () => true, conversationIds: async () => new Set(), approve: async () => assert.fail('no approvals') })
  const query = async () => {
    const result = await manage({ tool: 'query_scheduled_tasks', input: { view: 'run', runId: run.id } })
    assert.equal(result.status, 'ok')
    return result.data as { status: string; issue: unknown; operationMeaning: string; operationCounts: object; sendProblems: string[]; operations: object[] }
  }
  assert.deepEqual((await query()).operationCounts, {})
  const target = 'private@example.org'
  run.operations = [
    { key: 'a'.repeat(64), tool: 'qqmail_execute', status: 'failed', target, reason: 'platform-rejected', replayKey: 'b'.repeat(64) },
    { key: 'c'.repeat(64), tool: 'wechat_send', status: 'succeeded', delivery: { action: 'sensitive', target, confirmation: 'submitted' } },
    { key: 'd'.repeat(64), tool: 'dingtalk_execute', dingTalkAction: 'chat +dm', status: 'unknown', reason: 'submission-uncertain' },
    { key: 'e'.repeat(64), tool: 'mail_assistant_execute', status: 'failed', reason: 'receipt-unverified' },
    { key: 'f'.repeat(64), tool: 'sensitive', status: 'succeeded', receipt: 'private receipt', delivery: { action: 'write', target, confirmation: 'confirmed' } },
    { key: '0'.repeat(64), tool: 'wechat_send', status: 'submitting' },
    { key: '1'.repeat(64), tool: 'dingtalk_execute', status: 'failed', impact: 'auxiliary' },
  ]
  const before = structuredClone(run)
  const detail = await query()
  assert.equal(detail.status, 'completed')
  assert.equal(detail.issue, null)
  assert.match(detail.operationMeaning, /不代表收件人已收到/)
  assert.deepEqual(detail.operationCounts, { failed: 1, submitted: 1, unknown: 3, confirmed: 1 })
  assert.deepEqual(detail.sendProblems, ['QQ 邮件发送失败'])
  assert.deepEqual(detail.operations[0], { position: 1, name: 'QQ 邮件', outcome: 'failed', reason: 'platform-rejected' })
  assert.deepEqual(detail.operations[2], { position: 3, name: '钉钉 · 发送单聊消息', outcome: 'unknown', reason: 'submission-uncertain' })
  assert.doesNotMatch(JSON.stringify(detail), /private|sensitive|example\.org|a{64}|b{64}|replayKey/)
  const history = await manage({ tool: 'query_scheduled_tasks', input: { view: 'runs', target: { id: task.id } } })
  assert.equal(history.status, 'ok')
  const summary = (history.data as { items: typeof detail[] }).items[0]!
  assert.deepEqual(summary.operationCounts, detail.operationCounts)
  assert.deepEqual(summary.sendProblems, detail.sendProblems)
  assert.equal(summary.operations, undefined)
  assert.deepEqual(run, before)
})

test('schedule query uses sidebar groups across rescheduling, retry and deletion', async t => {
  const h = harness()
  t.after(() => h.service.stop())
  const original = await h.service.create('original', input)
  const planned = await h.service.plan(original.id, original.revision)
  const enabled = await h.service.confirm(planned.id, planned.revision)
  await h.service.create('draft', { ...input, name: 'Draft' })
  const removed = await h.service.create('deleted', { ...input, name: 'Deleted' })
  await h.service.pause(removed.id, removed.revision, true)
  h.advance(input.scheduledAt)
  await h.service.scan()
  const run = h.data.occurrences[0]!
  h.data.occurrences[0] = { ...run, status: 'waiting_retry' }

  const manage = bindConversationScheduleManagement({ service: h.service, signal: new AbortController().signal, readOnly: true,
    isCurrent: () => true, conversationIds: async () => new Set(), approve: async () => assert.fail('no write approvals') })
  const query = async (group: 'disabled' | 'enabled' | 'history', includeDeleted?: boolean) => {
    const result = await manage({ tool: 'query_scheduled_tasks', input: { view: 'tasks', group, includeDeleted } })
    assert.equal(result.status, 'ok')
    return result.data as { total: number; items: { id: string; state: string; runStatus?: string }[] }
  }
  const running = await query('enabled')
  assert.equal(running.total, 1)
  assert.equal(running.items[0]?.state, 'executing')
  assert.equal(running.items[0]?.runStatus, 'waiting_retry')
  assert.equal((await query('disabled')).total, 1)

  h.data.occurrences[0] = { ...run, status: 'completed' }
  assert.equal((await query('history')).total, 2)
  assert.equal((await query('history', false)).total, 1)
  const edited = await h.service.edit(enabled.id, enabled.revision, { ...input, scheduledAt: 3000 })
  assert.equal(edited.id, original.id)
  const disabled = await query('disabled')
  assert.equal(disabled.total, 2)
  assert.equal(disabled.items[0]?.id, edited.id)
  assert.equal(disabled.items[0]?.state, 'pending')
  assert.equal((await query('history')).total, 1)
  const detail = await manage({ tool: 'query_scheduled_tasks', input: { view: 'task', target: { id: edited.id } } })
  assert.match(JSON.stringify(detail), /"group":"disabled","state":"pending"/)
  assert.equal(h.data.occurrences[0]?.id, run.id)
})

test('a structured schedule stays disabled when saved and when its plan is generated', async t => {
  const h = harness()
  t.after(() => h.service.stop())
  const manage = bindConversationScheduleManagement({ service: h.service, signal: new AbortController().signal,
    context: { key: 'turn', modelId: 'model', subscriptionId: 'sub', workDir: input.workDir },
    isCurrent: () => true, conversationIds: async () => new Set(), approve: async () => false, approveAction: async () => true })
  const request = { tool: 'create_scheduled_task_definition', input: { configuration: { name: input.name, goal: input.goal,
    executor: { mode: 'employee', modelId: 'model', subscriptionId: 'sub' }, scheduledAt: input.scheduledAt, timezone: input.timezone,
    recurrence: { frequency: 'once', interval: 1 } } } } as const
  assert.equal((await manage(request)).status, 'applied')
  assert.equal((await manage(request)).status, 'applied')
  assert.equal(h.data.definitions.length, 1)
  const item = h.data.definitions[0]!
  assert.equal(item.enabled, false)
  assert.equal(item.plan, null)
  const result = await manage({ tool: 'plan_scheduled_task', input: { target: { id: item.id }, expectedRevision: item.revision } })
  assert.equal(result.status, 'applied')
  assert.equal(h.data.definitions[0]?.enabled, false)
  assert.equal(h.plans, 1)
  assert.equal(h.starts, 0)
})

test('run tools requeue blocked runs and report terminal failure when cancellation cannot be confirmed', async t => {
  const h = harness({ async inspect() { return { state: 'missing' } }, async cancel() { throw new Error('cancel not verified') } })
  t.after(() => h.service.stop())
  const definition = await enable(h, 'run-management', { ...input, recurrence: { frequency: 'daily', interval: 1 } })
  await h.service.scan()
  const runId = h.data.occurrences[0]!.id
  const manage = bindConversationScheduleManagement({ service: h.service, signal: new AbortController().signal,
    isCurrent: () => true, conversationIds: async () => new Set(), approve: async () => false, approveAction: async () => true })
  h.data.occurrences[0]!.status = 'blocked'
  const resumed = await manage({ tool: 'resume_scheduled_run', input: { runId } })
  assert.equal(resumed.status, 'applied')
  assert.match(JSON.stringify(resumed), /"status":"pending"/)
  h.data.occurrences[0]!.status = 'running'
  const cancelled = await manage({ tool: 'cancel_scheduled_run', input: { runId } })
  assert.equal(cancelled.status, 'applied')
  assert.match(JSON.stringify(cancelled), /"status":"failed"/)
  assert.equal(h.data.occurrences[0]!.error?.outcomeUncertain, true)
  const stoppedAgain = await manage({ tool: 'cancel_scheduled_run', input: { runId } })
  assert.equal(stoppedAgain.status, 'failed')
  assert.equal(h.data.definitions.find(item => item.id === definition.id)?.enabled, true)
  assert.equal(h.starts, 1)
})
test('a conversation can query and immediately run a schedule before its first trigger', async t => {
  const h = harness()
  t.after(() => h.service.stop())
  const draft = await h.service.create('run-now', input)
  const planned = await h.service.plan(draft.id, draft.revision)
  const task = await h.service.confirm(draft.id, planned.revision)
  await h.service.resume()
  let approved = false
  const manage = bindConversationScheduleManagement({ service: h.service, signal: new AbortController().signal,
    context: { key: 'run-now-turn', modelId: 'model', subscriptionId: 'sub' }, isCurrent: () => true,
    conversationIds: async () => new Set(), approve: async () => false, approveAction: async (_tool, approval) => {
      assert.match(approval.message, /Report.*当前已确认/)
      assert.match(approval.message, /发送或写入操作可能发生/)
      return approved
    } })
  const query = await manage({ tool: 'query_scheduled_tasks', input: { view: 'tasks', search: task.input.name } })
  assert.equal(query.status, 'ok')
  const { items: [{ id: taskId }] } = query.data as { items: [{ id: string }] }
  const request = { tool: RUN_SCHEDULED_TASK_NOW_TOOL, input: { taskId } } as const
  assert.equal((await manage(request)).status, 'cancelled')
  assert.equal(h.data.occurrences.length, 0)
  approved = true
  const receipt = await manage(request)
  assert.equal(receipt.status, 'applied')
  const run = h.data.occurrences[0]!
  assert.deepEqual(receipt.data, { taskId, runId: run.id, submission: 'queued' })
  assert.deepEqual(await manage(request), receipt)
  await h.service.scan()
  assert.equal(h.starts, 1)
  assert.deepEqual(h.data.definitions, [task])
  assert.deepEqual(run.manualRetry, { kind: 'run-now', definitionRevision: task.revision, referenceAt: 1000 })
  assert.equal(h.data.occurrences.length, 1)
  assert.notEqual(run.id, run.taskId)
  h.data.occurrences[0]!.status = 'completed'
  h.advance(task.input.scheduledAt)
  await h.service.scan()
  assert.equal(h.data.occurrences.length, 2)
  assert.equal(h.data.occurrences[1]?.manualRetry, undefined)
})

test('conversation manual execution fails closed for invalid, stale, or unauthorized requests', async t => {
  const h = harness()
  t.after(() => h.service.stop())
  const draft = await h.service.create('invalid-run-now', input)
  const { id: taskId } = await h.service.plan(draft.id, draft.revision)
  await h.service.resume()
  let approved = 0
  const controller = new AbortController()
  let decision = async () => true
  const bind = (readOnly = false) => bindConversationScheduleManagement({ service: h.service, signal: controller.signal,
    context: { key: 'invalid-run-now-turn', modelId: 'model', subscriptionId: 'sub' }, readOnly, isCurrent: () => true,
    conversationIds: async () => new Set(), approve: async () => false, approveAction: async () => { approved++; return decision() } })
  const manage = bind()
  const request = { tool: RUN_SCHEDULED_TASK_NOW_TOOL, input: { taskId } } as const
  assert.equal((await bind(true)(request)).status, 'failed')
  assert.equal((await manage({ ...request, input: { taskId, inputStrategy: 'current' } })).status, 'failed')
  assert.equal((await manage({ ...request, input: { taskId: 'wrong-task' } })).status, 'needs_input')
  assert.equal((await manage({ ...request, input: { taskId, sourceRunId: 'wrong-run' } })).status, 'needs_input')
  assert.equal(approved, 0)
  assert.equal((await manage(request)).status, 'failed', 'A generated but unconfirmed plan cannot execute')
  const task = await h.service.confirm(taskId, h.data.definitions[0]!.revision)
  decision = async () => { h.data.definitions[0]!.outputRequirementsRevision = 1; return true }
  assert.match(JSON.stringify(await manage(request)), /状态已变化/)
  decision = async () => { await h.service.pause(taskId, task.revision); return true }
  assert.match(JSON.stringify(await manage(request)), /状态已变化/)
  decision = async () => { controller.abort(); return true }
  await assert.rejects(manage(request), { name: 'AbortError' })
  assert.deepEqual(h.data.occurrences, [])
})

test('conversation rerun resolves a historical execution and preserves its input strategy', async t => {
  const h = harness()
  t.after(() => h.service.stop())
  const task = await enable(h, 'conversation-rerun', { ...input, recurrence: { frequency: 'daily', interval: 1 } })
  await h.service.scan()
  h.data.occurrences[0]!.status = 'completed'
  const original = structuredClone(h.data.occurrences[0]!)
  await h.service.resume()
  for (const strategy of ['snapshot', 'current'] as const) {
    const manage = bindConversationScheduleManagement({ service: h.service, signal: new AbortController().signal,
      context: { key: strategy, modelId: 'model', subscriptionId: 'sub' }, isCurrent: () => true,
      conversationIds: async () => new Set(), approve: async () => false, approveAction: async () => true })
    const result = await manage({ tool: RUN_SCHEDULED_TASK_NOW_TOOL, input: { taskId: task.id, sourceRunId: original.id, inputStrategy: strategy } })
    assert.equal(result.status, 'applied')
    const run = h.data.occurrences.at(-1)!
    assert.deepEqual(result.data, { taskId: task.id, runId: run.id, sourceRunId: original.id, submission: 'queued' })
    assert.equal(run.manualRetry?.kind, 'rerun')
    assert.equal(run.manualRetry.inputStrategy ?? 'snapshot', strategy)
    await h.service.scan()
    h.data.occurrences.at(-1)!.status = 'completed'
  }
  assert.deepEqual(h.data.occurrences[0], original)
})

test('new and edited schedules cannot supply legacy directory authorization', async t => {
  const h = harness()
  t.after(() => h.service.stop())
  const raw = { ...input, outputDirectory: { path: input.workDir, identity: 'caller-supplied' } }
  await assert.rejects(h.service.create('never', raw), { code: 'INVALID_ARGUMENT' })
  assert.equal(h.data.definitions.length, 0)
  const created = await h.service.create('without-auth', { ...input, goal: '在桌面新建报告。' })
  assert.equal(created.input.outputDirectory, undefined)
  await assert.rejects(h.service.edit(created.id, created.revision, raw), { code: 'INVALID_ARGUMENT' })
})

test('conversation rescheduling updates the original task atomically without changing what it runs', async t => {
  const h = harness()
  t.after(() => h.service.stop())
  const created = await h.service.create('reschedule', input)
  const planned = await h.service.plan(created.id, created.revision)
  const active = await h.service.confirm(planned.id, planned.revision)
  const now = Date.parse('2026-11-25T07:41:00Z')
  const expression = '40,43,45 15 * * *'
  h.advance(now)
  let approval: ScheduleManagementApproval | undefined
  const manage = bindConversationScheduleManagement({ service: h.service, signal: new AbortController().signal, now: () => now,
    isCurrent: () => true, conversationIds: async () => new Set([active.id]),
    approve: async (tool, value) => { assert.equal(tool, UPDATE_SCHEDULED_TASK_TOOL); approval = value; assert.deepEqual(h.data.definitions, [active]); return true } })
  const receipt = await manage({ tool: UPDATE_SCHEDULED_TASK_TOOL, input: { target: { fromConversation: true }, time: { kind: 'cron', expression } } })
  const scheduledAt = Date.parse('2026-11-25T07:43:00Z')
  const recurrence = { frequency: 'cron', interval: 1, expression, preset: 'custom' }
  assert.deepEqual(approval?.newTime, { firstRunAt: scheduledAt, recurrence })
  assert.deepEqual(receipt, { status: 'updated', id: active.id, title: input.name, enabled: true, nextRunAt: scheduledAt,
    timezone: input.timezone, recurrence })
  assert.deepEqual(h.data.definitions, [{ ...active, revision: active.revision + 1, updatedAt: now, nextRunAt: scheduledAt,
    input: { ...active.input, scheduledAt, recurrence } }])
  assert.equal(h.plans, 1)
  assert.equal(h.starts, 0)
})

test('conversation task mutations require a unique target and approval bound to its revision and turn', async t => {
  const h = harness()
  t.after(() => h.service.stop())
  const first = await h.service.create('first-match', input)
  const other = await h.service.create('other-match', input)
  let current = true, approvals = 0
  let confirm: () => Promise<boolean> = async () => false
  const manage = bindConversationScheduleManagement({ service: h.service, signal: new AbortController().signal, now: () => 1000,
    isCurrent: () => current, conversationIds: async () => new Set(), approve: async () => { approvals++; return confirm() } })
  assert.equal((await manage({ tool: DELETE_SCHEDULED_TASK_TOOL, input: { target: { title: input.name } } })).status, 'needs_input')
  assert.equal((await manage({ tool: DELETE_SCHEDULED_TASK_TOOL, input: { target: { fromConversation: true } } })).status, 'needs_input')
  assert.equal(approvals, 0)

  const deletion = { tool: DELETE_SCHEDULED_TASK_TOOL, input: { target: { id: first.id } } } as const
  assert.equal((await manage(deletion)).status, 'cancelled')
  assert.deepEqual(h.data.definitions, [first, other])
  confirm = async () => { await h.service.pause(first.id, first.revision); return true }
  assert.equal((await manage(deletion)).status, 'failed')
  assert.equal(h.data.definitions[0].deleted, false)

  confirm = async () => { current = false; return true }
  await assert.rejects(manage(deletion), { code: 'AUTH_REQUIRED' })
  assert.equal(h.data.definitions[0].deleted, false)
  current = true
  confirm = async () => true
  assert.equal((await manage(deletion)).status, 'deleted')
  assert.equal(h.data.definitions[0].deleted, true)
  assert.deepEqual(h.data.definitions[1], other)
})

test('a content edit re-plans only after consent and the next occurrence uses the replacement plan', async t => {
  const goal = 'Produce the report as summary.md and include its sources'
  const replacement = { ...plan, instruction: goal, deliverables: [{ ...plan.deliverables[0]!, path: 'summary.md' }] }
  let calls = 0, approved = false, blocked = false
  const h = harness({}, { planner: async value => {
    calls++
    if (value.goal === input.goal) return plan
    assert.equal(value.goal, goal)
    assert.equal(value.workDir, input.workDir)
    if (blocked) throw new AppError('PLANNING_FAILED')
    return replacement
  } })
  t.after(() => h.service.stop())
  const draft = await h.service.create('edit-content', input)
  const planned = await h.service.plan(draft.id, draft.revision)
  const active = await h.service.confirm(planned.id, planned.revision)
  const manage = bindConversationScheduleManagement({ service: h.service, signal: new AbortController().signal,
    isCurrent: () => true, conversationIds: async () => new Set([active.id]), approve: async (_tool, value) => {
      assert.equal(value.newGoal, goal)
      assert.deepEqual(h.data.definitions, [active])
      return approved
    } })
  const request = { tool: UPDATE_SCHEDULED_TASK_TOOL, input: { target: { id: active.id }, goal } } as const
  assert.equal((await manage(request)).status, 'cancelled')
  assert.equal(calls, 1)
  approved = true; blocked = true
  const failure = await manage(request)
  assert.equal(failure.status, 'failed')
  assert.match(failure.message, /原任务未修改/)
  assert.deepEqual(h.data.definitions, [active])
  assert.equal(calls, 2)
  blocked = false
  assert.equal((await manage(request)).status, 'updated')
  const revised = h.data.definitions[0]!
  assert.equal(revised.id, active.id)
  assert.equal(revised.enabled, active.enabled)
  assert.equal(revised.nextRunAt, active.nextRunAt)
  assert.deepEqual(revised.input, { ...active.input, goal })
  assert.notEqual(revised.planInputKey, active.planInputKey)
  assert.deepEqual(revised.plan, replacement)
  assert.equal(h.starts, 0)
  h.advance(input.scheduledAt)
  await h.service.scan()
  assert.equal(h.data.occurrences[0]?.input.goal, goal)
  assert.deepEqual(h.data.occurrences[0]?.plan, replacement)
})

test('a paused task stays paused and a cancelled re-plan cannot write the revised goal', async t => {
  let finish!: () => void
  const h = harness({}, { planner: async (value, _employee, signal) => value.goal === input.goal ? plan : new Promise(resolve => {
    finish = () => { assert.equal(signal.aborted, true); resolve(plan) }
  }) })
  t.after(() => h.service.stop())
  const draft = await h.service.create('cancel-edit-content', input)
  const planned = await h.service.plan(draft.id, draft.revision)
  const active = await h.service.confirm(planned.id, planned.revision)
  await h.service.pause(active.id, active.revision)
  const paused = h.data.definitions[0]!
  const controller = new AbortController()
  const pending = h.service.updateConversationSchedule(paused.id, paused.revision, { goal: 'A different report' }, () => {}, controller.signal)
  const rejected = assert.rejects(pending, { code: 'PLANNING_FAILED' })
  for (let i = 0; !finish && i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  assert.ok(finish)
  controller.abort()
  finish()
  await rejected
  assert.deepEqual(h.data.definitions, [paused])
  assert.equal(h.starts, 0)
})

test('conversation update and delete refuse active occurrences and a time that elapsed during approval', async t => {
  const h = harness()
  t.after(() => h.service.stop())
  const created = await h.service.create('running-schedule', input)
  const planned = await h.service.plan(created.id, created.revision)
  const enabled = await h.service.confirm(planned.id, planned.revision)
  const change = { title: 'Revised schedule', timing: { scheduledAt: 1500, recurrence: { frequency: 'once', interval: 1 } } } as const
  h.advance(1500)
  await assert.rejects(h.service.updateConversationSchedule(enabled.id, enabled.revision, change, () => {}), { code: 'INVALID_ARGUMENT' })
  h.advance(2000)
  await h.service.scan()
  const snapshot = await h.service.list()
  assert.equal(snapshot.occurrences.length, 1)
  await assert.rejects(h.service.updateConversationSchedule(enabled.id, enabled.revision, { title: change.title }, () => {}), { code: 'INVALID_STATE' })
  await assert.rejects(h.service.pause(enabled.id, enabled.revision, true, () => {}), { code: 'INVALID_STATE' })
  assert.deepEqual(await h.service.list(), snapshot)
})

test('create, plan, confirm, repeated scans and restart do not duplicate a scheduled launch', async () => {
  const h = harness()
  const created = await h.service.create('request-a', input)
  assert.equal((await h.service.create('request-a', input)).id, created.id)
  h.advance(3000)
  assert.equal((await h.service.create('request-a', input)).id, created.id)
  h.advance(1000)
  const planned = await h.service.plan(created.id, created.revision)
  const confirmed = await h.service.confirm(created.id, planned.revision)
  assert.equal(confirmed.enabled, true)
  h.advance(2000)
  await h.service.scan()
  await h.service.scan()
  assert.equal(h.data.occurrences.length, 1)
  assert.equal(h.starts, 1)
  await h.service.recover()
  assert.equal(h.starts, 1)
  h.service.stop()
})

test('automatic send plans survive retiming without skipping connector authorization', async t => {
  const goal = '在指定时间通过钉钉向测试收件人发送“测试”并核验发送结果。'
  const arrangement: ArrangementWorkPlan = { status: 'ready', kind: 'arrangement', title: '发送消息', intentAnalysis: null, nodes: [{
    id: 'send', subscriptionId: 'sub', modelId: 'model', title: '发送', objective: '发送测试消息', instruction: '先确认收件人，再通过钉钉实际发送并核验。',
    expectedOutput: '发送状态', dependsOn: [], deliverables: [], requiresUserConfirmation: false, skillIds: [],
  }] }
  let calls = 0, snapshots = 0
  const catalog: ScheduledConnectorCatalog = { version: 1, connectors: [] }
  const h = harness({}, {
    arrangementPlanner: async value => {
      calls++
      assert.equal(value.scheduledAt, input.scheduledAt)
      assert.equal(value.goal, goal)
      return arrangement
    },
    connectorSnapshot: async () => { snapshots++; return { revision: null, catalog } },
  })
  t.after(() => h.service.stop())
  const config = { ...input, mode: 'auto' as const, goal }
  await assert.rejects(h.service.create('past-auto', { ...config, scheduledAt: 1000 }), /请选择未来的执行时间/)
  const created = await h.service.create('auto-send', config)
  const planned = await h.service.plan(created.id, created.revision)
  const edited = await h.service.edit(planned.id, planned.revision, { ...config, scheduledAt: 3000 })
  const reused = await h.service.plan(edited.id, edited.revision)
  assert.equal(calls, 1)
  assert.equal(snapshots, 0)
  assert.deepEqual(reused.plan, planned.plan)
  await assert.rejects(h.service.confirm(reused.id, reused.revision), { code: 'INVALID_STATE', message: /^当前账号在此客户端没有可用的钉钉授权。请在本窗口的「连接器」中连接钉钉。连接后请返回任务重新确认。$/ })
  assert.equal(h.data.definitions[0]?.enabled, false)
  catalog.connectors.push({ id: 'dingtalk', revision: 'ding-1', authorization: { account: 'a'.repeat(64), remote: true }, tools: [] })
  const enabled = await h.service.confirm(reused.id, reused.revision)
  assert.equal(enabled.nextRunAt, 3000)
  h.advance(2000)
  await h.service.scan()
  assert.equal(h.starts, 0)
  h.advance(3000)
  await h.service.scan()
  assert.equal(h.starts, 1)
})

test('all common Chinese connector action phrasings require authorization before enabling', async t => {
  const goals = [
    '在钉钉上，向测试收件人发送消息。',
    '用钉钉给测试收件人发个消息。',
    '钉钉私聊测试收件人，发送“测试”。',
    '用钉钉给测试收件人发一条消息。',
    '给测试收件人发送钉钉私聊消息。',
    '在钉钉上向测试收件人发送消息。',
  ]
  for (const [index, goal] of goals.entries()) {
    const h = harness({}, {
      arrangementPlanner: async () => ({ status: 'ready', kind: 'arrangement', title: '发送消息', intentAnalysis: null, nodes: [{
        id: 'send', subscriptionId: 'sub', modelId: 'model', title: '发送', objective: goal, instruction: goal,
        expectedOutput: '发送状态', dependsOn: [], deliverables: [], requiresUserConfirmation: false, skillIds: [],
      }] }),
      connectorSnapshot: async () => ({ revision: null, catalog: { version: 1, connectors: [] } }),
    })
    t.after(() => h.service.stop())
    const created = await h.service.create(`connector-phrasing-${index}`, { ...input, mode: 'auto', goal })
    const planned = await h.service.plan(created.id, created.revision)
    assert.deepEqual(planned.plan?.requiredConnectors, ['dingtalk'])
    await assert.rejects(h.service.confirm(planned.id, planned.revision), { code: 'INVALID_STATE', message: /钉钉授权/ })
    assert.equal(h.data.definitions[0]?.enabled, false)
  }
})

test('a declared dependency survives storage and a restart without a tool name or channel in prose', async t => {
  const root = await mkdtemp(join(tmpdir(), 'scheduled-channel-'))
  const open = () => harness({}, { repository: new ScheduledTaskStore(root),
    planner: async () => ({ ...plan, requiredConnectors: ['dingtalk'] }),
    connectorSnapshot: async () => ({ revision: null, catalog: { version: 1, connectors: [] } }),
  }).service
  const first = open()
  t.after(async () => { first.stop(); await rm(root, { recursive: true, force: true }) })
  const created = await first.create('connector-saved', { ...input, workDir: root })
  const planned = await first.plan(created.id, created.revision)
  first.stop()
  const next = open()
  t.after(() => next.stop())
  assert.deepEqual((await next.list()).definitions[0]?.plan?.requiredConnectors, ['dingtalk'])
  await assert.rejects(next.confirm(planned.id, planned.revision), { code: 'INVALID_STATE', message: /钉钉授权/ })
})

test('a local tutorial about sending can be enabled without a connector', async t => {
  const goal = '请在本地写一篇关于在钉钉上发送消息的教程，不实际操作。'
  const h = harness({}, { planner: async () => ({ ...plan, instruction: goal }),
    connectorSnapshot: async () => ({ revision: null, catalog: { version: 1, connectors: [] } }) })
  t.after(() => h.service.stop())
  const created = await h.service.create('local-guide', { ...input, goal })
  const planned = await h.service.plan(created.id, created.revision)
  assert.equal(planned.plan?.requiredConnectors, undefined)
  assert.equal((await h.service.confirm(planned.id, planned.revision)).enabled, true)
})

test('enabling snapshots connector tools and replaces stale snapshots even when the latest catalog is empty', async t => {
  let catalog = { version: 1 as const, connectors: [{ id: 'dingtalk' as const, revision: 'ding-1', tools: [] }] }
  let legacyRevisionCalls = 0
  const h = harness({}, {
    connectorSnapshot: async () => ({ revision: null, catalog }),
    connectorRevision: async () => { legacyRevisionCalls++; return 'aggregate-revision' },
  })
  t.after(() => h.service.stop())
  const created = await h.service.create('connector-snapshot', input)
  const planned = await h.service.plan(created.id, created.revision)
  const enabled = await h.service.confirm(planned.id, planned.revision)
  assert.deepEqual(enabled.connectorCatalog, catalog)
  assert.equal(enabled.connectorRevision, null)
  assert.equal(legacyRevisionCalls, 0)

  const paused = await h.service.pause(enabled.id, enabled.revision)
  catalog = { version: 1, connectors: [] }
  const reenabled = await h.service.confirm(paused.id, paused.revision)
  assert.deepEqual(reenabled.connectorCatalog, catalog)
  assert.equal(reenabled.connectorRevision, null)
})

async function enable(h: ReturnType<typeof harness>, requestId = 'test', configured = input) {
  const task = await h.service.create(requestId, configured)
  const planned = await h.service.plan(task.id, task.revision)
  await h.service.confirm(task.id, planned.revision)
  h.advance(2000)
  return task
}

test('pausing a definition preserves the already created occurrence and its outcome', async () => {
  const h = harness({ async prepare() { throw { code: 'NETWORK_ERROR' } } })
  const created = await enable(h)
  await h.service.scan()
  const before = h.data.occurrences[0]
  const definition = h.data.definitions.find(item => item.id === created.id)!
  await h.service.pause(definition.id, definition.revision)
  assert.deepEqual(h.data.occurrences[0], before)
  assert.equal(h.data.definitions[0].enabled, false)
  assert.equal(h.data.definitions[0].pausedAt, null)
  h.service.stop()
})

test('manual retry starts once despite another schedule backing off and preserves the original failure', async t => {
  const launched: string[] = []
  let fail = true
  const h = harness({ async launch(run) { launched.push(run.id) }, async inspect() { return { state: fail ? 'failed' : 'completed' } } })
  t.after(() => h.service.stop())
  const created = await enable(h, 'manual-retry', { ...input, recurrence: { frequency: 'daily', interval: 1 } })
  await h.service.scan()
  await h.service.scan()
  const source = structuredClone(h.data.occurrences[0]!)
  assert.equal(source.status, 'failed')
  const definition = structuredClone(h.data.definitions.find(item => item.id === created.id)!)
  fail = false
  h.advance(1000)
  const other = await enable(h, 'other', { ...input, scheduledAt: 5000 })
  h.advance(3000)
  h.data.occurrences.push({ ...structuredClone(source), definitionId: other.id, id: 'ahead', taskId: 'ahead-task',
    status: 'waiting_retry', firstEligibleAt: 2500, nextRetryAt: 5000, startedAt: null, finishedAt: null, attempts: [] })
  await h.service.resume()
  const [retryId, duplicate] = await Promise.all([h.service.retryFailedRun(source.id), h.service.retryFailedRun(source.id)])
  assert.equal(retryId, duplicate)
  await assert.rejects(h.service.rerunScheduledRun(source.id, 'work-menu'), { message: scheduledRetryMessages.rerunAlreadyActive })
  await h.service.scan()
  await h.service.scan()
  assert.deepEqual(launched, [source.id, retryId])
  assert.equal(h.data.occurrences[1]?.status, 'waiting_retry')
  assert.deepEqual(h.data.definitions.find(item => item.id === created.id), definition)
  assert.deepEqual(h.data.occurrences[0], source)
  const retry = h.data.occurrences.at(-1)!
  assert.equal(retry.id, retryId)
  assert.equal(retry.status, 'completed')
  assert.notEqual(retry.taskId, source.taskId)
  assert.equal(retry.firstEligibleAt, 3000)
  assert.equal(retry.scheduledAt, source.scheduledAt)
  assert.equal(retry.manualRetry?.referenceAt, undefined)
  assert.deepEqual(retry.input, source.input)
  assert.deepEqual(retry.plan, source.plan)
  assert.equal(retry.manualRetry?.sourceRunId, source.id)
  assert.equal(retry.attempts.length, 1)
})

test('completed work can be rerun explicitly without reopening its schedule or changing the original result', async t => {
  const launched: string[] = []
  const h = harness({ async launch(run) { launched.push(run.id) }, async inspect() { return { state: 'completed' } } })
  t.after(() => h.service.stop())
  await enable(h, 'completed-rerun', { ...input, recurrence: { frequency: 'daily', interval: 1 } })
  await h.service.scan()
  await h.service.scan()
  assert.equal(h.data.occurrences[0]!.status, 'completed')
  h.data.occurrences[0]!.operations = [
    { key: 'a'.repeat(64), tool: 'dingtalk', status: 'succeeded' },
    { key: 'b'.repeat(64), tool: 'dingtalk', status: 'unknown' },
  ]
  const source = structuredClone(h.data.occurrences[0]!)
  const definition = structuredClone(h.data.definitions[0]!)
  const submittedAt = Date.parse('1970-01-01T23:59:00+08:00')
  h.advance(submittedAt)
  await h.service.resume()
  await assert.rejects(h.service.retryFailedRun(source.id), { message: scheduledRetryMessages.invalidStatus })
  const [rerun, duplicate] = await Promise.all([
    h.service.rerunScheduledRun(source.id, 'work-click-1'), h.service.rerunScheduledRun(source.id, 'work-click-1'),
  ])
  assert.equal(duplicate, rerun)
  await assert.rejects(h.service.rerunScheduledRun(source.id, 'work-click-2'), { message: scheduledRetryMessages.rerunAlreadyActive })
  const launchedAt = submittedAt + 120000
  h.advance(launchedAt)
  await h.service.scan()
  await h.service.scan()
  const next = h.data.occurrences[1]!
  assert.equal(next.id, rerun)
  assert.equal(next.status, 'completed')
  assert.notEqual(next.taskId, source.taskId)
  assert.deepEqual(next.manualRetry, { sourceRunId: source.id, definitionRevision: definition.revision, kind: 'rerun', referenceAt: submittedAt })
  assert.equal(next.scheduledAt, source.scheduledAt)
  assert.equal(next.startedAt, launchedAt)
  assert.deepEqual(next.plan, source.plan)
  assert.deepEqual(next.input, source.input)
  assert.equal(next.operations, undefined)
  assert.equal(await h.service.rerunScheduledRun(source.id, 'work-click-1'), rerun)
  h.advance(launchedAt + 1000)
  const again = await h.service.rerunScheduledRun(source.id, 'work-click-2')
  assert.notEqual(again, rerun)
  await h.service.scan()
  await h.service.scan()
  assert.deepEqual(launched, [source.id, rerun, again])
  assert.equal(h.data.occurrences.at(-1)?.manualRetry?.referenceAt, launchedAt + 1000)
  const currentInputsRun = await h.service.rerunScheduledRun(source.id, 'current-folder-click', 'current')
  await h.service.scan()
  await h.service.scan()
  assert.equal(h.data.occurrences.find(run => run.id === currentInputsRun)?.manualRetry?.inputStrategy, 'current')
  assert.deepEqual(launched, [source.id, rerun, again, currentInputsRun])
  assert.deepEqual(h.data.occurrences[0], source)
  assert.deepEqual(h.data.definitions, [definition])
})

test('a manual rerun waits for its own schedule while other schedules can start', async t => {
  let settled = true
  const h = harness({ async inspect() { return { state: settled ? 'completed' : 'running' } } })
  t.after(() => h.service.stop())
  const recurring = await enable(h, 'same-definition', { ...input, recurrence: { frequency: 'daily', interval: 1 } })
  await h.service.scan()
  await h.service.scan()
  const first = h.data.occurrences[0]!
  assert.equal(first.status, 'completed')

  const nextRunAt = h.data.definitions.find(definition => definition.id === recurring.id)!.nextRunAt!
  h.advance(nextRunAt - 1000)
  const independent = await enable(h, 'independent', { ...input, scheduledAt: nextRunAt + 1000 })
  h.advance(nextRunAt)
  settled = false
  await h.service.resume()
  await h.service.scan()
  const rerunId = await h.service.rerunScheduledRun(first.id, 'while-own-schedule-runs')
  h.advance(nextRunAt + 1000)
  await h.service.scan()
  assert.equal(h.data.occurrences.find(run => run.id === rerunId)?.status, 'waiting_retry')
  assert.equal(h.data.occurrences.find(run => run.definitionId === independent.id)?.status, 'running')

  settled = true
  await h.service.scan()
  assert.equal(h.data.occurrences.find(run => run.id === rerunId)?.status, 'running')
  assert.equal(h.starts, 4)
})

test('cancelled scheduled work reruns with the current confirmed definition and preserves its history', async t => {
  const launched: string[] = []
  const replacementGoal = 'Current confirmed goal'
  const replacementPlan = { ...plan, objective: replacementGoal, instruction: replacementGoal }
  const h = harness({ async launch(run) { launched.push(run.id) }, async inspect() { return { state: 'completed' } } }, {
    nativeScriptsForNewDefinitions: async () => 'windows-v1',
    planner: async value => value.goal === replacementGoal ? replacementPlan : plan,
  })
  t.after(() => h.service.stop())
  await enable(h, 'protected-rerun')
  await h.service.scan()
  await h.service.scan()
  const source = structuredClone(h.data.occurrences[0]!)
  const definition = h.data.definitions[0]!
  h.data.occurrences[0]!.status = 'cancelled'
  h.data.occurrences[0]!.finishedAt = 3000
  const cancelledSource = structuredClone(h.data.occurrences[0]!)
  await h.service.resume()
  const edited = await h.service.edit(definition.id, definition.revision, { ...definition.input, goal: replacementGoal, scheduledAt: 5000 })
  const planned = await h.service.plan(edited.id, edited.revision)
  const confirmed = await h.service.confirm(planned.id, planned.revision)
  const rerunId = await h.service.rerunScheduledRun(source.id, 'work-click')
  await h.service.scan()
  await h.service.scan()
  const rerun = h.data.occurrences.find(run => run.id === rerunId)!
  assert.equal(rerun.status, 'completed')
  assert.equal(rerun.revision, confirmed.revision)
  assert.equal(rerun.scheduledAt, confirmed.input.scheduledAt)
  assert.deepEqual(rerun.input, confirmed.input)
  assert.deepEqual(rerun.plan, replacementPlan)
  assert.equal(rerun.connectorRevision, confirmed.connectorRevision ?? null)
  assert.equal(rerun.nativeScriptPolicy, 'windows-v1')
  assert.equal(rerun.manualRetry?.definitionRevision, confirmed.revision)
  assert.deepEqual(h.data.occurrences[0], cancelledSource)
  assert.deepEqual(launched, [source.id, rerunId])
})

test('completed rerun rejects an edited definition until its changed plan is confirmed', async t => {
  const h = harness({ async inspect() { return { state: 'completed' } } })
  t.after(() => h.service.stop())
  await enable(h, 'unconfirmed-rerun')
  await h.service.scan()
  await h.service.scan()
  const source = h.data.occurrences[0]!
  const definition = h.data.definitions[0]!
  await h.service.resume()
  const changedInput = { ...definition.input, goal: 'Edited but not confirmed' }
  Object.assign(definition, { input: changedInput, plan: null, planInputKey: null, revision: definition.revision + 1, enabled: false, pausedAt: null })
  await assert.rejects(h.service.rerunScheduledRun(source.id, 'work-click'), { message: scheduledRetryMessages.rerunConfigChanged })
  assert.equal(h.data.occurrences.length, 1)
})

test('manual retry uses a changed definition after its replacement plan is confirmed', async t => {
  let fail = true
  const launched: ScheduledOccurrence[] = []
  const replacementGoal = 'Current confirmed goal for retry'
  const replacementPlan = { ...plan, objective: replacementGoal, instruction: replacementGoal }
  const h = harness({ async launch(run) { launched.push(structuredClone(run)) }, async inspect() { return { state: fail ? 'failed' : 'completed' } } }, {
    planner: async value => value.goal === replacementGoal ? replacementPlan : plan,
  })
  t.after(() => h.service.stop())
  await enable(h, 'changed-config-retry', { ...input, recurrence: { frequency: 'daily', interval: 1 } })
  await h.service.scan()
  await h.service.scan()
  const source = structuredClone(h.data.occurrences[0]!)
  assert.equal(source.status, 'failed')

  const definition = h.data.definitions[0]!
  const edited = await h.service.edit(definition.id, definition.revision, { ...definition.input, goal: replacementGoal, scheduledAt: 5000 })
  const planned = await h.service.plan(edited.id, edited.revision)
  const confirmed = await h.service.confirm(planned.id, planned.revision)
  fail = false
  h.advance(3000)
  await h.service.resume()
  const retryId = await h.service.retryFailedRun(source.id)
  await h.service.scan()
  await h.service.scan()

  const retry = h.data.occurrences.find(run => run.id === retryId)!
  assert.equal(retry.status, 'completed')
  assert.equal(retry.revision, confirmed.revision)
  assert.equal(retry.scheduledAt, confirmed.input.scheduledAt)
  assert.deepEqual(retry.input, confirmed.input)
  assert.deepEqual(retry.plan, replacementPlan)
  assert.equal(retry.manualRetry?.definitionRevision, confirmed.revision)
  assert.equal(retry.manualRetry?.referenceAt, 3000)
  assert.deepEqual(h.data.occurrences[0], source)
  assert.deepEqual(launched.map(run => run.id), [source.id, retry.id])
  assert.deepEqual(launched[1]?.input, confirmed.input)
  assert.deepEqual(launched[1]?.plan, replacementPlan)
})

test('manual retry remains blocked while a changed definition has no confirmed plan', async t => {
  const h = harness({ async inspect() { return { state: 'failed' } } })
  t.after(() => h.service.stop())
  await enable(h, 'unconfirmed-config-retry', { ...input, recurrence: { frequency: 'daily', interval: 1 } })
  await h.service.scan()
  await h.service.scan()
  const source = h.data.occurrences[0]!
  const definition = h.data.definitions[0]!
  const edited = await h.service.edit(definition.id, definition.revision, { ...definition.input, goal: 'Edited but not confirmed', scheduledAt: 5000 })
  assert.equal(edited.plan, null)
  await assert.rejects(h.service.retryFailedRun(source.id), { message: scheduledRetryMessages.rerunConfigChanged })
  assert.equal(h.data.occurrences.length, 1)
})

test('manual retry rejects deleted or retired records, and a paused retry does not wait for future scheduled points', async t => {
  let fail = true
  const h = harness({ async inspect() { return { state: fail ? 'failed' : 'completed' } } })
  t.after(() => h.service.stop())
  await enable(h, 'paused-retry', { ...input, recurrence: { frequency: 'daily', interval: 1 } })
  await h.service.scan()
  await h.service.scan()
  const source = h.data.occurrences[0]!
  const original = h.data.definitions[0]!
  const paused = await h.service.pause(original.id, original.revision)
  h.advance(3000)
  await h.service.create('future', { ...input, scheduledAt: 9000 })
  const future = h.data.definitions[1]!
  const planned = await h.service.plan(future.id, future.revision)
  const enabled = await h.service.confirm(planned.id, planned.revision)
  await h.service.resume()
  h.data.definitions[0]!.deleted = true
  await assert.rejects(h.service.retryFailedRun(source.id), { code: 'NOT_FOUND' })
  h.data.definitions[0]!.deleted = false
  const stored = h.data.occurrences[0]!
  const previousInput = stored.input
  assert.equal(previousInput.mode, undefined)
  stored.input = { ...input, permissions: { preset: 'full-local', approvalMode: 'confirm-each' } }
  await assert.rejects(h.service.retryFailedRun(source.id), { code: 'INVALID_STATE', message: scheduledRetryMessages.retiredConfig })
  h.data.occurrences[0]!.input = previousInput
  fail = false
  const retry = await h.service.retryFailedRun(source.id)
  await h.service.scan()
  await h.service.scan()
  assert.deepEqual(h.data.definitions, [paused, enabled])
  assert.deepEqual(h.data.occurrences.map(run => [run.id, run.status]), [[source.id, 'failed'], [retry, 'completed']])
})

test('work reruns use a fresh date for both stopped and failed occurrences without changing the original', async t => {
  for (const sourceKind of ['stopped', 'failed'] as const) {
    await t.test(sourceKind, async t => {
      let state: 'failed' | 'completed' = 'failed'
      const h = harness({ async inspect() { return { state } } })
      t.after(() => h.service.stop())
      await enable(h, sourceKind, { ...input, recurrence: { frequency: 'daily', interval: 1 } })
      await h.service.scan()
      const id = h.data.occurrences[0]!.id
      if (sourceKind === 'stopped') await h.service.cancel(id)
      await h.service.scan()
      assert.equal(h.data.occurrences[0]!.status, sourceKind === 'stopped' ? 'cancelled' : 'failed')
      await h.service.resume()
      h.data.occurrences[0]!.operations = (['unknown', 'succeeded', 'submitting'] as const)
        .map((status, index) => ({ key: String(index).repeat(64), tool: 'dingtalk', status }))
      const source = structuredClone(h.data.occurrences[0]!)
      const definition = structuredClone(h.data.definitions[0]!)
      h.advance(3000)
      state = 'completed'
      const [retryId, duplicate] = await Promise.all([h.service.rerunScheduledRun(id, 'work-menu'), h.service.rerunScheduledRun(id, 'work-menu')])
      assert.equal(retryId, duplicate)
      await assert.rejects(h.service.retryFailedRun(id), { message: scheduledRetryMessages.rerunAlreadyActive })
      await h.service.scan()
      await h.service.scan()
      const [cancelled, retry] = h.data.occurrences
      assert.equal(h.data.occurrences.length, 2)
      assert.deepEqual(cancelled, source)
      assert.deepEqual(h.data.definitions, [definition])
      assert.equal(retry?.id, retryId)
      assert.equal(retry?.manualRetry?.sourceRunId, id)
      assert.equal(retry?.manualRetry?.referenceAt, 3000)
      assert.equal(retry?.stopReason, null)
      assert.equal(retry?.status, 'completed')
      const recovered = await h.service.retryFailedRun(id)
      assert.notEqual(recovered, retryId)
      assert.equal(h.data.occurrences.at(-1)?.manualRetry?.referenceAt, undefined)
    })
  }
})

test('explicit pause metadata is cleared by resume, editing or deletion without new definitions', async () => {
  const h = harness()
  try {
    const created = await h.service.create('pause-marker', input)
    const planned = await h.service.plan(created.id, created.revision)
    let current = await h.service.confirm(created.id, planned.revision)
    await h.service.pause(current.id, current.revision)
    current = h.data.definitions[0]
    assert.equal(current.pausedAt, 1000)
    current = await h.service.confirm(current.id, current.revision)
    assert.equal(current.pausedAt, null)
    await h.service.pause(current.id, current.revision)
    current = h.data.definitions[0]
    current = await h.service.edit(current.id, current.revision, { ...input, scheduledAt: 4000 })
    assert.equal(current.pausedAt, null)
    await h.service.pause(current.id, current.revision, true)
    assert.equal(h.data.definitions[0].pausedAt, null)
    assert.equal(h.data.definitions[0].deleted, true)
    assert.equal(h.data.definitions.length, 1)
  } finally { h.service.stop() }
})

test('blocked occurrences record the classified startup failure', async () => {
  const h = harness({ async prepare() { throw { code: 'MODEL_NOT_ALLOWED' } } })
  const logs: LogRecord[] = []
  const restore = setLogSink(record => logs.push(record))
  try {
    await enable(h)
    await h.service.scan()
    const run = h.data.occurrences[0]
    assert.equal(run.status, 'blocked')
    const failed = logs.find(record => record.message.includes('[SCHEDULED TASK] START FAILED'))
    assert.ok(failed)
    assert.equal(failed.fields.scheduledTaskId, run.definitionId)
    assert.equal(failed.fields.occurrenceId, run.id)
    assert.equal(failed.fields.taskId, run.taskId)
    assert.equal(failed.fields.errorCode, 'MODEL_NOT_ALLOWED')
    assert.equal(failed.fields.action, 'blocked')
    assert.ok(logs.some(record => record.message.includes('[SCHEDULED TASK] STATE BLOCKED')))
    assert.equal(h.data.occurrences[0].status, 'blocked')
  } finally { restore(); h.service.stop() }
})
test('temporary preflight failures retry finitely, preserving one occurrence and attempts', async () => {
  const h = harness({ async prepare() { throw { code: 'NETWORK_ERROR' } } })
  await enable(h)
  for (let i = 0; i < 4; i++) {
    await h.service.scan()
    if (h.data.occurrences[0].nextRetryAt) h.advance(h.data.occurrences[0].nextRetryAt!)
  }
  assert.equal(h.starts, 0)
  assert.equal(h.data.occurrences.length, 1)
  assert.equal(h.data.occurrences[0].status, 'failed')
  assert.equal(h.data.occurrences[0].attempts.length, 4)
  h.service.stop()
})

test('recurring catch-up after midnight uses the latest due date and leaves earlier missed ranges unresolved', async t => {
  const h = harness({ async inspect() { return { state: 'completed' } } })
  t.after(() => h.service.stop())
  const scheduledAt = Date.parse('2026-12-05T23:55:00+08:00')
  const latestDue = Date.parse('2026-12-06T23:55:00+08:00')
  h.advance(scheduledAt - 1000)
  await enable(h, 'catch-up-date-range', { ...input, scheduledAt, recurrence: { frequency: 'daily', interval: 1 },
    dataRange: { kind: 'calendar', unit: 'day', offset: -1, basis: 'reference' } })
  h.advance(Date.parse('2026-12-07T00:05:00+08:00'))
  await h.service.scan()
  await h.service.scan()
  const [missed, recovered] = h.data.occurrences
  assert.equal(missed?.scheduledAt, scheduledAt)
  assert.equal(missed?.status, 'missed')
  assert.equal(missed?.resolvedDataRange, undefined)
  assert.equal(recovered?.scheduledAt, latestDue)
  assert.equal(recovered?.status, 'completed')
  assert.deepEqual(recovered?.resolvedDataRange, {
    from: Date.parse('2026-12-05T00:00:00+08:00'), until: Date.parse('2026-12-06T00:00:00+08:00'),
  })
  assert.equal(h.data.definitions[0]?.nextRunAt, Date.parse('2026-12-07T23:55:00+08:00'))
  assert.equal(h.starts, 1)
})

test('automatic startup retry across midnight preserves the first preparation-based window', async t => {
  let preparations = 0
  const h = harness({ async prepare() { if (++preparations === 1) throw { code: 'NETWORK_ERROR' } },
    async inspect() { return { state: 'completed' } } })
  t.after(() => h.service.stop())
  const scheduledAt = Date.parse('2026-12-07T23:59:59+08:00')
  h.advance(scheduledAt - 1000)
  await enable(h, 'retry-prepared-window', { ...input, scheduledAt,
    dataRange: { kind: 'rolling', hours: 24, basis: 'started' } })
  h.advance(scheduledAt)
  await h.service.scan()
  const first = h.data.occurrences[0]!
  assert.equal(first.status, 'waiting_retry')
  assert.deepEqual(first.resolvedDataRange, { from: Date.parse('2026-12-06T23:59:59+08:00'), until: scheduledAt })
  assert.ok(first.nextRetryAt && first.nextRetryAt >= Date.parse('2026-12-08T00:00:00+08:00'))
  h.advance(first.nextRetryAt)
  await h.service.scan()
  await h.service.scan()
  const retried = h.data.occurrences[0]!
  assert.equal(retried.id, first.id)
  assert.equal(retried.status, 'completed')
  assert.equal(retried.attempts.length, 2)
  assert.equal(retried.startedAt, first.nextRetryAt)
  assert.deepEqual(retried.resolvedDataRange, first.resolvedDataRange)
})

test('rerunning a fixed-date job changes the submission reference without moving the data dates', async t => {
  const h = harness({ async inspect() { return { state: 'completed' } } })
  t.after(() => h.service.stop())
  const scheduledAt = Date.parse('2026-12-06T09:00:00+08:00')
  h.advance(scheduledAt - 1000)
  await enable(h, 'fixed-date-rerun', { ...input, scheduledAt,
    dataRange: { kind: 'fixed', from: '2026-11-30', through: '2026-12-01' } })
  h.advance(scheduledAt)
  await h.service.scan()
  await h.service.scan()
  const source = h.data.occurrences[0]!
  assert.equal(source.status, 'completed')
  assert.deepEqual(source.resolvedDataRange, {
    from: Date.parse('2026-11-30T00:00:00+08:00'), until: Date.parse('2026-12-02T00:00:00+08:00'),
  })
  const submittedAt = Date.parse('2027-01-02T09:00:00+08:00')
  h.advance(submittedAt)
  await h.service.resume()
  const id = await h.service.rerunScheduledRun(source.id, 'fixed-date-click')
  await h.service.scan()
  await h.service.scan()
  const rerun = h.data.occurrences.find(run => run.id === id)
  assert.equal(rerun?.status, 'completed')
  assert.equal(rerun?.manualRetry?.referenceAt, submittedAt)
  assert.deepEqual(rerun?.resolvedDataRange, source.resolvedDataRange)
  assert.deepEqual(h.data.occurrences[0], source)
})
test('Retry-After cannot be shortened to beat the launch deadline', async () => {
  const h = harness({ async prepare() { throw { statusCode: 429, retryAfterMs: 7200000 } } })
  await enable(h); await h.service.scan()
  assert.equal(h.data.occurrences[0].status, 'failed')
  assert.equal(h.starts, 0)
  h.service.stop()
})
test('login and explicit permissions wait without spinning or repeated attempts', async () => {
  for (const code of ['AUTH_REQUIRED', 'PERMISSION_DENIED']) {
    const h = harness({ async prepare() { throw { code } } })
    await enable(h); await h.service.scan(); await h.service.scan()
    assert.equal(h.data.occurrences[0].status, code === 'AUTH_REQUIRED' ? 'waiting_auth' : 'blocked')
    assert.equal(h.data.occurrences[0].attempts.length, 1)
    h.advance(h.data.occurrences[0].startDeadline); await h.service.scan()
    assert.equal(h.data.occurrences[0].status, 'failed')
    h.service.stop()
  }
})
test('launch failures retry only when the adapter proves no admission took place', async () => {
  const safe = harness({ async launch() { throw new BeforeScheduledAdmissionError({ code: 'NETWORK_ERROR' }) } })
  await enable(safe); await safe.service.scan()
  assert.equal(safe.data.occurrences[0].status, 'waiting_retry'); safe.service.stop()
  const unknown = harness({ async launch() { throw { code: 'NETWORK_ERROR' } } })
  await enable(unknown); await unknown.service.scan(); await unknown.service.scan()
  assert.equal(unknown.data.occurrences[0].status, 'failed')
  assert.equal(unknown.data.occurrences[0].error?.outcomeUncertain, true)
  assert.equal(unknown.data.occurrences[0].attempts.length, 1); unknown.service.stop()
})
test('long downtime produces a missed record without executing', async () => {
  const h = harness(); await enable(h); h.advance(86400000 + 2001); await h.service.scan()
  assert.equal(h.data.occurrences[0].status, 'missed'); assert.equal(h.starts, 0); h.service.stop()
})
test('cancellation during preflight cannot launch the late result', async () => {
  let release!: () => void
  const h = harness({ prepare: () => new Promise<void>(resolve => { release = resolve }) })
  await enable(h)
  const scan = h.service.scan()
  for (let i = 0; !release && i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  await h.service.cancel(h.data.occurrences[0].id)
  release(); await scan
  assert.equal(h.starts, 0); assert.equal(h.data.occurrences[0].status, 'cancelled'); h.service.stop()
})
test('concurrent scans use the same claim and completed occurrences never launch again', async () => {
  let done = false
  const h = harness({ async inspect() { return { state: done ? 'completed' : 'running' } } })
  await enable(h); await Promise.all([h.service.scan(), h.service.scan(), h.service.scan()])
  assert.equal(h.starts, 1)
  done = true; await h.service.scan(); await h.service.recover(); await h.service.scan()
  assert.equal(h.data.occurrences[0].status, 'completed'); assert.equal(h.starts, 1); h.service.stop()
})
test('a slow preflight does not delay a later scheduler wake or cancel an independent run', { timeout: 5000 }, async t => {
  let markPreparing!: () => void
  let release!: () => void
  let markOtherLaunched!: () => void
  const preparing = new Promise<void>(resolve => { markPreparing = resolve })
  const preflightGate = new Promise<void>(resolve => { release = resolve })
  const otherLaunched = new Promise<void>(resolve => { markOtherLaunched = resolve })
  const h = harness({
    async prepare(run, guard) {
      if (run.input.name !== 'Slow') return
      markPreparing()
      await preflightGate
      guard()
    },
    async launch(run, guard) {
      guard()
      assert.equal(run.input.name, 'Independent')
      markOtherLaunched()
    },
  })
  t.after(() => { release(); h.service.stop() })
  await enable(h, 'slow', { ...input, name: 'Slow' })
  h.advance(1000)
  await enable(h, 'independent', { ...input, name: 'Independent', scheduledAt: 3000 })
  await h.service.resume()
  await preparing
  h.advance(3000)
  h.service.wake()
  await otherLaunched
  const slow = h.data.occurrences.find(run => run.input.name === 'Slow')!
  assert.equal(slow.status, 'preparing')
  assert.equal(slow.attempts.length, 1)
  await h.service.cancel(slow.id)
  release()
  await h.service.scan()
  assert.deepEqual(h.data.occurrences.map(run => run.status), ['cancelled', 'running'])
})
test('editing a definition retains its ID and invalidates the plan only for work changes', async () => {
  const h = harness()
  const created = await h.service.create('request-b', input)
  const planned = await h.service.plan(created.id, created.revision)
  const edited = await h.service.edit(created.id, planned.revision, { ...input, scheduledAt: 3000 })
  assert.equal(edited.id, created.id)
  assert.ok(edited.plan)
  await h.service.plan(edited.id, edited.revision)
  assert.equal(h.plans, 1, 'Time-only edits reuse the confirmed contract')
  await assert.rejects(h.service.edit(created.id, planned.revision, input))
  const changed = await h.service.edit(created.id, edited.revision, { ...input, goal: 'Different report' })
  assert.equal(changed.plan, null)
  assert.equal(h.data.definitions.length, 1)
  h.service.stop()
})

test('rescheduling an enabled one-time task preserves its data rule but uses the new date', async t => {
  const h = harness({ async inspect() { return { state: 'completed' } } })
  t.after(() => h.service.stop())
  const scheduledAt = Date.parse('2026-12-06T01:00:00Z')
  const revisedAt = Date.parse('2026-12-07T01:00:00Z')
  const dataRange = { kind: 'calendar', unit: 'day', offset: -1, basis: 'reference' } as const
  h.advance(scheduledAt - 1000)
  const created = await enable(h, 'reschedule-dates', { ...input, scheduledAt, dataRange })
  h.advance(scheduledAt)
  await h.service.scan()
  await h.service.scan()
  const old = structuredClone(h.data.occurrences[0]!)
  assert.equal(old.status, 'completed')
  const definition = h.data.definitions[0]!
  const edited = await h.service.edit(created.id, definition.revision, { ...definition.input, scheduledAt: revisedAt })
  assert.deepEqual(edited.input.dataRange, dataRange)
  assert.ok(edited.plan)
  await h.service.confirm(edited.id, edited.revision)
  h.advance(revisedAt)
  await h.service.scan()
  assert.deepEqual(h.data.occurrences[0], old)
  assert.deepEqual(old.resolvedDataRange, { from: Date.parse('2026-12-04T16:00:00Z'), until: Date.parse('2026-12-05T16:00:00Z') })
  assert.deepEqual(h.data.occurrences[1]?.resolvedDataRange, { from: Date.parse('2026-12-05T16:00:00Z'), until: Date.parse('2026-12-06T16:00:00Z') })
})
test('missing and deleted scheduled definitions return distinct public messages', async () => {
  const h = harness()
  try {
    const created = await h.service.create('removed-definition', input)
    await h.service.pause(created.id, created.revision, true)
    for (const [id, message] of [
      [created.id, '定时任务已删除，请刷新列表。'],
      ['missing-definition', '未找到该定时任务，请刷新列表后重试。'],
    ]) {
      for (const operation of [
        () => h.service.edit(id, created.revision, input),
        () => h.service.plan(id, created.revision),
        () => h.service.confirm(id, created.revision),
        () => h.service.pause(id, created.revision),
      ]) {
        await assert.rejects(operation(), error => {
          const envelope = toEnvelope(error)
          assert.equal(envelope.code, 'NOT_FOUND')
          assert.equal(envelope.statusCode, 404)
          assert.equal(envelope.message, message)
          return true
        })
      }
    }
    assert.equal(h.data.definitions.length, 1)
    assert.equal(h.data.definitions[0].deleted, true)
    assert.equal(h.starts, 0)
    assert.equal(h.plans, 0)
  } finally { h.service.stop() }
})

test('an existing scheduled definition with a stale revision remains a revision conflict', async () => {
  const h = harness()
  try {
    const created = await h.service.create('stale-definition', input)
    await h.service.edit(created.id, created.revision, { ...input, name: 'Updated report' })
    await assert.rejects(h.service.edit(created.id, created.revision, input), { code: 'DRAFT_REVISION_CONFLICT' })
    assert.equal(h.data.definitions[0].input.name, 'Updated report')
    assert.equal(h.data.definitions[0].deleted, false)
  } finally { h.service.stop() }
})

test('launch-intent uncertainty after a crash never triggers a fresh launch', async () => {
  const h = harness()
  const task = await h.service.create('request-c', input)
  const planned = await h.service.plan(task.id, task.revision)
  await h.service.confirm(task.id, planned.revision)
  h.advance(2000)
  await h.service.scan()
  h.data.occurrences[0].status = 'launching'
  await h.service.recover()
  assert.equal(h.data.occurrences[0].status, 'failed')
  assert.equal(h.data.occurrences[0].error?.outcomeUncertain, true)
  assert.equal(h.starts, 1)
  h.service.stop()
})

test('resuming persists legacy review occurrences as failures without reopening them', async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-review-migration-'))
  const scope = { memberId: 'm', enterpriseId: 'e' }
  const repository = new ScheduledTaskStore(root)
  const h = harness({ async inspect() { return { state: 'completed' } }, async hasActiveExecution() { return false } }, { repository })
  t.after(async () => { h.service.stop(); await rm(root, { recursive: true, force: true }) })
  await enable(h, 'old-review', { ...input, workDir: root })
  await h.service.scan()
  const legacy = await repository.update(scope, data => {
    const run = data.occurrences[0]!
    run.status = 'review'; run.nextRetryAt = 3000
    run.error = { action: 'review', code: 'LEGACY_UNKNOWN', message: '已有操作待核实' }
    run.operations = [{ key: 'a'.repeat(64), tool: 'dingtalk', status: 'unknown' }]
    data.occurrences.push({ ...run, id: 'previous-failure', status: 'failed', finishedAt: 2500, nextRetryAt: null,
      attempts: [{ ...run.attempts[0]!, finishedAt: 2500, status: 'interrupted', error: run.error }] })
    data.occurrences.push({ ...run, id: 'previously-closed', status: 'cancelled', finishedAt: 2600, nextRetryAt: null,
      error: { action: 'blocked', code: 'REVIEW_ACKNOWLEDGED', message: '用户已核查并关闭本次执行。' },
      attempts: [{ ...run.attempts[0]!, finishedAt: 2500, status: 'interrupted', error: run.error }] })
    return run
  })

  h.advance(4000)
  await h.service.resume()
  const [persisted, previousFailure, previouslyClosed] = JSON.parse(await readFile(repository.file(scope), 'utf8')).occurrences
  const error = { code: 'LEGACY_UNKNOWN', message: '执行已中断或结果无法确认，本次未自动重跑。', action: 'fail', outcomeUncertain: true }
  assert.deepEqual(persisted, { ...legacy, status: 'failed', finishedAt: 4000, nextRetryAt: null, error,
    attempts: [{ ...legacy.attempts[0]!, finishedAt: 4000, status: 'interrupted', error }] })
  assert.equal(previousFailure.status, 'failed')
  assert.equal(previousFailure.finishedAt, 2500)
  assert.deepEqual(previousFailure.error, error)
  assert.deepEqual(previousFailure.attempts[0].error, error)
  assert.equal(previouslyClosed.status, 'cancelled')
  assert.equal(previouslyClosed.error.code, 'REVIEW_ACKNOWLEDGED')
  assert.deepEqual(previouslyClosed.attempts[0].error, error)
  await h.service.scan()
  assert.equal(h.starts, 1)
  assert.deepEqual((await repository.read(scope)).occurrences, [persisted, previousFailure, previouslyClosed])
  const retryId = await h.service.retryFailedRun(legacy.id)
  assert.equal((await repository.read(scope)).occurrences.find(run => run.id === retryId)?.manualRetry?.sourceRunId, legacy.id)
  await h.service.scan(); await h.service.scan()
  assert.equal((await repository.read(scope)).occurrences.find(run => run.id === retryId)?.status, 'completed')
  const definition = (await h.service.list()).definitions[0]!
  assert.equal((await h.service.pause(definition.id, definition.revision, true)).deleted, true)
})

test('an expired paused or unconfirmed schedule cannot be explicitly re-enabled', async () => {
  const h = harness()
  const created = await h.service.create('paused', input)
  const planned = await h.service.plan(created.id, created.revision)
  h.advance(3000)
  await assert.rejects(h.service.confirm(created.id, planned.revision), { code: 'INVALID_ARGUMENT' })
  h.service.stop()
})

test('a paused recurring definition resumes at the next future cadence point', async () => {
  let completed = false
  const h = harness({ async inspect() { return { state: completed ? 'completed' : 'running' } } })
  const recurring = { ...input, recurrence: { frequency: 'daily' as const, interval: 1 } }
  const created = await h.service.create('resume-daily', recurring)
  const planned = await h.service.plan(created.id, created.revision)
  await h.service.confirm(created.id, planned.revision)
  h.advance(2000); await h.service.scan()
  completed = true; await h.service.scan()
  const activeDefinition = h.data.definitions[0]!
  await h.service.pause(activeDefinition.id, activeDefinition.revision)
  h.advance(4 * 86400000 + 1000)
  const resumed = await h.service.confirm(created.id, h.data.definitions[0]!.revision)
  assert.equal(resumed.enabled, true)
  assert.equal(resumed.nextRunAt, Date.parse('1970-01-05T00:00:02.000Z'))
  h.service.stop()
})

test('terminal failure with an uncertain outcome stays closed but allows an explicit retry', async t => {
  let fail = true
  let active = false
  const h = harness({ async launch() { if (fail) throw new Error('uncertain') }, async inspect() { return { state: 'completed' } },
    async hasActiveExecution() { return active }, async cancel() { assert.equal(active, true) } })
  t.after(() => h.service.stop())
  await enable(h); await h.service.scan()
  const run = h.data.occurrences[0]
  assert.equal(run.status, 'failed')
  assert.equal(run.error?.action, 'fail')
  assert.equal(run.error?.outcomeUncertain, true)
  assert.equal(run.attempts[0]!.status, 'interrupted')
  await assert.rejects(h.service.check(run.id), { code: 'INVALID_STATE' })
  await assert.rejects(h.service.cancel(run.id), { code: 'INVALID_STATE' })
  await h.service.scan()
  assert.equal(h.data.occurrences.length, 1)
  const source = structuredClone(run)
  fail = false
  active = true
  await h.service.resume()
  const retryId = await h.service.rerunScheduledRun(run.id, 'uncertain-run')
  await h.service.scan()
  assert.equal(h.data.occurrences.find(item => item.id === retryId)?.status, 'waiting_retry')
  active = false
  await h.service.scan(); await h.service.scan()
  assert.equal(h.data.occurrences.find(item => item.id === retryId)?.status, 'completed')
  assert.deepEqual(h.data.occurrences[0], source)
})

test('cancelling an in-flight launch invalidates its admission guard', async () => {
  let release!: () => void
  let admitted = false
  const h = harness({
    async launch(_run, guard) { await new Promise<void>(resolve => { release = resolve }); guard(); admitted = true },
    async inspect() { return { state: 'missing' } },
  })
  await enable(h)
  const scan = h.service.scan()
  for (let i = 0; !release && i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  await h.service.cancel(h.data.occurrences[0].id)
  release(); await scan
  assert.equal(admitted, false)
  assert.equal(h.data.occurrences[0].status, 'failed')
  assert.equal(h.data.occurrences[0].error?.outcomeUncertain, true)
  h.service.stop()
})

test('stopping a service while preflight awaits never admits the late result', async () => {
  let release!: () => void
  const h = harness({ async prepare(_run, guard) { await new Promise<void>(resolve => { release = resolve }); guard() } })
  await enable(h)
  const scan = h.service.scan()
  for (let i = 0; !release && i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  h.service.stop(); release()
  await assert.rejects(scan)
  assert.equal(h.starts, 0)
  await h.service.recover()
  assert.equal(h.data.occurrences[0].status, 'pending')
})

test('a scheduler fault invalidates pending dispatch but lets a signed-in user finish planning a draft', { timeout: 5000 }, async t => {
  let failInspection = false
  let holdPlan = false
  let beginPlanning!: () => void
  let finishPlanning!: () => void
  let beginPreparation!: () => void
  let finishPreparation!: () => void
  const planning = new Promise<void>(resolve => { beginPlanning = resolve })
  const planGate = new Promise<void>(resolve => { finishPlanning = resolve })
  const preparing = new Promise<void>(resolve => { beginPreparation = resolve })
  const prepareGate = new Promise<void>(resolve => { finishPreparation = resolve })
  const h = harness({
    async inspect() {
      if (failInspection) throw new Error('runtime inspection failed')
      return { state: 'running' }
    },
    async prepare(run, guard) {
      if (run.input.name !== 'Preparing') return
      beginPreparation()
      await prepareGate
      guard()
    },
  }, {
    async planner() {
      if (holdPlan) { beginPlanning(); await planGate }
      return plan
    },
  })
  t.after(() => { h.service.stop(); finishPlanning(); finishPreparation() })
  await enable(h, 'already-running')
  await h.service.scan()
  await enable(h, 'preparing-at-fault', { ...input, name: 'Preparing', scheduledAt: 3000 })
  await h.service.resume()
  h.advance(3000)
  const dispatch = h.service.scan()
  const rejectedDispatch = assert.rejects(dispatch, { code: 'INVALID_STATE' })
  await preparing
  holdPlan = true
  const draft = await h.service.create('plan-during-fault', { ...input, scheduledAt: 4000 })
  const pendingPlan = h.service.plan(draft.id, draft.revision)
  await planning

  failInspection = true
  h.service.wake()
  for (let i = 0; i < 20 && (await h.service.list()).schedulerState !== 'error'; i++) {
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal((await h.service.list()).schedulerState, 'error')
  finishPlanning()
  finishPreparation()
  assert.equal((await pendingPlan).plan?.status, 'ready')
  await rejectedDispatch
  assert.equal(h.starts, 1)
})

test('scheduled execution stops instead of waiting for legacy runtime approval or replaying the occurrence', async () => {
  let state: 'running' | 'waiting_approval' | 'completed' = 'running'
  let cancelled = 0
  const h = harness({ async inspect() { return { state } }, async cancel() { cancelled++ } })
  await enable(h); await h.service.scan()
  state = 'waiting_approval'; await h.service.scan()
  assert.equal(h.data.occurrences[0].status, 'failed')
  assert.equal(h.data.occurrences[0].error?.outcomeUncertain, true)
  assert.equal(h.data.occurrences[0].error?.code, 'SCHEDULED_INTERACTION_UNAVAILABLE')
  assert.equal(cancelled, 1)
  state = 'running'; await h.service.scan()
  assert.equal(h.data.occurrences[0].status, 'failed')
  state = 'completed'; await h.service.scan()
  assert.equal(h.data.occurrences[0].status, 'failed')
  assert.equal(h.starts, 1); h.service.stop()
})

test('failed update recovery preserves an in-flight interaction stop after the old scan exits', { timeout: 5000 }, async t => {
  let beganStopping!: () => void
  let finishStopping!: () => void
  const stopping = new Promise<void>(resolve => { beganStopping = resolve })
  const stopGate = new Promise<void>(resolve => { finishStopping = resolve })
  let state: 'running' | 'waiting_approval' | 'failed' = 'running'
  let stops = 0
  const h = harness({
    async inspect() { return { state } },
    async cancel() { stops++; beganStopping(); await stopGate; state = 'failed' },
  })
  t.after(() => { h.service.stop(); finishStopping() })
  await enable(h)
  await h.service.scan()
  await h.service.resume()

  state = 'waiting_approval'
  const oldScan = h.service.scan().catch(() => undefined)
  await stopping
  assert.equal(h.data.occurrences[0]!.status, 'cancelling')
  const restore = h.service.captureUpdateRecovery()
  h.service.stop()
  await restore(async () => undefined)
  assert.equal((await h.service.list()).schedulerState, 'running')
  finishStopping()
  await oldScan
  for (let i = 0; i < 20 && h.data.occurrences[0]!.status === 'cancelling'; i++) {
    await new Promise(resolve => setImmediate(resolve))
    await h.service.scan()
  }

  const run = h.data.occurrences[0]!
  assert.equal(run.status, 'failed')
  assert.equal(run.error?.code, 'SCHEDULED_INTERACTION_UNAVAILABLE')
  assert.equal(run.error?.outcomeUncertain, true)
  assert.deepEqual(run.attempts.at(-1)?.error, run.error)
  assert.equal(stops, 1)
  assert.equal(h.starts, 1)
})

test('runtime timeout requests cancellation and records timeout without task replay', async () => {
  let stopped = false
  let starts = 0
  let remaining!: () => number
  const h = harness({ async launch(_run, guard, budget) { guard(); starts++; remaining = budget },
    async inspect() { return { state: stopped ? 'failed' : 'running' } }, async cancel() { stopped = true } })
  await enable(h); await h.service.scan()
  assert.equal(remaining(), 4 * 3600000)
  h.advance(2000 + 4 * 3600000 - 1); await h.service.scan()
  assert.equal(remaining(), 1)
  assert.equal(h.data.occurrences[0].status, 'running')
  h.advance(2000 + 4 * 3600000); await h.service.scan()
  assert.equal(h.data.occurrences[0].status, 'cancelling')
  await h.service.scan()
  assert.equal(h.data.occurrences[0].status, 'timed_out')
  assert.equal(h.data.occurrences[0].error?.code, 'SCHEDULED_RUN_TIMEOUT')
  assert.equal(starts, 1); h.service.stop()
})

test('slow automatic cancellation does not delay another task or send a duplicate stop', { timeout: 5000 }, async t => {
  let beginCancellation!: () => void
  let finishCancellation!: () => void
  let launchIndependent!: () => void
  const cancelling = new Promise<void>(resolve => { beginCancellation = resolve })
  const cancelGate = new Promise<void>(resolve => { finishCancellation = resolve })
  const independentLaunched = new Promise<void>(resolve => { launchIndependent = resolve })
  let cancellations = 0
  let stopped = false
  const deadline = 2000 + 4 * 3600000
  const h = harness({
    async launch(run) { if (run.input.name === 'Independent') launchIndependent() },
    async inspect(run) { return { state: stopped && run.input.name === 'Slow stop' ? 'failed' : 'running' } },
    async cancel() {
      cancellations++
      beginCancellation()
      await cancelGate
      stopped = true
    },
  })
  t.after(() => { finishCancellation(); h.service.stop() })
  await enable(h, 'slow-stop', { ...input, name: 'Slow stop' })
  await h.service.scan()
  await enable(h, 'pending-while-stopping', { ...input, name: 'Independent', workDir: 'D:/other', scheduledAt: deadline })
  h.advance(deadline)
  const scan = h.service.scan()
  await cancelling
  await independentLaunched
  const slow = h.data.occurrences.find(run => run.input.name === 'Slow stop')!
  const manualCancel = h.service.cancel(slow.id)
  await h.service.scan()
  assert.deepEqual(h.data.occurrences.map(run => run.status), ['cancelling', 'running'])
  assert.equal(cancellations, 1)

  finishCancellation()
  await Promise.all([scan, manualCancel])
  await h.service.scan()
  assert.deepEqual(h.data.occurrences.map(run => run.status), ['timed_out', 'running'])
  assert.equal(cancellations, 1)
})

test('a new automatic trigger is skipped while the same definition is still running', async t => {
  const h = harness()
  t.after(() => h.service.stop())
  const draft = await h.service.create('hourly', { ...input, scheduledAt: 3600000, recurrence: { frequency: 'cron', interval: 1, expression: '0 * * * *', preset: 'hourly' } })
  const planned = await h.service.plan(draft.id, draft.revision)
  await h.service.confirm(draft.id, planned.revision)
  h.advance(3600000); await h.service.scan()
  h.advance(2 * 3600000); await h.service.scan()
  assert.equal(h.starts, 1)
  assert.equal(h.data.occurrences[0].status, 'running')
  assert.equal(h.data.occurrences[1].status, 'missed')
  assert.equal(h.data.occurrences[1].error?.code, 'PREVIOUS_OCCURRENCE_ACTIVE')
  assert.deepEqual(h.data.occurrences[1].attempts, [])
})

test('catch-up inside the 24 hour window creates one late occurrence', async () => {
  const h = harness(); await enable(h)
  h.advance(2000 + 2 * 3600000); await h.service.scan(); await h.service.scan()
  assert.equal(h.starts, 1)
  assert.equal(h.data.occurrences[0].scheduledAt, 2000)
  assert.equal(h.data.occurrences[0].status, 'running')
  h.service.stop()
})

test('recurring definitions stay enabled, advance their deadline, and create one run per due instant', async () => {
  const h = harness()
  const recurring = { ...input, recurrence: { frequency: 'daily' as const, interval: 1 } }
  const task = await h.service.create('daily', recurring)
  const planned = await h.service.plan(task.id, task.revision)
  await h.service.confirm(task.id, planned.revision)
  h.advance(2000)
  await h.service.scan()
  const firstNext = h.data.definitions[0]!.nextRunAt
  assert.equal(h.data.definitions[0]!.enabled, true)
  assert.equal(firstNext, Date.parse('1970-01-02T00:00:02.000Z'))
  await h.service.scan()
  assert.equal(h.data.occurrences.length, 1)
  h.advance(firstNext!)
  await h.service.scan()
  assert.equal(h.data.occurrences.length, 2)
  assert.equal(h.data.definitions[0]!.enabled, true)
  assert.equal(h.data.definitions[0]!.nextRunAt, Date.parse('1970-01-03T00:00:02.000Z'))
  h.service.stop()
})

test('first follow-up retries a transient storage error once and still requires a verified source', async t => {
  let attempts = 0
  const h = harness({}, { repository: {
    async read() {
      if (++attempts !== 2) throw new AppError('PERSISTENCE_ERROR')
      return { definitions: [], occurrences: [] }
    },
    async update() { throw new Error('unexpected write') },
  } })
  t.after(() => h.service.stop())
  await assert.rejects(h.service.followupSource('missing'), { code: 'NOT_FOUND' })
  await assert.rejects(h.service.followupSource('missing'), { code: 'PERSISTENCE_ERROR' })
  assert.equal(attempts, 4)
})

test('applies confirmed output rules only to future recurring occurrences and preserves admitted work authorization', async t => {
  const h = harness({}, { conversationFollowup: async taskId => taskId === 'followup' ? source : undefined })
  t.after(() => h.service.stop())
  const created = await h.service.create('daily-followup', { ...input, recurrence: { frequency: 'daily', interval: 1 } })
  const planned = await h.service.plan(created.id, created.revision)
  const enabled = await h.service.confirm(created.id, planned.revision)
  h.advance(enabled.nextRunAt!)
  await h.service.scan()
  const historical = h.data.occurrences[0]!
  assert.equal(historical.status, 'running')
  await assert.rejects(h.service.followupSource(historical.taskId), { code: 'NOT_FOUND' })
  historical.status = 'completed'
  historical.finishedAt = historical.startedAt
  const source = await h.service.followupSource(historical.taskId)
  assert.deepEqual(source, { taskId: historical.taskId, definitionId: enabled.id, occurrenceId: historical.id })

  h.advance(h.data.definitions[0]!.nextRunAt!)
  await h.service.scan()
  const snapshots = structuredClone(h.data.occurrences)
  assert.deepEqual(snapshots.map(run => run.status), ['completed', 'running'])
  const [past, active] = snapshots
  const before = h.data.definitions[0]!
  assert.equal(scheduledEffectsAuthorized(active!, before), true)
  const rule: ScheduledOutputRequirement = { nodeId: 'employee-work', deliverableId: 'file', kind: 'text-contains', value: 'Regional totals' }
  const request = { conversationTaskId: 'followup', expectedRevision: before.revision, expectedRequirementsRevision: 0, requirements: [rule] }

  await assert.rejects(h.service.applyOutputRequirements({ ...request, conversationTaskId: 'unrelated' }), { code: 'NOT_FOUND' })
  await assert.rejects(h.service.applyOutputRequirements({ ...request, expectedRevision: before.revision - 1 }), { code: 'DRAFT_REVISION_CONFLICT' })
  await assert.rejects(h.service.applyOutputRequirements({ ...request, requirements: [{ ...rule, deliverableId: 'missing' }] }), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(h.service.applyOutputRequirements({ ...request, requirements: [{ ...rule, kind: 'xlsx-sheet' }] }), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(h.service.applyOutputRequirements({ ...request, requirements: [rule, rule] }), { code: 'INVALID_ARGUMENT' })
  assert.deepEqual(h.data.occurrences, snapshots)
  assert.deepEqual(h.data.definitions[0], before)

  const applied = await h.service.applyOutputRequirements(request)
  assert.deepEqual(applied.outputRequirements, [rule])
  assert.equal(applied.outputRequirementsRevision, 1)
  assert.deepEqual(applied, { ...before, outputRequirements: [rule], outputRequirementsRevision: 1, updatedAt: applied.updatedAt })
  assert.deepEqual(h.data.occurrences, snapshots)
  assert.equal(scheduledEffectsAuthorized(active!, applied), true)
  await assert.rejects(h.service.applyOutputRequirements(request), { code: 'CONFLICT' })

  const running = h.data.occurrences.find(run => run.id === active?.id)!
  running.status = 'completed'
  running.finishedAt = running.startedAt
  h.advance(applied.nextRunAt!)
  await h.service.scan()
  assert.deepEqual(h.data.occurrences.find(run => run.id === past?.id), past)
  assert.equal(h.data.occurrences.find(run => run.id === active?.id)?.outputRequirements, undefined)
  const next = h.data.occurrences.find(run => run.scheduledAt === applied.nextRunAt)
  assert.equal(next?.status, 'running')
  assert.deepEqual(next?.outputRequirements, [rule])
  assert.equal(scheduledEffectsAuthorized(next!, applied), true)
  assert.equal(h.plans, 1)
})

test('discards an output update if the signed-in workspace changes while resolving its source conversation', async t => {
  const scope = { memberId: 'm', enterpriseId: 'e' }
  let currentScope = scope
  let resolve!: (value: ScheduledFollowup) => void
  const h = harness({}, { scope: { currentScope: () => currentScope },
    conversationFollowup: () => new Promise(done => { resolve = done }),
  })
  t.after(() => h.service.stop())
  const pending = h.service.applyOutputRequirements({ conversationTaskId: 'followup', expectedRevision: 4, expectedRequirementsRevision: 0, requirements: [] })
  const rejected = assert.rejects(pending, { code: 'AUTH_REQUIRED' })
  currentScope = { ...scope, enterpriseId: 'other' }
  resolve({ taskId: 'task', definitionId: 'schedule', occurrenceId: 'occurrence' })
  await rejected
  assert.deepEqual(h.data, { definitions: [], occurrences: [] })
})

test('multi-employee plans are generated once and the same immutable DAG is reused by recurring occurrences', async () => {
  let planningCalls = 0
  const arrangement: ArrangementWorkPlan = { status: 'ready', kind: 'arrangement', title: 'Research and report', intentAnalysis: null,
    nodes: [
      { id: 'research', subscriptionId: 'sub-a', modelId: 'model-a', title: 'Research', instruction: 'Gather facts', expectedOutput: 'Evidence', deliverables: [{ id: 'evidence', name: 'Evidence', format: 'md', path: 'evidence.md', contentOutline: ['Sources'], acceptanceCriteria: ['Cited'] }], dependsOn: [], skillIds: [], requiresUserConfirmation: false },
      { id: 'report', subscriptionId: 'sub-b', modelId: 'model-b', title: 'Report', instruction: 'Write report', expectedOutput: 'Report', deliverables: [{ id: 'report-file', name: 'Report', format: 'md', path: 'report.md', contentOutline: ['Summary'], acceptanceCriteria: ['Complete'] }], dependsOn: ['research'], skillIds: [], requiresUserConfirmation: false },
    ] }
  const h = harness({}, { arrangementPlanner: async () => { planningCalls++; return arrangement } })
  const recurring = { ...input, mode: 'auto' as const, recurrence: { frequency: 'daily' as const, interval: 1 } }
  const created = await h.service.create('auto-daily', recurring)
  const planned = await h.service.plan(created.id, created.revision)
  assert.equal(planned.plan?.kind, 'arrangement')
  await h.service.confirm(created.id, planned.revision)
  h.advance(2000); await h.service.scan()
  const next = h.data.definitions[0]!.nextRunAt!
  h.advance(next); await h.service.scan()
  assert.equal(planningCalls, 1)
  assert.equal(h.data.occurrences.length, 2)
  assert.deepEqual(h.data.occurrences.map(run => run.plan), [arrangement, arrangement])
  h.service.stop()
})

test('downtime catch-up records each missed cadence point but admits only the latest due run', async () => {
  const h = harness()
  const recurring = { ...input, recurrence: { frequency: 'daily' as const, interval: 1 } }
  const created = await h.service.create('offline-daily', recurring)
  const planned = await h.service.plan(created.id, created.revision)
  await h.service.confirm(created.id, planned.revision)
  h.advance(4 * 86400000 + 2000)
  await h.service.scan()
  const occurrences = h.data.occurrences.filter(run => run.definitionId === created.id)
  assert.equal(occurrences.length, 5)
  assert.equal(occurrences.filter(run => run.status === 'missed').length, 4)
  assert.equal(occurrences.filter(run => run.status === 'running').length, 1)
  assert.equal(occurrences.find(run => run.status === 'running')?.scheduledAt, 4 * 86400000 + 2000)
  h.service.stop()
})

test('very long downtime is coalesced and advances recurrence without failing the scan', async () => {
  const h = harness()
  const recurring = { ...input, recurrence: { frequency: 'daily' as const, interval: 1 } }
  const created = await h.service.create('long-offline-daily', recurring)
  const planned = await h.service.plan(created.id, created.revision)
  await h.service.confirm(created.id, planned.revision)
  h.advance(30 * 365 * 86400000 + 2000)
  await h.service.scan()
  const definition = h.data.definitions.find(item => item.id === created.id)!
  const runs = h.data.occurrences.filter(run => run.definitionId === created.id)
  assert.equal(definition.enabled, true)
  assert.ok(definition.nextRunAt! > h.data.occurrences[0]!.scheduledAt)
  assert.ok(definition.nextRunAt! > 30 * 365 * 86400000 + 2000)
  assert.equal(runs.length, 2)
  assert.ok(runs.some(run => run.error?.code === 'MISFIRE_COALESCED'))
  assert.equal(runs.filter(run => run.status === 'pending').length, 0)
  h.service.stop()
})

test('hourly scheduling survives prolonged downtime and repeated scans without duplicate admission', async () => {
  const h = harness()
  const start = Date.parse('2026-10-20T09:15:00Z')
  const created = await h.service.create('hourly', { ...input, timezone: 'UTC', scheduledAt: start, recurrence: { frequency: 'cron', interval: 1, expression: '15 * * * *', preset: 'hourly' } })
  const planned = await h.service.plan(created.id, created.revision)
  await h.service.confirm(created.id, planned.revision)
  h.advance(start + 2000 * 3600000)
  await h.service.scan(); await h.service.scan()
  assert.equal(h.data.occurrences.length, 2)
  assert.equal(h.starts, 1)
  assert.equal(h.data.definitions[0]!.nextRunAt, start + 2001 * 3600000)
  h.service.stop()
})

test('a settled uncertain failure does not reserve the working directory', async t => {
  const launches: string[] = []
  const h = harness({
    async launch(run) { launches.push(run.id); if (launches.length === 1) throw new Error('uncertain') },
    async conflicts(left, right) { return left.input.workDir === right.input.workDir },
    async hasActiveExecution() { return false },
  })
  t.after(() => h.service.stop())
  await enable(h, 'first'); h.advance(1000)
  await enable(h, 'same-workspace')
  await h.service.scan(); await h.service.scan()
  assert.deepEqual(h.data.occurrences.map(run => run.status), ['failed', 'running'])
  assert.equal(h.data.occurrences[0].error?.outcomeUncertain, true)
  assert.deepEqual(launches, h.data.occurrences.map(run => run.id))
})

test('a new uncertain admission is checked before other schedules can claim conflicting resources', { timeout: 5000 }, async t => {
  let beginAdmission!: () => void
  let failAdmission!: () => void
  const admitting = new Promise<void>(resolve => { beginAdmission = resolve })
  const admissionGate = new Promise<void>(resolve => { failAdmission = resolve })
  const launches: string[] = []
  let active = true
  const h = harness({
    async launch(run) {
      launches.push(run.input.name)
      if (run.input.name !== 'Uncertain') return
      beginAdmission()
      await admissionGate
      throw new Error('admission result unknown')
    },
    async conflicts(left, right) { return left.input.workDir === right.input.workDir },
    async hasActiveExecution(run) { return run.input.name === 'Uncertain' && active },
  })
  t.after(() => { failAdmission(); h.service.stop() })
  await enable(h, 'uncertain-during-scan', { ...input, name: 'Uncertain' })
  await enable(h, 'conflicting-during-scan', { ...input, name: 'Conflicting', scheduledAt: 3000 })
  await enable(h, 'independent-during-scan', { ...input, name: 'Independent', workDir: 'D:/other', scheduledAt: 3000 })
  const firstScan = h.service.scan()
  await admitting
  h.advance(3000)
  const read = h.repository.read
  let readsWithCandidates = 0
  h.repository.read = async scope => {
    const snapshot = await read(scope)
    if (snapshot.occurrences.length === 3 && ++readsWithCandidates === 2) {
      assert.equal(snapshot.occurrences[0].status, 'launching')
      failAdmission()
      await firstScan
      assert.equal(h.data.occurrences[0].error?.outcomeUncertain, true)
    }
    return snapshot
  }
  await h.service.scan()
  assert.deepEqual(launches, ['Uncertain'])

  await h.service.scan()
  assert.deepEqual(launches, ['Uncertain', 'Independent'])
  const conflict = h.data.occurrences.find(run => run.input.name === 'Conflicting')!
  assert.equal(conflict.status, 'waiting_retry')
  active = false
  h.advance(conflict.nextRetryAt!)
  await h.service.scan()
  assert.deepEqual(launches, ['Uncertain', 'Independent', 'Conflicting'])
})

test('a failure during preflight defers only tasks sharing the live execution resources', { timeout: 5000 }, async t => {
  let failAdmission!: () => void
  let finishPreparation!: () => void
  let beganAdmission!: () => void
  let beganPreparation!: () => void
  const admitting = new Promise<void>(resolve => { beganAdmission = resolve })
  const preparing = new Promise<void>(resolve => { beganPreparation = resolve })
  const admissionGate = new Promise<void>(resolve => { failAdmission = resolve })
  const prepareGate = new Promise<void>(resolve => { finishPreparation = resolve })
  const launches: string[] = []
  let holderActive = true
  const h = harness({
    async prepare(run) {
      if (run.input.name === 'Holder') return
      if (run.input.name === 'Conflicting') beganPreparation()
      await prepareGate
    },
    async launch(run) {
      launches.push(run.input.name)
      if (run.input.name !== 'Holder') return
      beganAdmission()
      await admissionGate
      throw new Error('admission result unknown')
    },
    async conflicts(left, right) { return left.input.workDir === right.input.workDir },
    async hasActiveExecution(run) { return run.input.name === 'Holder' && holderActive },
  })
  t.after(() => { h.service.stop(); failAdmission(); finishPreparation() })
  await enable(h, 'holder', { ...input, name: 'Holder' })
  await enable(h, 'conflicting-preflight', { ...input, name: 'Conflicting', scheduledAt: 3000 })
  await enable(h, 'independent-preflight', { ...input, name: 'Independent', workDir: 'D:/other', scheduledAt: 3000 })
  const firstScan = h.service.scan()
  await admitting
  h.advance(3000)
  const secondScan = h.service.scan()
  await preparing
  failAdmission()
  await firstScan
  assert.equal(h.data.occurrences[0]!.error?.outcomeUncertain, true)
  finishPreparation()
  await secondScan

  assert.deepEqual(launches, ['Holder', 'Independent'])
  const conflict = h.data.occurrences.find(run => run.input.name === 'Conflicting')!
  assert.equal(conflict.status, 'waiting_retry')
  assert.equal(conflict.error?.code, 'CONFLICT')
  assert.equal(conflict.attempts.length, 0)
  holderActive = false
  h.advance(conflict.nextRetryAt!)
  await h.service.scan()
  assert.deepEqual(launches, ['Holder', 'Independent', 'Conflicting'])
  assert.equal(h.data.occurrences.find(run => run.id === conflict.id)?.attempts.at(-1)?.number, 1)
})

test('a recurring schedule continues after an uncertain failure once its runtime settles', async t => {
  const launches: string[] = []
  let firstStillRunning = true
  const h = harness({
    async launch(run) { launches.push(run.id); if (launches.length === 1) throw new Error('uncertain admission') },
    async inspect() { return { state: 'completed' } },
    async hasActiveExecution(run) { return run.id === launches[0] && firstStillRunning },
  })
  t.after(() => h.service.stop())
  await enable(h, 'recurring-after-uncertain', { ...input, recurrence: { frequency: 'daily', interval: 1 } })
  await h.service.scan()
  const first = structuredClone(h.data.occurrences[0]!)
  assert.equal(first.status, 'failed')
  assert.equal(first.error?.outcomeUncertain, true)

  const nextAt = h.data.definitions[0]!.nextRunAt!
  h.advance(nextAt)
  await h.service.scan()
  assert.equal(h.data.occurrences[1]!.status, 'waiting_retry')
  assert.deepEqual(launches, [first.id])

  firstStillRunning = false
  h.advance(h.data.occurrences[1]!.nextRetryAt!)
  await h.service.scan(); await h.service.scan()
  assert.deepEqual(h.data.occurrences.map(run => run.status), ['failed', 'completed'])
  assert.deepEqual(h.data.occurrences[0], first)

  h.advance(h.data.definitions[0]!.nextRunAt!)
  await h.service.scan(); await h.service.scan()
  assert.deepEqual(h.data.occurrences.map(run => run.status), ['failed', 'completed', 'completed'])
  assert.deepEqual(launches, h.data.occurrences.map(run => run.id))
  assert.deepEqual(h.data.occurrences[0], first)
})

test('a failed execution is automatically stopped in the background without releasing a live workspace or stacking stops', async t => {
  const launches: string[] = []
  const cancellations: string[] = []
  let active = true
  let finishStopping!: () => void
  const stopping = new Promise<void>(resolve => { finishStopping = resolve })
  const h = harness({
    async launch(run) { launches.push(run.id); if (launches.length === 1) throw new Error('uncertain admission') },
    async conflicts(left, right) { return left.input.workDir === right.input.workDir },
    async hasActiveExecution(run) { return run.id === launches[0] && active },
    async inspect(run) { return { state: !active && run.input.workDir === 'D:/other' ? 'completed' : 'running' } },
    async cancel(run) {
      cancellations.push(run.id)
      if (cancellations.length === 1) throw new Error('temporary cleanup failure')
      await stopping
      active = false
    },
  })
  t.after(() => { finishStopping(); h.service.stop() })
  await enable(h, 'failed-once')
  await h.service.scan()
  const first = structuredClone(h.data.occurrences[0]!)
  assert.equal(first.status, 'failed')
  h.advance(1000)
  await enable(h, 'same-workspace')
  h.advance(1000)
  const other = await enable(h, 'other-workspace', { ...input, workDir: 'D:/other' })
  await h.service.scan()
  assert.deepEqual(cancellations, [first.id])
  assert.equal(h.data.occurrences[1]!.status, 'waiting_retry')
  const independent = h.data.occurrences.find(run => run.definitionId === other.id)!
  assert.equal(independent.status, 'running')

  h.advance(32_000)
  await h.service.scan()
  assert.deepEqual(cancellations, [first.id, first.id])
  h.advance(62_000)
  await h.service.scan()
  assert.deepEqual(cancellations, [first.id, first.id])
  assert.equal(h.data.occurrences[1]!.status, 'waiting_retry')

  finishStopping()
  await stopping
  h.advance(92_000)
  await h.service.scan()
  assert.equal(h.data.occurrences[1]!.status, 'running')
  assert.deepEqual(h.data.occurrences[0], first)
})

test('late cancellation failures cannot overwrite an already settled terminal occurrence', async () => {
  let rejectCancel!: (error: Error) => void
  let completed = false
  const h = harness({ async inspect() { return { state: completed ? 'completed' : 'running' } },
    cancel: () => new Promise<void>((_resolve, reject) => { rejectCancel = reject }) })
  await enable(h); await h.service.scan()
  const cancelling = h.service.cancel(h.data.occurrences[0].id)
  for (let i = 0; !rejectCancel && i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  completed = true; await h.service.scan()
  assert.equal(h.data.occurrences[0].status, 'cancelled')
  rejectCancel(new Error('late transport failure')); await cancelling
  assert.equal(h.data.occurrences[0].status, 'cancelled')
  h.service.stop()
})

test('deleting an active scheduled definition is rejected at the service boundary', async () => {
  const h = harness(); await enable(h); await h.service.scan()
  const definition = h.data.definitions[0]
  await assert.rejects(h.service.pause(definition.id, definition.revision, true))
  assert.equal(h.data.definitions[0].deleted, false)
  h.service.stop()
})
