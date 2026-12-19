import { after, test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskManager } from '../runtime/task-manager'
import { TaskMetadataStore } from '../data/task-metadata-store'
import { WorkPlanStore } from '../data/work-plan-store'
import { AttachmentStore } from '../data/attachment-store'
import { arrangementDiscussionSendSchema, arrangementDiscussionMessageSchema } from '../../src/shared/arrangement-discussion'
import { AttachmentService } from './attachment-service'
import { TaskService, type TaskExecutionPort, type TaskServiceDependencies } from './task-service'
import { AppError } from '../errors/app-error'
import { scheduledRetryMessages } from '../../src/shared/scheduled-task-state'
import type { ScheduledOccurrence } from '../../src/shared/scheduled-tasks'
import type { WorkPlan } from '../domain/arrangement-plan'
import { ArrangementDiscussionStore } from '../data/arrangement-discussion-store'
import { discussionToolAccess, type ArrangementDiscussionInterpreterInput } from '../domain/arrangement-discussion-context'

type ScheduledDiscussionRun = Pick<ScheduledOccurrence, 'id' | 'definitionId' | 'taskId' | 'status' | 'operations'>
const scope = { memberId: 'member', enterpriseId: 'enterprise' }
const roots: string[] = []
after(async () => { await Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))) })

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'sep-rerun-'))
  roots.push(root)
  const manager = new TaskManager(root)
  await manager.setCurrentUser(scope.memberId, scope.enterpriseId, { enterpriseName: 'Acme', memberName: 'Alice' })
  const metadata = new TaskMetadataStore(root)
  const plans = new WorkPlanStore(root)
  const attachments = new AttachmentStore(root)
  const original = await manager.createTask('智能行李箱策划案', '给我一个策划案', undefined, 'sub-a')
  const plan: WorkPlan = {
    id: original.id, schemaVersion: 1, sourceDraftId: 'draft', sourceDraftRevision: 1, owner: scope,
    mode: 'manual', title: original.title, goal: original.prompt, conversation: null,
    nodes: [{ id: 'n1', subscriptionId: 'sub-a', modelId: 'model', title: '策划', instruction: '编写策划案', expectedOutput: '报告', dependsOn: [], skillIds: [], requiresUserConfirmation: false }],
    workspace: { mode: 'shared', path: original.workDir },
    permissions: { preset: 'read-only', allowedTools: ['read'], allowedPaths: [], deniedPaths: [], requireApprovalFor: [], commandPolicy: 'disabled' },
    confirmedInputs: ['使用已确认的要求'], planHash: 'original-hash', createdAt: 1,
  }
  await plans.save(scope, plan)
  await metadata.save(scope, { version: 1, taskId: original.id, kind: 'arrangement', participantSubscriptionIds: ['sub-a'], currentSubscriptionId: 'sub-a', createdAt: 1 })
  await manager.updateTaskStatus(original.id, 'running')
  await manager.updateTaskStatus(original.id, 'completed')
  const executed: string[] = []
  const execution = { async executeTask(id: string) { executed.push(id) } } as unknown as TaskExecutionPort
  const employees = { async authorize(subscriptionId: string, modelId?: string): Promise<boolean | { subscriptionId: string; modelId: string; vision: boolean }> {
    return modelId ? { subscriptionId, modelId, vision: false } : true
  } }
  const deps: TaskServiceDependencies = { scope: { currentScope: () => manager.getCurrentUserScope() }, taskManager: manager, taskRunStore: {} as never, taskMetadataStore: metadata, workPlans: plans,
    employees: employees as unknown as TaskServiceDependencies['employees'], attachments: new AttachmentService(attachments), execution: async () => execution }
  return { root, manager, metadata, plans, attachments, employees, original, plan, executed, deps, service: new TaskService(deps) }
}

async function rerunArrangement(service: TaskService, taskId: string, requestId: string) {
  const result = await service.rerun(taskId, requestId)
  assert.ok('task' in result)
  return result.task
}

test('re-execution starts a fresh isolated task from the confirmed plan and survives reload', async () => {
  const h = await setup()
  h.deps.rerunScheduledRun = async () => assert.fail('ordinary work must not use the scheduler')
  const next = await rerunArrangement(h.service, h.original.id, 'request-1')
  assert.notEqual(next.id, h.original.id)
  assert.notEqual(next.workDir, h.original.workDir)
  assert.deepEqual(next.files, [])
  assert.equal(next.activeRunId, null)
  assert.deepEqual(next.executionGroup, { rootTaskId: h.original.id, number: 2 })
  const copied = await h.plans.get(scope, next.id)
  assert.deepEqual(copied?.nodes, h.plan.nodes)
  assert.deepEqual(copied?.confirmedInputs, h.plan.confirmedInputs)
  assert.equal(copied?.workspace.path, next.workDir)
  assert.notEqual(copied?.planHash, h.plan.planHash)
  assert.deepEqual(await h.plans.get(scope, h.original.id), h.plan)
  assert.deepEqual(h.executed, [next.id])
  assert.equal((await new TaskService(h.deps).get(next.id)).executionGroup?.number, 2)
  assert.equal((await h.manager.getTask(h.original.id))?.status, 'completed')
})

test('same request is idempotent after reload; concurrent starts and active group starts are rejected', async () => {
  const h = await setup()
  const [a, b] = await Promise.all([rerunArrangement(h.service, h.original.id, 'request-1'), rerunArrangement(h.service, h.original.id, 'request-1')])
  assert.equal(a.id, b.id)
  assert.equal((await rerunArrangement(new TaskService(h.deps), h.original.id, 'request-1')).id, a.id)
  assert.deepEqual(h.executed, [a.id])
  await assert.rejects(h.service.rerun(h.original.id, 'request-2'), { code: 'INVALID_STATE' })
  await h.manager.updateTaskStatus(a.id, 'running')
  await h.manager.updateTaskStatus(a.id, 'completed')
  const third = await rerunArrangement(h.service, a.id, 'request-3')
  assert.deepEqual(third.executionGroup, { rootTaskId: h.original.id, number: 3 })
})

test('discussion confirmation survives a fresh task read and duplicate requests return the same execution', async () => {
  const h = await setup()
  const first = await rerunArrangement(h.service, h.original.id, 'request-reply')
  const replay = await rerunArrangement(h.service, h.original.id, 'request-reply')
  assert.equal(replay.id, first.id)
  const reloaded = new TaskService(h.deps)
  assert.deepEqual((await reloaded.get(first.id)).executionGroup,
    { rootTaskId: h.original.id, number: 2, discussionMessageId: 'request-reply' })
})

test('re-execution copies frozen attachments even when the import session no longer exists', async () => {
  const h = await setup()
  const session = await h.attachments.begin(scope, { kind: 'draft', draftId: 'draft', expectedRevision: 1 })
  const bytes = Buffer.from('confirmed source material')
  const item = await h.attachments.importBytes(scope, session.sessionId, bytes, 'requirements.txt', 'text/plain')
  const snapshot = await h.attachments.freeze(scope, h.original.id, session.sessionId, [item])
  await h.attachments.cancel(scope, session.sessionId)
  await h.plans.save(scope, { ...h.plan, inputSnapshot: snapshot })
  const next = await rerunArrangement(h.service, h.original.id, 'request-1')
  assert.deepEqual(await h.attachments.readTask(scope, next.id, item.attachmentId), bytes)
  assert.deepEqual((await h.plans.get(scope, next.id))?.inputSnapshot?.attachments, snapshot.attachments)
})

test('discussion request IDs leave room for the stored reply suffix', () => {
  const request = { taskId: 'task', message: 'check', requestId: 'r'.repeat(122) }
  assert.ok(arrangementDiscussionSendSchema.safeParse(request).success)
  for (const taskId of ['bad id', 'bad/id', 't'.repeat(129)]) {
    assert.equal(arrangementDiscussionSendSchema.safeParse({ ...request, taskId }).success, false)
  }
  assert.ok(arrangementDiscussionSendSchema.safeParse({ ...request, taskId: 't'.repeat(128) }).success)
  assert.ok(arrangementDiscussionMessageSchema.safeParse({ id: request.requestId + '-reply', role: 'assistant', content: 'ok', createdAt: 1 }).success)
  assert.equal(arrangementDiscussionSendSchema.safeParse({ ...request, requestId: request.requestId + 'x' }).success, false)
})

test('concurrent discussion requests share one execution per ID and append both turns', async () => {
  const h = await setup()
  const taskId = h.original.id
  h.deps.taskRunStore = { list: async () => [] } as never
  const histories: number[] = []
  h.deps.arrangementDiscussion = { store: new ArrangementDiscussionStore(h.root), readExecution: async () => null,
    interpret: async input => {
      assert.equal(input.vision, false)
      histories.push(input.history.length)
      await new Promise(resolve => setImmediate(resolve))
      return { kind: 'answer', response: input.userMessage }
    } }
  const ask = (message: string) => h.service.discussArrangement({ taskId, requestId: message, message })
  await Promise.all([ask('first'), ask('first'), ask('second')])
  assert.deepEqual(histories, [0, 2])
  const saved = await h.service.arrangementDiscussion(taskId)
  assert.deepEqual(saved.messages.map(item => item.id).sort(), ['first', 'first-reply', 'second', 'second-reply'])
  h.employees.authorize = async (id, model) => {
    assert.deepEqual([id, model], ['sub-a', 'model'])
    return false
  }
  await assert.rejects(ask('unavailable'), { code: 'EMPLOYEE_UNAVAILABLE' })
})

async function blockedDiscussion() {
  const h = await setup()
  const taskId = h.original.id
  const store = new ArrangementDiscussionStore(h.root)
  let start!: (signal: AbortSignal) => void, release!: () => void
  const started = new Promise<AbortSignal>(resolve => { start = resolve })
  const pending = new Promise<void>(resolve => { release = resolve })
  h.deps.taskRunStore = { list: async () => [] } as never
  h.deps.arrangementDiscussion = { store, readExecution: async () => null, interpret: async (_input, signal) => {
    start(signal)
    await pending
    return { kind: 'answer', response: 'late' }
  } }
  const ask = (requestId: string) => h.service.discussArrangement({ taskId, requestId, message: 'check' })
  const first = ask('first')
  return { ...h, taskId, ask, first, signal: await started, release, store }
}

test('discussion reserves the group, bounds pending turns and releases the group after completion', async () => {
  const h = await blockedDiscussion()
  const { service, taskId } = h
  await assert.rejects(service.execute(taskId), { code: 'INVALID_STATE' })
  await assert.rejects(service.retry(taskId), { code: 'INVALID_STATE' })
  await assert.rejects(service.rerun(taskId, 'busy'), { code: 'INVALID_STATE' })
  const turns = [h.ask('two'), h.ask('three')]
  await assert.rejects(Promise.race(turns), { code: 'INVALID_STATE' })
  h.release()
  await h.first
  assert.equal((await Promise.allSettled(turns)).filter(result => result.status === 'fulfilled').length, 1)
  await rerunArrangement(service, taskId, 'after')
})

for (const remove of ['delete', 'deleteExecutionGroup'] as const) {
  test(`${remove} aborts discussion before a late response can persist`, async () => {
    const h = await blockedDiscussion()
    await h.service[remove](h.taskId)
    assert.ok(h.signal.aborted)
    h.release()
    await assert.rejects(h.first, { code: 'INVALID_STATE' })
    assert.deepEqual((await h.store.get(scope, h.taskId)).messages, [])
  })
}

test('discussion discards a late answer when the task becomes active', async () => {
  const h = await blockedDiscussion()
  await h.manager.updateTaskStatus(h.taskId, 'pending')
  await h.manager.updateTaskStatus(h.taskId, 'running')
  h.release()
  await assert.rejects(h.first, { code: 'INVALID_STATE' })
  assert.deepEqual((await h.store.get(scope, h.taskId)).messages, [])
})

test('discussion rechecks cancelled document operations and removes temporary copies on failure', async () => {
  const h = await setup()
  const task = h.original.id
  const session = await h.attachments.begin(scope, { kind: 'compose', composerId: 'parse' })
  const sheet = await h.attachments.importBytes(scope, session.sessionId, Buffer.from('sheet'), 'a.xlsx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  const pdf = await h.attachments.importBytes(scope, session.sessionId, Buffer.from('document'), 'b.pdf', 'application/pdf')
  const xlsxStop = new AbortController(), pdfStop = new AbortController()
  const query = { operation: 'xlsx_inspect' } as const
  const service = new AttachmentService(h.attachments, () => scope, async () => {
    xlsxStop.abort()
    return { ...query, visibleSheets: 0, omittedSheets: 0, sheets: [] }
  }, async () => {
    pdfStop.abort()
    return { page: 1, pageCount: 1, width: 1, height: 1, text: '', textTruncated: false, bytes: new Uint8Array(4) }
  })
  const refs = [sheet, pdf].map(({ attachmentId, sha256 }) => ({ attachmentId, sha256 }))
  const paths: string[] = []
  await assert.rejects(service.withDiscussionInputs(scope, task, session.sessionId, refs, new AbortController().signal,
    true, async inputs => {
      const resolved = await inputs.resolveTaskInputs(scope, task, refs)
      paths.push(...resolved.attachments.map(item => item.readPath!))
      await assert.rejects(inputs.queryTaskXlsx!(scope, task, refs[0], query, xlsxStop.signal), { name: 'AbortError' })
      await assert.rejects(inputs.renderTaskPdfPage!(scope, task, refs[1], 1, pdfStop.signal), { name: 'AbortError' })
      throw new Error('interpreter stopped')
    }), /interpreter stopped/)
  assert.equal(paths.length, 2)
  for (const path of paths) await assert.rejects(readFile(path), { code: 'ENOENT' })
})

test('discussion authorizes the selected model and reads attachments without modifying the task snapshot', async () => {
  const h = await setup()
  const taskId = h.original.id
  h.deps.attachments = new AttachmentService(h.attachments, () => scope)
  h.deps.taskRunStore = { list: async () => [] } as never
  const session = await h.attachments.begin(scope, { kind: 'compose', composerId: 'discussion' })
  const bytes = Buffer.from('review material')
  const { attachmentId, sha256 } = await h.attachments.importBytes(scope, session.sessionId, bytes, 'brief.txt', 'text/plain')
  const messages: ArrangementDiscussionInterpreterInput[] = []
  h.deps.arrangementDiscussion = { store: new ArrangementDiscussionStore(h.root), readExecution: async () => null,
    interpret: async input => { messages.push(input); return { kind: 'answer', response: 'checked' } } }
  h.deps.employees = {
    authorize: async (subscriptionId: string, modelId: string) => subscriptionId === 'other' && modelId === 'selected'
      ? { subscriptionId, modelId, vision: true } : null,
    authorizeModel: async (modelId: string) => ({ subscriptionId: 'general-grant', modelId }),
  } as unknown as TaskServiceDependencies['employees']
  const request = { taskId, requestId: 'first', message: 'review', subscriptionId: 'other', modelId: 'selected',
    knowledge: { mode: 'auto' as const, knowledgeBaseIds: ['kb'] },
    attachmentSessionId: session.sessionId, attachmentRefs: [{ attachmentId, sha256 }] }
  await assert.rejects(h.service.discussArrangement({ ...request, modelId: 'unavailable' }), { code: 'EMPLOYEE_UNAVAILABLE' })
  assert.equal(await h.attachments.readTaskSnapshot(scope, taskId), null)
  let path = ''
  h.deps.arrangementDiscussion.interpret = async (input, _signal, _access, _owner, _check, reader) => {
    messages.push(input)
    if (reader) {
      await h.attachments.cancel(scope, session.sessionId)
      const resolved = await reader.resolveTaskInputs(scope, taskId, request.attachmentRefs)
      assert.equal(resolved.attachments[0]?.displayName, 'brief.txt')
      path = resolved.attachments[0]!.readPath!
      assert.notEqual(path, h.attachments.sessionReadPath(scope, session.sessionId, attachmentId))
      assert.deepEqual(await readFile(path), bytes)
      await assert.rejects(reader.resolveTaskInputs(scope, 'another', request.attachmentRefs))
    }
    return { kind: 'answer', response: 'checked' }
  }
  await assert.rejects(h.service.discussArrangement({ ...request, attachmentRefs: [...request.attachmentRefs, ...request.attachmentRefs] }), { code: 'INVALID_ARGUMENT' })
  await h.service.discussArrangement(request)
  assert.ok(path)
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  await assert.rejects(h.service.discussArrangement({ ...request, requestId: 'cancelled' }), { code: 'INVALID_STATE' })
  await h.service.discussArrangement(request)
  assert.equal(messages.length, 1)
  assert.equal(messages[0]?.subscriptionId, 'other')
  assert.equal(messages[0]?.modelId, 'selected')
  assert.deepEqual(messages[0]?.knowledge, request.knowledge)
  assert.deepEqual(messages[0]?.attachmentRefs, request.attachmentRefs)
  assert.equal(await h.attachments.readTaskSnapshot(scope, taskId), null)
  await h.service.discussArrangement({ taskId, requestId: 'next', message: 'continue', subscriptionId: null, modelId: 'general-model' })
  assert.equal(messages[1]?.subscriptionId, 'general-grant')
  assert.equal(messages[1]?.attachmentRefs, undefined)
  assert.equal((await h.plans.get(scope, taskId))?.inputSnapshot, undefined)
})

test('arrangement discussion classifies a request, persists the action, and never starts work before confirmation', async () => {
  const h = await setup()
  const store = new ArrangementDiscussionStore(h.root)
  h.deps.taskRunStore = { list: async () => [] } as never
  let interpreted = 0
  const taskBefore = await h.service.get(h.original.id)
  h.deps.arrangementDiscussion = { store, readExecution: async () => null,
    interpret: async (_input, _signal, toolAccess) => {
      interpreted++
      assert.deepEqual(toolAccess, { workspaceDir: h.original.workDir, permissions: h.plan.permissions })
      return { kind: 'rerun', input: 'current', response: '可按当前文件重跑本次日报。' }
    } }
  const result = await h.service.discussArrangement({ taskId: h.original.id, requestId: 'discussion-request', message: '文件夹更新了，重新更新今天的日报' })
  assert.equal(result.messages[1]?.action?.kind, 'rerun')
  assert.equal((result.messages[1]?.action as { input?: string }).input, 'current')
  assert.deepEqual(h.executed, [])
  assert.deepEqual(await store.get(scope, h.original.id), result)
  const activityAt = result.messages[1]?.createdAt
  const taskAfter = (await h.service.list()).find(task => task.id === h.original.id)
  assert.equal(taskAfter?.lastArrangementDiscussionAt, activityAt)
  assert.equal(taskAfter?.completedAt, taskBefore.completedAt)
  assert.equal(taskAfter?.stateRevision, taskBefore.stateRevision)
  assert.equal(taskAfter?.status, taskBefore.status)
  const reloaded = new TaskManager(h.root)
  await reloaded.setCurrentUser(scope.memberId, scope.enterpriseId, { enterpriseName: 'Acme', memberName: 'Alice' })
  assert.equal((await reloaded.getTask(h.original.id))?.lastArrangementDiscussionAt, activityAt)
  await h.service.discussArrangement({ taskId: h.original.id, requestId: 'discussion-request', message: '文件夹更新了，重新更新今天的日报' })
  assert.equal(interpreted, 1)
  assert.equal((await h.service.get(h.original.id)).lastArrangementDiscussionAt, activityAt)
})

test('discussion tool access reuses the saved permission policy and requires a known workspace', async () => {
  const h = await setup()
  assert.deepEqual(discussionToolAccess(h.plan, h.original.workDir), {
    workspaceDir: h.original.workDir, permissions: h.plan.permissions,
  })
  assert.equal(discussionToolAccess(h.plan, null), null)
})

async function setupScheduledDiscussion(general: boolean) {
  const h = await setup()
  const origin = { definitionId: 'definition', occurrenceId: 'occurrence' }
  const task = await h.manager.createTask('日报', '生成并发送日报', undefined, general ? null : 'sub-a', { id: 'scheduled-work', origin })
  const plan = { ...h.plan, id: task.id, title: task.title, workspace: { ...h.plan.workspace, path: task.workDir },
    scheduledOrigin: { ...origin, ...(general ? { execution: 'general' as const } : {}) } }
  await h.plans.save(scope, plan)
  await h.metadata.save(scope, { version: 1, taskId: task.id, kind: 'arrangement', participantSubscriptionIds: general ? [] : ['sub-a'],
    currentSubscriptionId: task.subscriptionId ?? null, createdAt: 1 })
  await h.manager.updateTaskStatus(task.id, 'running')
  await h.manager.updateTaskStatus(task.id, 'completed')
  const record: ScheduledDiscussionRun = {
    id: origin.occurrenceId, definitionId: origin.definitionId, taskId: task.id, status: 'completed', operations: [
      { key: 'a'.repeat(64), tool: 'mail_send', status: 'succeeded', receipt: 'raw-provider-id',
        delivery: { action: '发送日报', target: 'ops@example.com', confirmation: 'submitted', attachmentSha256: 'a'.repeat(64) } },
      { key: 'b'.repeat(64), tool: 'scheduled_file_publish', status: 'not-executed', target: 'report.md', reason: 'file-not-published' },
    ],
  }
  h.deps.taskRunStore = { list: async () => [] } as never
  h.employees.authorize = async () => assert.fail('ordinary employee authorization was used for scheduled work')
  h.deps.rerunScheduledRun = async () => assert.fail('conversation must not enqueue scheduled work')
  const store = new ArrangementDiscussionStore(h.root)
  return { ...h, task, plan, origin, record, store }
}

for (const general of [true, false]) {
  test(`a finished scheduled ${general ? 'general-assistant' : 'employee'} run can be discussed with its own evidence`, async () => {
    const h = await setupScheduledDiscussion(general)
    const authorized: string[][] = []
    h.deps.employees.authorizeScheduledModel = async modelId => {
      assert.equal(general, true)
      authorized.push([modelId])
      return { subscriptionId: 'current-grant', modelId, gatewayUrl: 'test' }
    }
    h.deps.employees.authorizeScheduled = async (subscriptionId, modelId) => {
      assert.equal(general, false)
      authorized.push([subscriptionId, modelId])
      return { subscriptionId, modelId, gatewayUrl: 'test' }
    }
    h.deps.arrangementDiscussion = { store: h.store,
      readScheduledRun: async occurrenceId => { assert.equal(occurrenceId, h.origin.occurrenceId); return { ...h.record, status: 'review' } },
      readExecution: async () => ({ status: 'completed', nodes: [], outputFiles: [], media: [] }),
      async interpret(input, _signal, toolAccess) {
        assert.equal(input.taskId, h.task.id)
        assert.equal(input.subscriptionId, general ? 'current-grant' : 'sub-a')
        assert.equal(input.selectedExecution.status, 'review')
        assert.deepEqual(JSON.parse(JSON.stringify(input.selectedExecution.scheduled?.operations)), [
          { tool: 'mail_send', status: 'succeeded', target: 'ops@example.com', action: '发送日报', confirmation: 'submitted' },
          { tool: 'scheduled_file_publish', status: 'not-executed', target: 'report.md', reason: 'file-not-published' },
        ])
        assert.deepEqual(toolAccess, { workspaceDir: h.task.workDir, permissions: h.plan.permissions })
        return input.userMessage === '邮件送达了吗？'
          ? { kind: 'answer', response: '邮件已提交，送达尚未确认。' }
          : { kind: 'rerun', input: 'current', response: '可用更新后的文件重跑这次日报。' }
      },
    }
    const reply = await h.service.discussArrangement({ taskId: h.task.id, message: '邮件送达了吗？', requestId: 'ask' })
    assert.equal(reply.messages.at(-1)?.content, '邮件已提交，送达尚未确认。')
    const rerun = await h.service.discussArrangement({ taskId: h.task.id, message: '文件夹更新了，重新更新今天的日报', requestId: 'rerun' })
    assert.equal(rerun.messages.at(-1)?.action?.kind, 'rerun')
    assert.deepEqual(await h.service.arrangementDiscussion(h.task.id), rerun)
    assert.deepEqual(await h.plans.get(scope, h.task.id), h.plan)
    assert.deepEqual(h.executed, [])
    assert.equal((await h.service.get(h.task.id)).lastArrangementDiscussionAt, rerun.messages.at(-1)?.createdAt)
    const expectedGrant = general ? ['model'] : ['sub-a', 'model']
    assert.deepEqual(authorized, [expectedGrant, expectedGrant])
  })
}

test('scheduled discussion rejects unsettled or mismatched occurrences before calling the model', async () => {
  const h = await setupScheduledDiscussion(true)
  h.deps.employees.authorizeScheduledModel = async () => assert.fail('authorization must not start for an invalid occurrence')
  for (const record of [undefined, { ...h.record, status: 'running' }, { ...h.record, status: 'blocked' },
    { ...h.record, taskId: h.original.id }, { ...h.record, id: 'another-occurrence' }, { ...h.record, definitionId: 'another-definition' }] satisfies
    Array<ScheduledDiscussionRun | undefined>) {
    h.deps.arrangementDiscussion = { store: h.store, readScheduledRun: async () => record,
      readExecution: async () => assert.fail('invalid occurrence'), interpret: async () => assert.fail('invalid occurrence') }
    await assert.rejects(h.service.discussArrangement({ taskId: h.task.id, message: '看结果', requestId: 'ask' }), { code: 'INVALID_STATE' })
  }
  assert.deepEqual((await h.store.get(scope, h.task.id)).messages, [])
})

test('discussion tools stay bound to the original authenticated turn, including same-member relogin and shutdown', async () => {
  for (const invalidation of ['revision', 'shutdown'] as const) {
    const h = await setup()
    h.deps.taskRunStore = { list: async () => [] } as unknown as TaskServiceDependencies['taskRunStore']
    const store = new ArrangementDiscussionStore(h.root)
    const lifetime = new AbortController()
    let revision = 1
    h.deps.arrangementDiscussion = { store, readExecution: async () => null,
      authorization: () => ({ revision, signal: lifetime.signal }),
      async interpret(_input, signal, _access, owner, assertCurrent) {
        assert.deepEqual(owner, scope)
        assertCurrent()
        if (invalidation === 'revision') revision++
        else { lifetime.abort(); assert.equal(signal.aborted, true) }
        assert.throws(assertCurrent, invalidation === 'revision' ? { code: 'AUTH_REQUIRED' } : { name: 'AbortError' })
        return { kind: 'answer', response: 'Stale' }
      },
    }
    await assert.rejects(h.service.discussArrangement({ taskId: h.original.id, message: 'Check', requestId: 'check' }),
      invalidation === 'revision' ? { code: 'AUTH_REQUIRED' } : { name: 'AbortError' })
    assert.deepEqual((await store.get(scope, h.original.id)).messages, [])
    assert.equal((await h.service.get(h.original.id)).lastArrangementDiscussionAt, undefined)
  }
})

test('an active sibling prevents historical discussion without blocking node confirmation', async () => {
  const h = await setup()
  const next = await rerunArrangement(h.service, h.original.id, 'active-sibling')
  const confirmed: string[] = []
  const execution = await h.deps.execution()
  execution.confirmArrangementNodes = async id => { confirmed.push(id) }
  h.deps.arrangementDiscussion = { store: new ArrangementDiscussionStore(h.root), readExecution: async () => null,
    interpret: async () => assert.fail('busy groups cannot reach the interpreter') }
  for (const status of ['pending', 'running', 'waiting_approval'] as const) {
    await h.manager.updateTaskStatus(next.id, status)
    await assert.rejects(h.service.discussArrangement({ taskId: h.original.id, requestId: status, message: 'check' }), { code: 'INVALID_STATE' })
  }
  await h.service.confirmArrangementNodes(next.id, ['n1'])
  assert.deepEqual(confirmed, [next.id])
})

test('discussion receives selected execution paths, independent node states and media evidence', async () => {
  const h = await setup()
  const next = await rerunArrangement(h.service, h.original.id, 'next-execution')
  await h.manager.updateTaskStatus(next.id, 'running')
  await h.manager.updateTaskStatus(next.id, 'completed')
  h.executed.length = 0
  const report = { id: 'report', name: '日报', format: 'md', path: 'output/report.md', contentOutline: ['摘要'], acceptanceCriteria: ['包含进度'] }
  const cover = { ...report, id: 'cover', name: '封面', path: 'output/cover.png', format: 'png' }
  const first = { ...h.plan.nodes[0]!, deliverables: [report, cover] }
  const second = { ...first, id: 'n2', dependsOn: ['n1'], deliverables: [{ ...cover, id: 'failed-cover', path: 'rejected.png' }] }
  await h.plans.save(scope, { ...h.plan, nodes: [first, second, { ...first, id: 'n3', deliverables: [] }] })
  const finalFile = (file: typeof report) => ({ id: file.id, format: file.format, path: file.path, size: 5,
    sha256: 'a'.repeat(64), nodeRunId: 'run-a', validatedAt: 10 })
  h.deps.taskRunStore = { list: async (_scope, id) => [{ taskId: id, startedAt: id === next.id ? 20 : 10,
    endedAt: 30, outcome: 'completed', arrangementNodeId: 'n1' }] } as TaskServiceDependencies['taskRunStore']
  let modelInput: ArrangementDiscussionInterpreterInput | undefined
  h.deps.arrangementDiscussion = {
    store: new ArrangementDiscussionStore(h.root),
    async readExecution(id, hash) {
      assert.equal(id, h.original.id)
      assert.equal(hash, h.plan.planHash)
      return { status: 'failed', nodes: [{ nodeId: 'n1', status: 'completed', finalFiles: [finalFile(report),
        { ...finalFile(cover), sourceArtifact: { kind: 'image', artifactId: 'cover-asset', sha256: 'a'.repeat(64) } },
        { ...finalFile(report), path: 'unregistered.md' }] }, { nodeId: 'n2', status: 'failed', finalFiles: [finalFile(second.deliverables[0]!)] }],
      outputFiles: [{ id: 'duplicate', path: 'output/report.md', version: '1' }, { id: 'extra', path: 'extra/notes.md', version: '2' }],
      media: [{ nodeId: 'n1', nodeRunId: 'run-a', kind: 'image', operation: 'generate', jobId: 'job', phase: 'ready', generationStatus: 'SUCCEEDED', saveStatus: 'SAVED',
        inputs: [], outputs: [{ artifactId: 'cover-asset', status: 'saved' }], pendingActions: [] },
      { nodeId: 'n2', nodeRunId: 'run-b', kind: 'image', operation: 'generate', jobId: 'other-job', phase: 'blocked', generationStatus: 'SUCCEEDED', saveStatus: 'SAVE_FAILED',
        inputs: [], outputs: [{ artifactId: 'not-saved', status: 'save-failed' }], pendingActions: ['retry-save'] }] }
    },
    async interpret(input) { modelInput = input; return { kind: 'answer', response: '本轮执行结果。' } },
  }
  await h.service.discussArrangement({ taskId: h.original.id, requestId: 'ask', message: '文件保存在哪里，封面是否已生成并保存？' })
  assert.ok(modelInput)
  const execution = modelInput.selectedExecution
  assert.equal(execution.workspace, h.original.workDir)
  assert.equal(execution.taskId, h.original.id)
  assert.equal(execution.status, 'failed')
  assert.deepEqual(execution.nodes.map(({ state }) => state), ['completed', 'failed', null])
  assert.deepEqual(execution.files, [
    { relativePath: 'output/report.md', verification: 'accepted-delivery', nodeId: 'n1' },
    { relativePath: 'output/cover.png', verification: 'accepted-delivery', nodeId: 'n1', artifactId: 'cover-asset' },
    { relativePath: 'extra/notes.md', verification: 'workspace-output' },
  ])
  assert.deepEqual(execution.media.map(({ generationStatus, saveStatus }) => [generationStatus, saveStatus]), [['SUCCEEDED', 'SAVED'], ['SUCCEEDED', 'SAVE_FAILED']])
  assert.deepEqual(modelInput.runs.map(run => [run.taskId, run.number]), [[h.original.id, 1], [next.id, 2]])
  assert.deepEqual(h.executed, [])
})

test('unavailable employees, missing plans, conversations and other owners cannot create an execution', async () => {
  for (const kind of ['employee', 'plan', 'conversation', 'scope'] as const) {
    const h = await setup()
    if (kind === 'employee') h.employees.authorize = async () => false
    if (kind === 'plan') h.plans.get = async () => null
    if (kind === 'conversation') await h.metadata.save(scope, { version: 1, taskId: h.original.id, kind: 'conversation', participantSubscriptionIds: [], currentSubscriptionId: null, createdAt: 1 })
    if (kind === 'scope') await h.manager.setCurrentUser('other', scope.enterpriseId)
    await assert.rejects(h.service.rerun(h.original.id, 'request-1'))
    assert.deepEqual(h.executed, [])
    if (kind !== 'scope') assert.equal((await h.manager.getAllTasks()).length, 1)
  }
})

test('deleting a topic removes all execution records together and refuses active members', async () => {
  const h = await setup()
  const next = await rerunArrangement(h.service, h.original.id, 'request-1')
  // Simulate admission happening just before deletion commits.
  const originalDelete = h.manager.deleteTaskRecords.bind(h.manager)
  h.manager.deleteTaskRecords = async (...args) => {
    await h.manager.updateTaskStatus(next.id, 'running')
    return originalDelete(...args)
  }
  await assert.rejects(h.service.deleteExecutionGroup(next.id), { code: 'INVALID_STATE' })
  assert.equal((await h.manager.getAllTasks()).length, 2)
  h.manager.deleteTaskRecords = originalDelete
  await h.manager.updateTaskStatus(next.id, 'completed')
  await h.service.deleteExecutionGroup(h.original.id)
  assert.equal((await h.manager.getAllTasks()).length, 0)
})

test('a failed plan copy removes the unfinished record and leaves the original usable', async () => {
  const h = await setup()
  const save = h.plans.save.bind(h.plans)
  h.plans.save = async () => { throw new Error('disk unavailable') }
  await assert.rejects(h.service.rerun(h.original.id, 'request-1'), /disk unavailable/)
  assert.deepEqual((await h.manager.getAllTasks()).map(item => item.id), [h.original.id])
  assert.deepEqual(h.executed, [])
  h.plans.save = save
  assert.equal((await rerunArrangement(h.service, h.original.id, 'request-1')).executionGroup?.number, 2)
})

test('start rejection keeps a visible failed execution and a repeat request never starts it twice', async () => {
  const h = await setup()
  let starts = 0
  h.deps.execution = async () => ({ async executeTask() { starts++; throw new Error('worker unavailable') } }) as unknown as TaskExecutionPort
  await assert.rejects(h.service.rerun(h.original.id, 'request-1'), /worker unavailable/)
  const next = await rerunArrangement(h.service, h.original.id, 'request-1')
  assert.equal(next.executionHealth, 'start-failed')
  assert.equal(next.executionGroup?.number, 2)
  assert.equal(starts, 1)
  assert.ok(await h.plans.get(scope, next.id))
})

test('changing the owner during employee validation cannot create a task for either owner', async () => {
  const h = await setup()
  h.employees.authorize = async () => {
    await h.manager.setCurrentUser('other', scope.enterpriseId)
    return true
  }
  await assert.rejects(h.service.rerun(h.original.id, 'request-1'), { code: 'AUTH_REQUIRED' })
  assert.deepEqual(await h.manager.getAllTasks(), [])
  await h.manager.setCurrentUser(scope.memberId, scope.enterpriseId)
  assert.equal((await h.manager.getAllTasks()).length, 1)
})

test('scheduled work and a legacy failed copy both delegate to the original occurrence', async () => {
  const h = await setup()
  const origin = { definitionId: 'definition', occurrenceId: 'original-occurrence' }
  const scheduled = await h.manager.createTask('Scheduled work', 'goal', undefined, null, { id: 'scheduled-work', origin })
  const legacyCopy = await h.manager.createTask(scheduled.title, scheduled.prompt)
  await h.manager.recordStartFailure(legacyCopy.id, 'legacy failure')
  await h.metadata.save(scope, { version: 1, taskId: legacyCopy.id, kind: 'arrangement', participantSubscriptionIds: [], currentSubscriptionId: null,
    createdAt: 2, executionGroup: { rootTaskId: scheduled.id, number: 2, requestId: 'legacy-request' } })
  await h.plans.save(scope, { ...h.plan, id: legacyCopy.id, scheduledOrigin: { ...origin, execution: 'general' } })
  h.employees.authorize = async () => assert.fail('scheduled work must not use ordinary employee authorization')
  const retried: [string, string][] = []
  h.deps.rerunScheduledRun = async (id, requestId) => { retried.push([id, requestId]); return 'scheduled-retry' }
  const expected = { scheduledRetry: { definitionId: origin.definitionId, runId: 'scheduled-retry' } }
  assert.deepEqual(await h.service.rerun(scheduled.id, 'request-1'), expected)
  assert.deepEqual(await h.service.rerun(legacyCopy.id, 'request-2'), expected)
  assert.deepEqual(retried, [[origin.occurrenceId, 'request-1'], [origin.occurrenceId, 'request-2']])
  assert.deepEqual(h.executed, [])
  assert.equal((await h.manager.getAllTasks()).length, 3)
  assert.equal((await h.manager.getTask(legacyCopy.id))?.executionHealth, 'start-failed')

  const blocked = new AppError('INVALID_STATE', { message: scheduledRetryMessages.schedulerStopped })
  h.deps.rerunScheduledRun = async () => { throw blocked }
  await assert.rejects(h.service.rerun(legacyCopy.id, 'request-3'), error => error === blocked)
  assert.equal((await h.manager.getAllTasks()).length, 3)
  assert.deepEqual(h.executed, [])
})
