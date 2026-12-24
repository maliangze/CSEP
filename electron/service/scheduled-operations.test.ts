import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { ScheduledOperations, scheduledOperationIssue } from './scheduled-operations'
import { scheduledCompletionIssue } from '../../src/shared/scheduled-assessment'
import type { ScheduledRepository } from '../data/scheduled-task-store'
import type { ScheduledDefinition, ScheduledOccurrence } from '../../src/shared/scheduled-tasks'

test('pre-dispatch connection failures can be checked again, while uncertain writes never dispatch twice', async () => {
  const owner = { enterpriseId: 'enterprise', memberId: 'member' }
  const definition = { id: 'definition', revision: 1, deleted: false, pausedAt: null } as ScheduledDefinition
  const run = { id: 'occurrence', definitionId: definition.id, revision: 1, taskId: 'task', status: 'running',
    stopReason: null, operations: [] } as unknown as ScheduledOccurrence
  const data = { definitions: [definition], occurrences: [run] } as never
  const repository = {
    async read() { return data },
    async update(_scope: typeof owner, mutate: (value: typeof data) => unknown) { return mutate(data) },
  } as unknown as ScheduledRepository
  const operations = new ScheduledOperations(repository, () => owner)
    .bind(owner, { definitionId: definition.id, occurrenceId: run.id }, run.taskId, `${run.id}:${run.revision}`)
  const failure = { text: '连接器暂时不可用', isError: true, notExecuted: true, scheduledReason: 'connection-unavailable' } as const
  let attempts = 0
  const submit = () => operations.submit('feishu_execute', { identity: ['send', { body: 'same' }] }, undefined, async () => {
    attempts++
    return attempts === 1 ? failure : { text: 'sent', isError: false }
  })
  assert.equal((await submit()).scheduledReason, 'connection-unavailable')
  assert.equal((await submit()).text, 'sent')
  assert.equal(attempts, 2)

  const uncertainIdentity = { identity: ['send', { body: 'uncertain' }] }
  const uncertain = await operations.submit('feishu_execute', uncertainIdentity, undefined, async () => {
    attempts++
    return { text: 'result unknown', isError: true, executionUncertain: true as const }
  })
  assert.equal(uncertain.executionUncertain, true)
  const second = await operations.submit('feishu_execute', uncertainIdentity, undefined, async () => {
    attempts++
    return { text: 'must not dispatch', isError: false }
  })
  assert.equal(second.executionUncertain, true)
  assert.equal(attempts, 3)
})

test('legacy connection failures cannot mask later matching submissions in the same occurrence', async () => {
  const owner = { enterpriseId: 'e', memberId: 'm' }
  const run = { id: 'run', definitionId: 'def', revision: 1, taskId: 'task', status: 'running' } as ScheduledOccurrence
  const data = { definitions: [{ id: 'def', revision: 1 }], occurrences: [run] } as never
  const tools = new ScheduledOperations({ async read() { return data }, async update(_scope, mutate) { return mutate(data) } }, () => owner)
    .bind(owner, { definitionId: 'def', occurrenceId: 'run' }, 'task', 'run:1')
  const message = (path: string) => ({ identity: ['send', path], replayIdentity: ['same message'] })
  // Older versions saved separate entries for the same attachment under different paths.
  await tools.submit('mail_assistant_execute', message('a'), undefined, async () =>
    ({ text: 'offline', isError: true, notExecuted: true, scheduledReason: 'connection-unavailable' }))
  await tools.submit('mail_assistant_execute', message('b'), undefined, async () => ({ text: 'sent', isError: false }))
  const recorded = run.operations![1]!
  let calls = 0
  for (const status of ['succeeded', 'submitting', 'unknown', 'failed'] as const) {
    recorded.status = status
    const before = structuredClone(run.operations)
    for (const path of ['b', 'a', 'c']) {
      const result = await tools.submit('mail_assistant_execute', { ...message(path), occurrenceScoped: true }, undefined,
        async () => { calls++; return { text: 'duplicate', isError: false } })
      assert.equal(calls, 0, status)
      assert.equal(result.isError, status !== 'succeeded')
      assert.equal(!!result.executionUncertain, status === 'submitting' || status === 'unknown')
      assert.deepEqual(run.operations, before)
    }
  }
})

test('only occurrence-scoped submissions bypass previous uncertain outcomes and legacy blocks', async () => {
  const owner = { enterpriseId: 'e', memberId: 'm' }
  const definition = { id: 'def', revision: 1 } as ScheduledDefinition
  const data = { definitions: [definition], occurrences: [] as ScheduledOccurrence[] }
  const repository = { async read() { return data }, async update(_scope: typeof owner, mutate: (value: typeof data) => unknown) { return mutate(data) } } as unknown as ScheduledRepository
  const operations = new ScheduledOperations(repository, () => owner)
  let calls = 0
  const submit = (id: string, occurrenceScoped?: true, uncertain = false) => {
    if (!data.occurrences.some(run => run.id === id)) data.occurrences.push({ id, taskId: id, definitionId: 'def', revision: 1, status: 'running' } as ScheduledOccurrence)
    return operations.bind(owner, { definitionId: 'def', occurrenceId: id }, id, `${id}:1`)
      .submit('connector_execute', { identity: ['write'], replayIdentity: ['write'], occurrenceScoped }, undefined, async () => {
        calls++
        return uncertain ? { text: 'unknown', isError: true, executionUncertain: true } : { text: 'ok', isError: false }
      })
  }
  assert.equal((await submit('first', undefined, true)).executionUncertain, true)
  assert.equal((await submit('second')).scheduledReason, 'previous-submission-uncertain')
  assert.equal(calls, 1)
  assert.equal((await submit('second', true)).isError, false)
  assert.equal((await submit('second', true)).isError, false)
  assert.equal((await submit('third', true)).isError, false)
  assert.equal((await submit('fourth')).scheduledReason, 'previous-submission-uncertain')
  assert.equal(calls, 3)
  assert.equal(data.occurrences[0]?.operations?.[0]?.status, 'unknown')
})

test('conditions require a successful business query and a typed value, never a model claim', async () => {
  const owner = { enterpriseId: 'e', memberId: 'm' }
  const run = { id: 'run', definitionId: 'def', revision: 1, taskId: 'task', status: 'running',
    plan: { status: 'ready', deliverables: [], completionRequirements: [
      { kind: 'query', id: 'stock', tool: 'dingtalk_execute', action: 'aitable record query' },
      { kind: 'action', id: 'send', tool: 'dingtalk_execute', action: 'chat +dm', target: '张三',
        when: { queryId: 'stock', path: ['records', '0', 'stock'], operator: 'lt', value: 100 } },
    ] } } as unknown as ScheduledOccurrence
  const data = { definitions: [{ id: 'def', revision: 1 }], occurrences: [run] } as never
  const tools = new ScheduledOperations({ async read() { return data }, async update(_scope, mutate) { return mutate(data) } }, () => owner)
    .bind(owner, { definitionId: 'def', occurrenceId: 'run' }, 'task', 'run:1')
  const readStock = async (stock: unknown, isError = false) => tools.recordQuery!('dingtalk_execute', 'aitable record query',
    { text: JSON.stringify({ records: [{ stock, privateData: 'secret value' }] }), isError })
  let sent = 0
  const notify = () => tools.submit('dingtalk_execute', { identity: ['send'], target: '张三', dingTalkAction: 'chat +dm' }, undefined,
    async () => { sent++; return { text: 'OK', isError: false } })
  assert.equal((await notify()).notExecuted, true)
  await readStock(150, true)
  assert.equal((await notify()).notExecuted, true)
  assert.equal(await tools.issue(true), undefined)
  await readStock(undefined)
  assert.equal((await notify()).notExecuted, true)
  assert.equal(await tools.issue(true), undefined)
  await readStock('150')
  assert.equal((await notify()).notExecuted, true)
  assert.equal(await tools.issue(true), undefined)
  await readStock(150)
  assert.equal((await notify()).notExecuted, true)
  assert.equal(sent, 0)
  assert.equal(run.operations?.length ?? 0, 0)
  assert.equal(await tools.issue(true), undefined)
  assert.doesNotMatch(JSON.stringify(run.queryEvidence), /privateData|secret value/)
  await readStock(80)
  assert.equal(await tools.issue(true), undefined)
  await readStock(0, true)
  assert.equal((await notify()).notExecuted, true)
  assert.equal(run.queryEvidence?.length, 0)
  await readStock(80)
  for (const operation of [
    { target: '李四', dingTalkAction: 'chat +dm' }, { target: '张三', dingTalkAction: 'chat +messages-send' },
    { target: '张三' }, { dingTalkAction: 'chat +dm' },
  ] as const) {
    const result = await tools.submit('dingtalk_execute', { identity: ['unexpected'], ...operation }, undefined,
      async () => { sent++; return { text: 'unexpected', isError: false } })
    assert.equal(result.notExecuted, true)
  }
  assert.equal(sent, 0)
  await notify()
  await notify()
  assert.equal(sent, 1)
  assert.equal(await tools.issue(true), undefined)
})

test('reports the underlying navigation HTTP error when a scheduled query produced no evidence', async () => {
  const owner = { enterpriseId: 'enterprise', memberId: 'member' }
  const run = { id: 'occurrence', definitionId: 'definition', taskId: 'task', revision: 1, status: 'running',
    plan: { deliverables: [] }, operations: [] } as unknown as ScheduledOccurrence
  const data = { definitions: [], occurrences: [run] }
  const operations = new ScheduledOperations({
    async read() { return data },
    async update(_scope: typeof owner, mutate: (value: typeof data) => unknown) { return mutate(data) },
  } as unknown as ScheduledRepository, () => owner).bind(owner,
    { definitionId: run.definitionId, occurrenceId: run.id }, run.taskId, `${run.id}:1`)
  await operations.recordBlocked?.('mcp__playwright__browser_navigate', 'not-attempted', 404)
  assert.match(scheduledOperationIssue(run)?.message ?? '', /HTTP 404/)
  assert.match(scheduledCompletionIssue(run)?.message ?? '', /HTTP 404/)
  assert.equal(scheduledOperationIssue(run, true), undefined)
  await operations.recordBlocked?.('mcp__playwright__browser_navigate', 'website-authentication-required')
  assert.equal(scheduledOperationIssue(run)?.code, 'SCHEDULED_WEBSITE_AUTH_REQUIRED')
  assert.equal(scheduledOperationIssue(run, true), undefined)
  run.operations!.push({ key: 'a'.repeat(64), tool: 'mail', status: 'unknown' })
  assert.equal(scheduledOperationIssue(run)?.code, 'SCHEDULED_OPERATION_UNKNOWN')
})

test('a submitted attachment must match the approved snapshot and is not confirmed delivery', () => {
  const run = { plan: { deliverables: [{ id: 'report' }], completionRequirements: [
    { kind: 'action', id: 'send', tool: 'mail', action: 'send', target: 'user', attachment: { deliverableId: 'report' } },
  ] }, operations: [{ tool: 'mail', status: 'succeeded', key: 'a'.repeat(64), delivery: {
    action: 'send', target: 'user', confirmation: 'submitted', attachmentSha256: 'a'.repeat(64),
  } }] } as unknown as ScheduledOccurrence
  const verify = (sha256: string) => scheduledCompletionIssue(run, { nodes: [{ nodeId: 'employee-work', status: 'completed', finalFiles: [
    { id: 'report', path: 'report.txt', format: 'txt', size: 7, sha256, nodeRunId: 'node', validatedAt: 1 },
  ] }] })
  assert.equal(verify('b'.repeat(64))?.action, 'fail')
  assert.equal(verify('a'.repeat(64))?.action, 'warn')
  run.operations = []
  assert.equal(verify('a'.repeat(64))?.action, 'fail')
})

test('finished work does not depend on a query, action or external receipt', () => {
  const run = {
    plan: { kind: 'arrangement', source: { taskId: 'source' }, nodes: [{ textResultOnly: true, deliverables: [] }] },
    operations: [],
  } as unknown as ScheduledOccurrence
  assert.equal(scheduledOperationIssue(run, true), undefined)
  run.plan.completionRequirements = [{ kind: 'query', id: 'stock', tool: 'inventory' }]
  assert.equal(scheduledOperationIssue(run, true), undefined)
  run.plan.completionRequirements = [{ kind: 'action', id: 'send', tool: 'mail', action: 'send', target: 'user' }]
  assert.equal(scheduledOperationIssue(run, true), undefined)
  run.operations = [{ key: 'a'.repeat(64), tool: 'mail', status: 'succeeded', delivery: {
    action: 'send', target: 'user', confirmation: 'submitted',
  } }]
  assert.equal(scheduledOperationIssue(run, true), undefined)
  run.operations[0]!.status = 'unknown'
  assert.equal(scheduledOperationIssue(run, true), undefined)
  assert.equal(scheduledOperationIssue(run)?.code, 'SCHEDULED_OPERATION_UNKNOWN')
})
