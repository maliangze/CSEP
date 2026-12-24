import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScheduledTaskStore } from './scheduled-task-store'
import type { ScheduledDefinition } from '../../src/shared/scheduled-tasks'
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

test('mixed native grants, completed receipts and pending retries survive a compatibility reader update', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-scheduled-native-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const scope = { memberId: 'member', enterpriseId: 'enterprise' }
  const store = new ScheduledTaskStore(dir)
  const input: ScheduledDefinition['input'] = { name: 'Report', goal: 'Produce report', subscriptionId: 'sub', modelId: 'model',
    workDir: dir, timezone: 'UTC', scheduledAt: 2000, permissions: { preset: 'workspace-edit', approvalMode: 'auto-approve' } }
  const plan = { status: 'ready' as const, objective: 'Report', instruction: 'Save report', expectedOutput: 'Report',
    deliverables: [{ id: 'report', name: 'Report', format: 'md', path: 'report.md', contentOutline: ['Result'], acceptanceCriteria: ['Result'] }] }
  const legacy = { id: 'legacy', revision: 1, enabled: true, deleted: false, nextRunAt: 2000, plan, planInputKey: 'key',
    input, createdAt: 1, updatedAt: 1 }
  await store.update(scope, data => { data.definitions.push(legacy, { ...legacy, id: 'windows', nativeScriptPolicy: 'windows-v1' }) })
  const original = await store.read(scope)
  await new ScheduledTaskStore(dir).update(scope, data => {
    data.definitions.push({ ...legacy, id: 'mac', nativeScriptPolicy: 'mac-staged-v1' })
    const occurrence = { definitionId: 'mac', revision: 1, nativeScriptPolicy: 'mac-staged-v1' as const, scheduledAt: 2000,
      input, plan, firstEligibleAt: 2000, startDeadline: 3000, nextRetryAt: null, stopReason: null, error: null }
    data.occurrences.push({ ...occurrence, id: 'done', taskId: 'task-1', status: 'completed', startedAt: 2000, finishedAt: 2010,
      attempts: [{ id: 'attempt', number: 1, startedAt: 2000, finishedAt: 2010, status: 'completed', error: null }],
      operations: [{ key: 'a'.repeat(64), replayKey: 'b'.repeat(64), tool: 'publish', target: 'report.md', status: 'succeeded', receipt: 'saved' }] },
    { ...occurrence, id: 'retry', taskId: 'task-2', status: 'pending', attempts: [], startedAt: null, finishedAt: null,
      manualRetry: { kind: 'rerun', sourceRunId: 'done', definitionRevision: 1, inputStrategy: 'snapshot' } })
  })
  const reader = new ScheduledTaskStore(dir)
  const before = await reader.read(scope)
  assert.deepEqual(before.definitions.slice(0, 2), original.definitions)
  assert.deepEqual(before.occurrences.map(run => run.nativeScriptPolicy), ['mac-staged-v1', 'mac-staged-v1'])
  assert.equal(before.occurrences[0].operations?.[0].receipt, 'saved')
  assert.equal(before.occurrences[1].manualRetry?.sourceRunId, 'done')
  await reader.update(scope, data => { data.definitions[2].enabled = false })
  const after = await new ScheduledTaskStore(dir).read(scope)
  assert.deepEqual(after, { ...before, definitions: before.definitions.map(item => item.id === 'mac' ? { ...item, enabled: false } : item) })
  for (const other of [{ ...scope, memberId: 'other' }, { ...scope, enterpriseId: 'other' }]) {
    assert.deepEqual(await reader.read(other), { definitions: [], occurrences: [] })
  }
  const file = reader.file(scope)
  const raw = JSON.parse(await readFile(file, 'utf8'))
  for (const record of [raw.definitions[2], raw.occurrences[0]]) {
    record.nativeScriptPolicy = 'future-unknown'
    const corrupted = JSON.stringify(raw)
    await writeFile(file, corrupted)
    await assert.rejects(reader.read(scope), /定时任务记录无法读取/)
    await assert.rejects(reader.update(scope, () => assert.fail('must not mutate an unreadable snapshot')))
    assert.equal(await readFile(file, 'utf8'), corrupted)
    record.nativeScriptPolicy = 'mac-staged-v1'
  }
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
