import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { creationAccepted, ScheduledTaskClient, scheduledDefinitionSchema } from './scheduled-task-client'
import type { ArrangementWorkPlan, EmployeeWorkPlan, ScheduledDefinition, ScheduledOccurrence, ScheduledSnapshot } from '../../shared/scheduled-tasks'
import type { ScheduledCreation, ScheduledCreationRequest } from '../../shared/scheduled-creation'

const request: ScheduledCreationRequest = { requestId: '11111111-1111-4111-8111-111111111111', message: 'Every day make a report', modelId: 'model', workDir: 'D:/reports', timezone: 'UTC', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } }
const creation = (revision = 1, stage: ScheduledCreation['stage'] = 'parsing'): ScheduledCreation => ({
  id: request.requestId, revision, stage, request: { message: request.message, modelId: request.modelId, workDir: request.workDir, timezone: request.timezone, permissions: request.permissions },
  submissionKey: 'key', parsedSubmissionKey: null, definitionSubmissionKey: null, referenceNow: 1, messages: [{ role: 'user', content: request.message }], interpretation: null, definitionId: null, definitionInput: null, error: null, createdAt: 1, updatedAt: revision,
})

const snapshot: ScheduledSnapshot = { definitions: [], occurrences: [], schedulerState: 'running' }
function deferredVoid() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
const definition: ScheduledDefinition = {
  id: 'report', revision: 1, enabled: false, deleted: false, nextRunAt: null, planInputKey: null, plan: null, createdAt: 1, updatedAt: 1,
  input: { name: 'Report', goal: 'Produce report', subscriptionId: 'sub', modelId: 'model', workDir: 'D:/reports', scheduledAt: 2000, timezone: 'UTC', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } },
}

test('scheduled plans retain declared connectors but reject unsupported identifiers', () => {
  const plan = { status: 'ready', objective: 'Send', instruction: 'Send', expectedOutput: 'Receipt', deliverables: [] }
  const parse = (requiredConnectors: string[]) => scheduledDefinitionSchema.parse({ ...definition, plan: { ...plan, requiredConnectors } })
  assert.deepEqual(parse(['dingtalk']).plan?.requiredConnectors, ['dingtalk'])
  assert.throws(() => parse(['not-a-connector']))
})

test('refresh removes definitions missing from the persisted list', async () => {
  let definitions = [definition]
  const client = new ScheduledTaskClient(async () => ({ success: true, data: { ...snapshot, definitions } }))
  await client.refresh()
  assert.equal(client.getSnapshot().data?.definitions[0].id, definition.id)
  definitions = []
  await client.refresh()
  assert.deepEqual(client.getSnapshot().data?.definitions, [])
})

test('refresh accepts terminal failure issues on both scheduled occurrences and attempts', async () => {
  const error = { code: 'FILE_MISSING', message: 'Expected file was missing', action: 'fail' } as const
  const data: ScheduledSnapshot = { ...snapshot, definitions: [definition], occurrences: [{
    id: 'occurrence', definitionId: definition.id, taskId: 'task', revision: 1, input: definition.input,
    plan: { status: 'ready', objective: 'Report', instruction: 'Write report', expectedOutput: 'File',
      deliverables: [{ id: 'report', name: 'Report', format: 'txt', path: 'report.txt', contentOutline: [], acceptanceCriteria: [] }] },
    status: 'failed', scheduledAt: 2000, firstEligibleAt: 2000, startDeadline: 3000, startedAt: 2000, finishedAt: 2001,
    nextRetryAt: null, stopReason: null, error,
    operations: [{ key: 'a'.repeat(64), tool: 'dingtalk_execute', target: '测试帐号', status: 'not-executed', reason: 'target-unverified' }],
    actionResults: [{ index: 0, status: 'unknown' }],
    attempts: [{ id: 'attempt', number: 1, startedAt: 2000, finishedAt: 2001, status: 'failed', error }],
  }] }
  const client = new ScheduledTaskClient(async () => ({ success: true, data }))
  await client.refresh()
  assert.equal(client.getSnapshot().error, null)
  assert.deepEqual(client.getSnapshot().data, { ...data, creations: [] })
})

test('refresh retains deletion markers and cannot downgrade a known definition revision', async () => {
  let definitions = [definition]
  const client = new ScheduledTaskClient(async () => ({ success: true, data: { ...snapshot, definitions } }))
  await client.refresh()
  const deleted = { ...definition, revision: 2, deleted: true }
  definitions = [deleted]
  await client.refresh()
  assert.deepEqual(client.getSnapshot().data?.definitions, [deleted])
  definitions = [definition]
  await client.refresh()
  assert.deepEqual(client.getSnapshot().data?.definitions, [deleted])
})

test('refresh merges schedule and requirements revisions independently, including clearing all requirements', async () => {
  const rule = { nodeId: 'employee-work', deliverableId: 'report', kind: 'text-contains' as const, value: 'Summary' }
  let incoming: ScheduledDefinition = { ...definition, outputRequirements: [rule], outputRequirementsRevision: 1 }
  const client = new ScheduledTaskClient(async () => ({ success: true, data: { ...snapshot, definitions: [incoming] } }))
  await client.refresh()
  incoming = { ...definition, revision: 2, enabled: true }
  await client.refresh()
  assert.deepEqual(client.getSnapshot().data?.definitions, [{ ...incoming, outputRequirements: [rule], outputRequirementsRevision: 1 }])
  client.acceptDefinition({ ...definition, outputRequirements: [], outputRequirementsRevision: 2 })
  await client.refresh()
  assert.deepEqual(client.getSnapshot().data?.definitions, [{ ...incoming, outputRequirements: [], outputRequirementsRevision: 2 }])
})

test('a late list response cannot discard a definition accepted after that read began', async () => {
  let finish!: (value: { success: true; data: ScheduledSnapshot }) => void
  let reads = 0
  const client = new ScheduledTaskClient(() => ++reads === 1 ? Promise.resolve({ success: true, data: snapshot }) : new Promise(resolve => { finish = resolve }))
  await client.refresh()
  const pending = client.refresh()
  client.acceptDefinition(definition)
  finish({ success: true, data: snapshot })
  await pending
  assert.deepEqual(client.getSnapshot().data?.definitions, [definition])
})

test('automatic arrangement snapshots retain their kind and node dependencies at the renderer boundary', () => {
  const definition = { id: 'auto', revision: 1, enabled: false, deleted: false, nextRunAt: null, planInputKey: 'key', createdAt: 1, updatedAt: 1,
    input: { mode: 'auto', name: 'Report', goal: 'Research', subscriptionId: 'sub', modelId: 'model', workDir: 'D:/reports', scheduledAt: 2000, timezone: 'UTC', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } },
    plan: { status: 'ready', kind: 'arrangement', title: 'Research', intentAnalysis: null, nodes: [{ id: 'research', subscriptionId: 'sub', modelId: 'model', title: 'Research', instruction: 'Produce file', expectedOutput: 'File', dependsOn: [], skillIds: [], requiresUserConfirmation: false, deliverables: [{ id: 'file', name: 'File', format: 'md', path: 'file.md', contentOutline: ['Summary'], acceptanceCriteria: ['Sources'] }] }] } }
  assert.deepEqual(scheduledDefinitionSchema.parse(definition).plan, definition.plan)
  assert.equal(scheduledDefinitionSchema.parse({ ...definition, pausedAt: 12 }).pausedAt, 12)
})
test('renderer snapshot accepts no-file scheduled work and preserves completion evidence', async () => {
  const query = { kind: 'query' as const, id: 'stock-query', tool: 'aitable_execute', action: 'aitable record query' }
  const action = { kind: 'action' as const, id: 'notify', tool: 'dingtalk_execute', action: 'chat +messages-send', target: 'Operations' }
  const noFileEmployee = { status: 'ready' as const, kind: 'employee' as const, objective: 'Check stock', instruction: 'Query stock and notify when needed', expectedOutput: 'Completed query and notification', deliverables: [], completionRequirements: [query, action] }
  const arranged = { status: 'ready' as const, kind: 'arrangement' as const, title: 'Daily stock check', intentAnalysis: null,
    completionRequirements: [query, action], nodes: [{ id: 'check', subscriptionId: 'sub', modelId: 'model', title: 'Check stock', instruction: 'Query stock', expectedOutput: 'Stock status', dependsOn: [], skillIds: [], requiresUserConfirmation: false, deliverables: [] }] }
  const noFileDefinition = { ...definition, plan: noFileEmployee }
  const noFileArrangement = { ...definition, id: 'arrangement', plan: arranged }
  const occurrence = { id: 'run', definitionId: definition.id, revision: 1, scheduledAt: 2000, taskId: 'task', input: definition.input,
    plan: noFileEmployee, status: 'completed' as const, firstEligibleAt: 2000, startDeadline: 3000, startedAt: 2000, finishedAt: 2100,
    nextRetryAt: null, error: null, stopReason: null, attempts: [], queryEvidence: [{ id: query.id, key: 'a'.repeat(64), conditions: [{ actionId: action.id, met: false }] }] }
  const data: ScheduledSnapshot = { ...snapshot, definitions: [noFileDefinition, noFileArrangement], occurrences: [occurrence, { ...occurrence, id: 'arranged-run', definitionId: noFileArrangement.id, plan: arranged }] }
  const client = new ScheduledTaskClient(async () => ({ success: true, data }))

  await client.refresh()

  assert.equal(client.getSnapshot().error, null)
  assert.deepEqual(client.getSnapshot().data, { ...data, creations: [] })
})
const rendererFile = { id: 'file', name: 'File', format: 'txt', path: 'file.txt', contentOutline: ['Summary'], acceptanceCriteria: ['Complete'] }
const rendererEmployeePlan: EmployeeWorkPlan = { status: 'ready', objective: 'Query', instruction: 'Query stock', expectedOutput: 'Stock status', deliverables: [] }
const rendererArrangementPlan: ArrangementWorkPlan = { status: 'ready', kind: 'arrangement', title: 'Stock', intentAnalysis: null,
  nodes: [{ id: 'query', subscriptionId: 'sub', modelId: 'model', title: 'Query', instruction: 'Query stock', expectedOutput: 'Stock status',
    dependsOn: [], skillIds: [], requiresUserConfirmation: false, deliverables: [] },
  { id: 'report', subscriptionId: 'sub', modelId: 'model', title: 'Report', instruction: 'Write report', expectedOutput: 'File',
    dependsOn: ['query'], skillIds: [], requiresUserConfirmation: false, deliverables: [rendererFile] }] }

test('refresh accepts no-file definitions and history independently alongside file tasks', async t => {
  for (const [kind, plan] of [['employee', rendererEmployeePlan], ['arrangement', rendererArrangementPlan]] as const) {
    for (const source of ['definitions', 'occurrences'] as const) await t.test(`${kind} ${source}`, async () => {
      const occurrence: ScheduledOccurrence = { id: 'history', definitionId: definition.id, taskId: 'task', revision: 1, input: definition.input,
        plan, status: 'completed', scheduledAt: 2000, firstEligibleAt: 2000, startDeadline: 3000, startedAt: 2000, finishedAt: 2100,
        nextRetryAt: null, stopReason: null, error: null, attempts: [] }
      const data: ScheduledSnapshot = { ...snapshot, definitions: [{ ...definition, plan: { ...rendererEmployeePlan, deliverables: [rendererFile] } },
        ...(source === 'definitions' ? [{ ...definition, id: 'no-files', plan }] : [])], occurrences: source === 'occurrences' ? [occurrence] : [] }
      const client = new ScheduledTaskClient(async () => ({ success: true, data }))
      await client.refresh()
      assert.equal(client.getSnapshot().error, null)
      assert.deepEqual(client.getSnapshot().data, { ...data, creations: [] })
      const result = await client.command(async () => ({ success: true, data: scheduledDefinitionSchema.parse({ ...definition, plan }) }), { id: definition.id, action: 'plan' })
      assert.equal(result?.success, true)
      assert.deepEqual(result?.data?.plan, plan)
      assert.equal(client.getSnapshot().error, null)
      assert.equal(client.getSnapshot().taskCommands.size, 0)
    })
  }
})

test('renderer keeps delivery bounds and rejects invalid definitions and history', async t => {
  const files = Array.from({ length: 32 }, (_, index) => ({ ...rendererFile, id: `f${index}`, path: `${index}.txt` }))
  for (const kind of ['employee', 'arrangement'] as const) {
    const withDeliverables = (deliverables: unknown) => kind === 'employee'
      ? { ...rendererEmployeePlan, deliverables }
      : { ...rendererArrangementPlan, nodes: [{ ...rendererArrangementPlan.nodes[0], deliverables }] }
    assert.equal(scheduledDefinitionSchema.safeParse({ ...definition, plan: withDeliverables(files) }).success, true)
    for (const [reason, deliverables] of [['missing', undefined], ['malformed', [{}]], ['too many', [...files, rendererFile]]] as const) {
      await t.test(`${kind} ${reason}`, async () => {
        const plan = withDeliverables(deliverables)
        assert.equal(scheduledDefinitionSchema.safeParse({ ...definition, plan }).success, false)
        const invalidHistory = { ...snapshot, definitions: [definition], occurrences: [{
          id: 'history', definitionId: definition.id, taskId: 'task', revision: 1, input: definition.input, plan,
          status: 'completed', scheduledAt: 2000, firstEligibleAt: 2000, startDeadline: 3000, startedAt: 2000, finishedAt: 2100,
          nextRetryAt: null, stopReason: null, error: null, attempts: [],
        }] } as unknown as ScheduledSnapshot
        const client = new ScheduledTaskClient(async () => ({ success: true, data: invalidHistory }))
        await client.refresh()
        assert.equal(client.getSnapshot().data, null)
        assert.equal(client.getSnapshot().error, '无法刷新定时任务，请重新加载。')
      })
    }
  }
  assert.equal(scheduledDefinitionSchema.safeParse({ ...definition, plan: { ...rendererArrangementPlan, nodes: [] } }).success, false)
})
test('command success survives a subsequent refresh failure and keeps the created ID', async () => {
  const client = new ScheduledTaskClient(async () => { throw new Error('private transport error') })
  const result = await client.command(async () => ({ success: true, data: { id: 'saved-id' } }))
  assert.equal(result?.data?.id, 'saved-id')
  assert.equal(client.getSnapshot().error, '无法刷新定时任务，请重新加载。')
  assert.equal(client.getSnapshot().busy, false)
})
test('late pre-command list responses cannot overwrite newer state', async () => {
  let finish!: (value: { success: true; data: ScheduledSnapshot }) => void
  let reads = 0
  const client = new ScheduledTaskClient(() => ++reads === 1 ? new Promise(resolve => { finish = resolve }) : Promise.resolve({ success: true, data: snapshot }))
  const old = client.refresh()
  await client.command(async () => ({ success: true }))
  finish({ success: true, data: { ...snapshot, schedulerState: 'stopped' } })
  await old
  assert.equal(client.getSnapshot().data?.schedulerState, 'running')
})
test('global commands are serialized and malformed list snapshots fail closed', async () => {
  let finish!: () => void
  const client = new ScheduledTaskClient(async () => ({ success: true, data: { definitions: 'invalid' } as unknown as ScheduledSnapshot }))
  let calls = 0
  const first = client.command(async () => { calls++; await new Promise<void>(resolve => { finish = resolve }); return { success: true } })
  assert.equal(await client.command(async () => { calls++; return { success: true } }), null)
  finish(); await first
  assert.equal(calls, 1)
  assert.equal(client.getSnapshot().data, null)
  assert.ok(client.getSnapshot().error)
})
test('planning one task does not lock another, and a late stale list cannot undo its deletion', async () => {
  const other = { ...definition, id: 'other' }
  const deleted = { ...other, revision: 2, deleted: true }
  const stale = { ...snapshot, definitions: [definition, other] }
  const client = new ScheduledTaskClient(async () => ({ success: true, data: stale }))
  await client.refresh()
  const gate = deferredVoid()
  const planning = client.command(async () => {
    await gate.promise
    client.acceptDefinition({ ...definition, revision: 2 })
    return { success: true }
  }, { id: definition.id, action: 'plan' })
  const duplicate = () => { assert.fail('A conflicting command for the same task must not be sent') }
  assert.equal(await client.command(duplicate, { id: definition.id, action: 'plan' }), null)
  assert.equal(await client.command(duplicate, { id: definition.id, action: 'save' }), null)
  assert.equal(client.getSnapshot().busy, false)
  assert.equal(client.getSnapshot().taskCommands.get(definition.id)?.action, 'plan')

  const deletion = await client.command(async () => {
    client.acceptDefinition(deleted)
    return { success: true }
  }, { id: other.id, action: 'delete' })
  assert.equal(deletion?.success, true)
  assert.deepEqual(client.getSnapshot().data?.definitions.find(item => item.id === other.id), deleted)
  assert.equal(client.getSnapshot().taskCommands.get(definition.id)?.pending, true)
  assert.equal(client.getSnapshot().taskCommands.has(other.id), false)

  gate.resolve()
  await planning
  assert.deepEqual(client.getSnapshot().data?.definitions, [{ ...definition, revision: 2 }, deleted])
  assert.equal(client.getSnapshot().taskCommands.size, 0)
})

test('a failed plan keeps its error on that task and does not clear another pending command', async () => {
  const client = new ScheduledTaskClient(async () => ({ success: true, data: snapshot }))
  const gate = deferredVoid()
  const editing = client.command(async () => { await gate.promise; return { success: true } }, { id: 'other', action: 'save' })
  await client.command(async () => ({ success: false, error: { message: '无法生成这项计划。' } }), { id: definition.id, action: 'plan' })
  await client.refresh()
  assert.equal(client.getSnapshot().error, null)
  assert.deepEqual(client.getSnapshot().taskCommands.get(definition.id), { action: 'plan', pending: false, error: '无法生成这项计划。' })
  assert.equal(client.getSnapshot().taskCommands.get('other')?.pending, true)
  gate.resolve()
  await editing
  assert.equal(client.getSnapshot().taskCommands.get(definition.id)?.error, '无法生成这项计划。')
  await client.command(async () => ({ success: true }), { id: definition.id, action: 'plan' })
  assert.equal(client.getSnapshot().taskCommands.size, 0)
})

test('disposing a client ignores outstanding reads and never notifies subscribers', async () => {
  let finish!: (value: { success: true; data: ScheduledSnapshot }) => void
  const client = new ScheduledTaskClient(() => new Promise(resolve => { finish = resolve }))
  let notifications = 0
  client.subscribe(() => notifications++)
  const read = client.refresh()
  client.dispose()
  const before = notifications
  finish({ success: true, data: snapshot }); await read
  assert.equal(notifications, before)
  assert.equal(client.getSnapshot().data, null)
})

test('a scoped command cannot return into a different workspace after its follow-up read', async () => {
  const started = deferredVoid()
  let finish!: (value: { success: true; data: ScheduledSnapshot }) => void
  const client = new ScheduledTaskClient(() => { started.resolve(); return new Promise(resolve => { finish = resolve }) })
  const saving = client.command(async () => ({ success: true, data: definition }), { id: definition.id, action: 'save' })
  await started.promise
  client.dispose()
  finish({ success: true, data: snapshot })
  assert.equal(await saving, null)
})

test('a persisted definition stays visible if its follow-up read fails', async () => {
  let reads = 0
  const client = new ScheduledTaskClient(async () => { if (++reads > 1) throw Error('offline'); return { success: true, data: snapshot } })
  await client.refresh()
  const saved = { id: 'persisted', revision: 1 } as ScheduledDefinition
  await client.command(async () => { client.acceptDefinition(saved); return { success: true, data: saved } })
  assert.equal(client.getSnapshot().data?.definitions[0].id, 'persisted')
  assert.ok(client.getSnapshot().error)
})

test('polling does not hide command failures, and unexpected transport messages stay private', async () => {
  const client = new ScheduledTaskClient(async () => ({ success: true, data: snapshot }))
  await client.command(async () => ({ success: false, error: { message: '配置已变化，请刷新。' } }))
  await client.refresh()
  assert.equal(client.getSnapshot().error, '配置已变化，请刷新。')
  await client.refresh(true)
  assert.equal(client.getSnapshot().error, null)
  await client.command(async () => { throw Error('private credentials') })
  assert.ok(client.getSnapshot().error)
  assert.doesNotMatch(client.getSnapshot().error!, /private credentials/)
})

test('creation progress polls while a command is waiting and ignores a late lower revision reply', async () => {
  let finish!: (value: { success: true; data: ScheduledCreation }) => void
  const client = new ScheduledTaskClient(async () => ({ success: true, data: { ...snapshot, creations: [creation(3, 'cancelled')] } }))
  const sending = client.submitCreation(request, () => new Promise(resolve => { finish = resolve }))
  await client.refresh()
  assert.equal(client.getSnapshot().data?.creations?.[0].stage, 'cancelled')
  finish({ success: true, data: creation(1) }); await sending
  assert.equal(client.getSnapshot().data?.creations?.[0].revision, 3)
  assert.equal(client.getSnapshot().data?.creations?.[0].stage, 'cancelled')
})

test('everything stays in creation progress until the enabled definition can be shown with the completed record', async () => {
  const enabling = { ...creation(4, 'enabling'), definitionId: definition.id }
  const completed = { ...enabling, stage: 'completed' as const, revision: 5 }
  let data = { ...snapshot, definitions: [definition], creations: [enabling] }
  const client = new ScheduledTaskClient(async () => ({ success: true, data }))
  await client.refresh()
  let finish!: (value: { success: true; data: ScheduledCreation }) => void
  const sending = client.submitCreation(request, () => new Promise(resolve => { finish = resolve }))
  assert.equal(client.getSnapshot().pendingCreations[0]?.sending, true)
  const pairs: Array<[string | undefined, boolean | undefined]> = []
  client.subscribe(() => {
    const current = client.getSnapshot().data
    pairs.push([current?.creations?.[0].stage, current?.definitions[0].enabled])
  })
  data = { ...snapshot, definitions: [{ ...definition, enabled: true, revision: 2 }], creations: [completed] }
  finish({ success: true, data: completed })
  await sending
  assert.ok(pairs.every(([stage, enabled]) => stage !== 'completed' || enabled))
  assert.deepEqual(pairs.at(-1), ['completed', true])
  assert.deepEqual(client.getSnapshot().pendingCreations, [])
})

test('ordinary commands do not suppress progress polling', async () => {
  let finish!: () => void
  let reads = 0
  const client = new ScheduledTaskClient(async () => { reads++; return { success: true, data: snapshot } })
  const command = client.command(async () => { await new Promise<void>(resolve => { finish = resolve }); return { success: true } })
  await client.refresh()
  assert.equal(reads, 1)
  finish(); await command
})

test('lost submission responses retain the exact request for retry without leaking transport errors', async () => {
  const client = new ScheduledTaskClient(async () => ({ success: true, data: snapshot }))
  await client.submitCreation(request, async () => { throw Error('secret') })
  assert.deepEqual(client.getSnapshot().pendingCreations[0].request, request)
  assert.doesNotMatch(client.getSnapshot().pendingCreations[0].error!, /secret/)
  let received: ScheduledCreationRequest | undefined
  await client.submitCreation(request, async value => { received = value; return { success: true, data: creation(2, 'needs_input') } })
  assert.deepEqual(received, request)
  assert.equal(client.getSnapshot().pendingCreations.length, 0)
})

test('polling resolves an accepted request after its response is lost, but not an older clarification', async () => {
  let current = creation(2, 'needs_input')
  const client = new ScheduledTaskClient(async () => ({ success: true, data: { ...snapshot, creations: [current] } }))
  const reply = { ...request, expectedRevision: 2, message: 'At nine in the morning' }
  await client.submitCreation(reply, async () => { throw Error('lost') })
  await client.refresh()
  assert.equal(client.getSnapshot().pendingCreations.length, 1)
  current = { ...creation(3, 'planning'), messages: [...current.messages, { role: 'user', content: reply.message }] }
  await client.refresh()
  assert.equal(client.getSnapshot().pendingCreations.length, 0)
})

test('creation acceptance survives stale list snapshots and invalid creation payloads fail closed', async () => {
  const client = new ScheduledTaskClient(async () => ({ success: true, data: snapshot }))
  client.acceptCreation(creation(4, 'completed'))
  await client.refresh()
  assert.equal(client.getSnapshot().data?.creations?.[0].stage, 'completed')
  await client.submitCreation({ ...request, requestId: '22222222-2222-4222-8222-222222222222' }, async () => ({ success: true, data: { id: request.requestId } as ScheduledCreation }))
  assert.ok(client.getSnapshot().pendingCreations[0].error)
  assert.equal(client.getSnapshot().data?.creations?.[0].revision, 4)
})

test('a matching message cannot resolve a settings-only change against an old record', () => {
  const current = creation(3, 'failed')
  assert.equal(creationAccepted(current, request), true)
  for (const changed of [
    { ...request, modelId: 'other' }, { ...request, workDir: 'D:/private' }, { ...request, timezone: 'Asia/Shanghai' },
    { ...request, permissions: { ...request.permissions, preset: 'full-local' as const } },
    { ...request, permissions: { ...request.permissions, approvalMode: 'auto-approve' as const } },
    { ...request, execution: { mode: 'auto' as const } },
  ]) assert.equal(creationAccepted(current, changed), false)
  const execution = { mode: 'employee', subscriptionId: 'selected' } as const
  const selected = { ...current, request: { ...current.request, execution } }
  assert.equal(creationAccepted(selected, { ...request, execution }), true)
  assert.equal(creationAccepted(selected, { ...request, execution: { ...execution, subscriptionId: 'other' } }), false)
})

test('persisted cancellation wins over a late submit reply and a late submit failure', async () => {
  for (const failure of [true, false]) {
    let finish!: (value: { success: boolean; data?: ScheduledCreation; error?: { message: string } }) => void
    const client = new ScheduledTaskClient(async () => ({ success: true, data: snapshot }))
    const sending = client.submitCreation(request, () => new Promise(resolve => { finish = resolve }))
    client.acceptCreation(creation(1))
    await client.cancelCreation(creation(1), async () => ({ success: true, data: creation(2, 'cancelled') }))
    finish(failure ? { success: false, error: { message: 'late failure' } } : { success: true, data: creation(1) })
    await sending
    assert.equal(client.getSnapshot().data?.creations?.[0].stage, 'cancelled')
    assert.equal(client.getSnapshot().pendingCreations.length, 0)
  }
})

test('an accepted failed creation clears transient retry state and remains durably visible', async () => {
  const retained = new Map()
  const client = new ScheduledTaskClient(async () => ({ success: true, data: { ...snapshot, creations: [creation(2, 'failed')] } }), retained)
  await client.submitCreation(request, async () => { throw Error('lost') })
  await client.refresh()
  assert.equal(client.getSnapshot().pendingCreations.length, 0)
  assert.equal(retained.size, 0)
  assert.equal(client.getSnapshot().data?.creations?.[0].stage, 'failed')
})

test('deleted progress wins over stale polls and lost submission responses, including after remount', async () => {
  const original = creation(2, 'failed')
  const deleted = { ...original, revision: 3, deleted: true as const }
  let incoming = original
  const read = async () => ({ success: true, data: { ...snapshot, creations: [incoming] } })
  const pending = new Map()
  const client = new ScheduledTaskClient(read, pending)
  await client.refresh()
  let reject!: (error: Error) => void
  const submitting = client.submitCreation(request, () => new Promise((_resolve, fail) => { reject = fail }))
  assert.equal(await client.deleteCreation(original, async () => ({ success: true, data: original })), null)
  assert.deepEqual(client.getSnapshot().data?.creations, [original])
  let finishDelete!: (value: { success: boolean; data: ScheduledCreation }) => void
  const deletion = client.deleteCreation(original, () => new Promise(resolve => { finishDelete = resolve }))
  assert.deepEqual(client.getSnapshot().deletingCreations, [original.id])
  assert.equal(await client.deleteCreation(original, async () => assert.fail('Repeated click must not issue a second deletion')), null)
  finishDelete({ success: true, data: deleted })
  await deletion
  assert.deepEqual(client.getSnapshot().deletingCreations, [])
  reject(Error('late reply'))
  await submitting
  await client.refresh()
  assert.deepEqual(client.getSnapshot().data?.creations, [deleted])
  assert.equal(client.getSnapshot().pendingCreations.length, 0)
  incoming = deleted
  const reopened = new ScheduledTaskClient(read, pending)
  await reopened.refresh()
  assert.deepEqual(reopened.getSnapshot().data?.creations, [deleted])
  assert.equal(reopened.getSnapshot().pendingCreations.length, 0)
})
