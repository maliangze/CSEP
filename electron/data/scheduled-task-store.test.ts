import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScheduledTaskStore } from './scheduled-task-store'
import type { ScheduledDefinition, ScheduledOccurrence } from '../../src/shared/scheduled-tasks'
import type { ScheduledCreation } from '../../src/shared/scheduled-creation'

test('creation change notifications reflect committed revisions and skip unchanged or failed writes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-scheduled-notify-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const scope = { memberId: 'member', enterpriseId: 'enterprise' }
  const notices: Array<Promise<number | undefined>> = []
  const store = new ScheduledTaskStore(dir, changedScope => {
    notices.push(store.read(changedScope).then(state => state.creations?.[0].revision))
  })
  const record: ScheduledCreation = { id: '11111111-1111-4111-8111-111111111111', revision: 1, stage: 'parsing',
    request: { message: 'Create a report', modelId: 'model', workDir: dir, timezone: 'UTC', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } },
    submissionKey: 'key', parsedSubmissionKey: null, definitionSubmissionKey: null, referenceNow: 1,
    messages: [{ role: 'user', content: 'Create a report' }], interpretation: null, definitionId: null, definitionInput: null, error: null, createdAt: 1, updatedAt: 1 }
  await store.update(scope, data => { data.creations = [record] })
  assert.equal(await notices[0], 1)
  await store.update(scope, () => undefined)
  await assert.rejects(store.update(scope, data => { data.creations![0].revision = 0 }))
  assert.equal(notices.length, 1)
  await store.update(scope, data => { data.creations![0].revision = 2 })
  assert.equal(await notices[1], 2)
})

test('pause metadata survives persistence while legacy definitions remain readable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-scheduled-pause-'))
  const scope = { memberId: 'member', enterpriseId: 'enterprise' }
  const store = new ScheduledTaskStore(dir)
  const definition: ScheduledDefinition = { id: 'schedule', revision: 1, enabled: false, deleted: false, nextRunAt: null, plan: null, planInputKey: null, createdAt: 1, updatedAt: 1,
    input: { name: 'Report', goal: 'Produce report', subscriptionId: 'sub', modelId: 'model', workDir: dir, timezone: 'UTC', scheduledAt: 2000, permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } } }
  try {
    await store.update(scope, data => { data.definitions.push(definition) })
    assert.equal((await store.read(scope)).definitions[0].pausedAt, undefined)
    await store.update(scope, data => { data.definitions[0].pausedAt = 1000 })
    assert.equal((await store.read(scope)).definitions[0].pausedAt, 1000)
    assert.equal((await store.read(scope)).definitions.length, 1)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('scheduled store preserves query arguments in failed run history and rejects malformed arguments', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-scheduled-query-args-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const scope = { memberId: 'member', enterpriseId: 'enterprise' }
  const store = new ScheduledTaskStore(dir)
  const run: ScheduledOccurrence = {
    id: 'run', definitionId: 'schedule', revision: 1, scheduledAt: 2000, taskId: 'task',
    input: { name: 'Report', goal: 'Produce report', subscriptionId: 'sub', modelId: 'model', workDir: dir, timezone: 'UTC', scheduledAt: 2000, permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } },
    plan: { status: 'ready', objective: 'Report', instruction: 'Produce report', expectedOutput: 'Report',
      deliverables: [], completionRequirements: [{ kind: 'query', id: 'query', tool: 'dingtalk_execute',
        action: 'aitable record query', args: ['aitable', 'record', 'query', '--table-id', 'table'] }] },
    status: 'failed', firstEligibleAt: 2000, startDeadline: 3000, startedAt: 2000, finishedAt: 2500,
    nextRetryAt: null, error: null, attempts: [], stopReason: null,
  }
  await store.update(scope, () => undefined)
  const envelope = { version: 1, owner: scope, definitions: [], occurrences: [run] }
  await writeFile(store.file(scope), JSON.stringify(envelope))
  assert.deepEqual((await store.read(scope)).occurrences[0].plan.completionRequirements, run.plan.completionRequirements)
  await store.update(scope, () => undefined)
  assert.deepEqual((await store.read(scope)).occurrences[0].plan.completionRequirements, run.plan.completionRequirements)

  const [query] = run.plan.completionRequirements ?? []
  if (query?.kind !== 'query') assert.fail('Expected a query in the historical run')
  const invalid = { ...run, plan: { ...run.plan, completionRequirements: [{ ...query, args: [1] }] } }
  await writeFile(store.file(scope), JSON.stringify({ ...envelope, occurrences: [invalid] }))
  await assert.rejects(store.read(scope), /定时任务记录无法读取/)
})

test('scheduled store serializes mutations and does not hide a corrupt primary behind a backup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-scheduled-'))
  const scope = { memberId: 'member', enterpriseId: 'enterprise' }
  const store = new ScheduledTaskStore(dir)
  try {
    assert.deepEqual(await store.read(scope), { definitions: [], occurrences: [] })
    await store.update(scope, () => undefined)
    await store.update(scope, () => undefined)
    await writeFile(store.file(scope), 'broken')
    await assert.rejects(store.read(scope), /定时任务记录无法读取/)
    await assert.rejects(store.update(scope, () => undefined))
    await rm(store.file(scope))
    await assert.rejects(store.read(scope), /定时任务记录无法读取/)
    assert.deepEqual(await store.read({ ...scope, memberId: 'other' }), { definitions: [], occurrences: [] })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('workspace must already exist, be writable and never follow a replaced execution directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-scheduled-dir-'))
  try {
    const store = new ScheduledTaskStore(dir)
    await assert.rejects(store.prepareWorkspace('relative-directory', 'run'))
    await assert.rejects(store.prepareWorkspace(join(dir, 'missing'), 'run'), { code: 'ENOENT' })
    assert.equal(await store.prepareWorkspace(dir, 'run'), await realpath(join(dir, 'scheduled-run')))
    await assert.rejects(store.prepareWorkspace(dir, '../escape'))
    const other = join(dir, 'other')
    await mkdir(other)
    await symlink(other, join(dir, 'scheduled-link'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(store.prepareWorkspace(dir, 'link'), { code: 'WORKSPACE_INVALID' })
    await writeFile(join(dir, 'scheduled-file'), '')
    await assert.rejects(store.prepareWorkspace(dir, 'file'), { code: 'WORKSPACE_INVALID' })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('uses the real spelling of a Windows scheduled execution directory', { skip: process.platform !== 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-scheduled-case-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const actual = join(dir, 'Scheduled-Run')
  await mkdir(actual)
  const workspace = await new ScheduledTaskStore(dir).prepareWorkspace(dir, 'run')
  assert.equal(workspace, await realpath(actual))
})
