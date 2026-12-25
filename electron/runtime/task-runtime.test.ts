import { afterEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { TaskStatus } from '../../src/shared/types'
import { TaskRuntime } from './task-runtime'
import { AppError } from '../errors/app-error'
import { LocalMediaRuntime } from './local-media-runtime'
import { localMediaExecutable } from '../domain/local-media-platform'
import type { EmployeeRuntimeConfig } from './run-types'
import { TaskManager } from './task-manager'
import { TaskRunStore } from '../data/task-run-store'
import { TaskMetadataStore } from '../data/task-metadata-store'
import { TaskService } from '../service/task-service'
import { projectTaskMessages } from '../data/task-messages'
import { effectivePermissionPolicy, type WorkPlan } from '../domain/arrangement-plan'
import type { PiTaskWorkerOptions } from '../pi/sdk/pi-task-worker'
import { SEP_TEST_SUBSCRIPTION } from './sep-platform-fixtures'
import type { MediaHostTools, MediaRunPort } from '../domain/media-tools'
import type { VideoHostTools, VideoRunPort } from '../domain/video-tools'
import { ImageDownloadDeferredError } from '../domain/arrangement-media-runtime'
import { RUNTIME_FAILURE_MESSAGES } from '../../src/shared/runtime-feedback'
import type { TaskExecutionEvent, ToolAuthorizationRequest } from '../../src/shared/types'
import { MODEL_THINKING_LANGUAGE_PROMPT } from '../common/model-thinking'
import { scheduledFollowupFilePermission, type ScheduledDefinition, type ScheduledOccurrence } from '../../src/shared/scheduled-tasks'
import { SCHEDULE_QUERY_TOOL } from '../../src/shared/scheduled-management'

const temporaryDirectories: string[] = []

async function makeUserDataDir(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), 'sep-client-runtime-tests-'))
  temporaryDirectories.push(directory)
  return directory
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for runtime state.')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('TaskRuntime media lifecycle', () => {
  async function fixture() {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-media', 'enterprise-media')
    const task = await manager.createTask('image', 'create an image', join(userData, 'workspace'), 'employee-media')
    const employee: EmployeeRuntimeConfig = {
      subscriptionId: 'employee-media', modelId: 'model-media', gatewayUrl: 'http://gateway', systemPrompt: 'Trusted image instructions.',
    }
    return { manager, task, employee }
  }

  it('passes the prompt and facade, binds approvals, and waits for delivery before finalizing', async () => {
    const { manager, task, employee } = await fixture()
    const host: MediaHostTools = { names: ['media_get_job'], execute: async () => null }
    let prepared: Parameters<MediaRunPort['prepareRun']>[0] | undefined
    let context: PiTaskWorkerOptions['context'] | undefined
    let waiting = false
    let deliver!: () => void
    const delivery = new Promise<void>(resolve => { deliver = resolve })
    const requests: ToolAuthorizationRequest[] = []
    const runtime = new TaskRuntime({
      taskManager: manager, getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent: () => {},
      onApprovalRequest: request => requests.push(request), resolveEmployee: () => employee,
      media: {
        async prepareRun(input) { prepared = input; return host },
        async waitForRun(taskId, runId) { assert.equal(taskId, task.id); assert.equal(runId, context?.runId); waiting = true; await delivery },
        async stopTask() { deliver() },
      },
      createWorker: options => {
        context = options.context
        assert.equal(context.systemPrompt, employee.systemPrompt)
        assert.equal(context.mediaTools, host)
        return { async run() {}, async abort() {}, async dispose() {} }
      },
    })
    try {
      await runtime.executeTask(task.id)
      await waitFor(() => waiting)
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.RUNNING)
      assert.equal(prepared?.employee, employee)
      assert.equal(prepared?.runId, context?.runId)
      const input = { taskId: task.id, runId: context!.runId, subscriptionId: employee.subscriptionId, toolName: 'media_cancel_job', input: { cancelUpstream: true } }
      const approved = prepared!.requestApproval(input)
      await waitFor(() => requests.length === 1)
      assert.equal(runtime.respondToApproval({ requestId: requests[0].requestId, approved: true }), true)
      assert.equal(await approved, true)
      const boundRequest = runtime.requestMediaApproval
      const denied = boundRequest(input)
      await waitFor(() => requests.length === 2)
      assert.equal(runtime.respondToApproval({ requestId: requests[1].requestId, approved: false }), true)
      assert.equal(await denied, false)
      deliver()
      await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.COMPLETED)
    } finally { deliver(); await runtime.stopAll() }
  })

  for (const control of ['pause', 'cancel', 'shutdown'] as const) {
    it(`${control} stops local media tracking while delivery is pending`, async () => {
      const { manager, task, employee } = await fixture()
      let waiting = false
      let deliver!: () => void
      const delivery = new Promise<void>(resolve => { deliver = resolve })
      const stopped: string[] = []
      const runtime = new TaskRuntime({
        taskManager: manager, getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent: () => {},
        onApprovalRequest: () => {}, resolveEmployee: () => employee,
        media: { async prepareRun() { return undefined }, async waitForRun() { waiting = true; await delivery }, async stopTask(id) { stopped.push(id); deliver() } },
        createWorker: () => ({ async run() {}, async abort() {}, async dispose() {} }),
      })
      try {
        await runtime.executeTask(task.id)
        await waitFor(() => waiting)
        if (control === 'pause') await runtime.pauseTask(task.id)
        else if (control === 'cancel') await runtime.cancelTask(task.id)
        else await runtime.stopAll()
        assert.deepEqual(stopped, [task.id])
        assert.equal((await manager.getTask(task.id))?.status, control === 'shutdown' ? TaskStatus.INTERRUPTED : TaskStatus.PAUSED)
      } finally { deliver(); await runtime.stopAll() }
    })
  }

  it('does not start a worker when pause wins during media preparation', async () => {
    const { manager, task, employee } = await fixture()
    let preparing = false
    let finishPreparation!: (value: MediaHostTools | undefined) => void
    const preparation = new Promise<MediaHostTools | undefined>(resolve => { finishPreparation = resolve })
    let workersCreated = 0
    const runtime = new TaskRuntime({
      taskManager: manager, getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent: () => {},
      onApprovalRequest: () => {}, resolveEmployee: () => employee,
      media: { async prepareRun() { preparing = true; return preparation }, async waitForRun() { assert.fail('Paused setup must not wait for delivery.') }, async stopTask() { finishPreparation(undefined) } },
      createWorker: () => { workersCreated++; return { async run() {}, async abort() {}, async dispose() {} } },
    })
    try {
      await runtime.executeTask(task.id)
      await waitFor(() => preparing)
      await runtime.pauseTask(task.id)
      assert.equal(workersCreated, 0)
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.PAUSED)
      assert.equal((await manager.getTask(task.id))?.activeRunId, null)
    } finally { finishPreparation(undefined); await runtime.stopAll() }
  })

  it('does not mark a run completed or stop original media tracking when delivery fails', async () => {
    const { manager, task, employee } = await fixture()
    let stopped = false
    const runtime = new TaskRuntime({
      taskManager: manager, getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent: () => {},
      onApprovalRequest: () => {}, resolveEmployee: () => employee,
      media: { async prepareRun() { return undefined }, async waitForRun() { throw new Error('Image delivery is incomplete.') }, async stopTask() { stopped = true } },
      createWorker: () => ({ async run() {}, async abort() {}, async dispose() {} }),
    })
    await runtime.executeTask(task.id)
    await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
    assert.equal((await manager.getTask(task.id))?.status, TaskStatus.FAILED)
    assert.equal(stopped, false)
    await runtime.stopAll()
  })
})

describe('TaskRuntime video lifecycle', () => {
  async function fixture() {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-video', 'enterprise-video')
    const task = await manager.createTask('video', 'create an video', join(userData, 'workspace'), 'employee-video')
    const employee: EmployeeRuntimeConfig = {
      subscriptionId: 'employee-video', modelId: 'model-video', gatewayUrl: 'http://gateway', systemPrompt: 'Trusted video instructions.',
    }
    return { manager, task, employee }
  }

  it('passes the prompt and facade, binds approvals, and waits for delivery before finalizing', async () => {
    const { manager, task, employee } = await fixture()
    const host: VideoHostTools = { names: ['video_get_job'], execute: async () => null }
    let prepared: Parameters<VideoRunPort['prepareRun']>[0] | undefined
    let context: PiTaskWorkerOptions['context'] | undefined
    let waiting = false
    let deliver!: () => void
    const delivery = new Promise<void>(resolve => { deliver = resolve })
    const requests: ToolAuthorizationRequest[] = []
    const runtime = new TaskRuntime({
      taskManager: manager, getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent: () => {},
      onApprovalRequest: request => requests.push(request), resolveEmployee: () => employee,
      video: {
        async prepareRun(input) { prepared = input; return host },
        async waitForRun(taskId, runId) { assert.equal(taskId, task.id); assert.equal(runId, context?.runId); waiting = true; await delivery },
        async stopTask() { deliver() },
      },
      createWorker: options => {
        context = options.context
        assert.equal(context.systemPrompt, employee.systemPrompt)
        assert.equal(context.videoTools, host)
        return { async run() {}, async abort() {}, async dispose() {} }
      },
    })
    try {
      await runtime.executeTask(task.id)
      await waitFor(() => waiting)
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.RUNNING)
      assert.equal(prepared?.employee, employee)
      assert.equal(prepared?.runId, context?.runId)
      assert.equal(requests.length, 0)
      deliver()
      await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.COMPLETED)
    } finally { deliver(); await runtime.stopAll() }
  })

  for (const control of ['pause', 'cancel', 'shutdown'] as const) {
    it(`${control} stops local video tracking while delivery is pending`, async () => {
      const { manager, task, employee } = await fixture()
      let waiting = false
      let deliver!: () => void
      const delivery = new Promise<void>(resolve => { deliver = resolve })
      const stopped: string[] = []
      const runtime = new TaskRuntime({
        taskManager: manager, getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent: () => {},
        onApprovalRequest: () => {}, resolveEmployee: () => employee,
        video: { async prepareRun() { return undefined }, async waitForRun() { waiting = true; await delivery }, async stopTask(id) { stopped.push(id); deliver() } },
        createWorker: () => ({ async run() {}, async abort() {}, async dispose() {} }),
      })
      try {
        await runtime.executeTask(task.id)
        await waitFor(() => waiting)
        if (control === 'pause') await runtime.pauseTask(task.id)
        else if (control === 'cancel') await runtime.cancelTask(task.id)
        else await runtime.stopAll()
        assert.deepEqual(stopped, [task.id])
        assert.equal((await manager.getTask(task.id))?.status, control === 'shutdown' ? TaskStatus.INTERRUPTED : TaskStatus.PAUSED)
      } finally { deliver(); await runtime.stopAll() }
    })
  }

  it('does not start a worker when pause wins during video preparation', async () => {
    const { manager, task, employee } = await fixture()
    let preparing = false
    let finishPreparation!: (value: VideoHostTools | undefined) => void
    const preparation = new Promise<VideoHostTools | undefined>(resolve => { finishPreparation = resolve })
    let workersCreated = 0
    const runtime = new TaskRuntime({
      taskManager: manager, getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent: () => {},
      onApprovalRequest: () => {}, resolveEmployee: () => employee,
      video: { async prepareRun() { preparing = true; return preparation }, async waitForRun() { assert.fail('Paused setup must not wait for delivery.') }, async stopTask() { finishPreparation(undefined) } },
      createWorker: () => { workersCreated++; return { async run() {}, async abort() {}, async dispose() {} } },
    })
    try {
      await runtime.executeTask(task.id)
      await waitFor(() => preparing)
      await runtime.pauseTask(task.id)
      assert.equal(workersCreated, 0)
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.PAUSED)
      assert.equal((await manager.getTask(task.id))?.activeRunId, null)
    } finally { finishPreparation(undefined); await runtime.stopAll() }
  })

  it('does not mark a run completed or stop original video tracking when delivery fails', async () => {
    const { manager, task, employee } = await fixture()
    let stopped = false
    const runtime = new TaskRuntime({
      taskManager: manager, getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent: () => {},
      onApprovalRequest: () => {}, resolveEmployee: () => employee,
      video: { async prepareRun() { return undefined }, async waitForRun() { throw new Error('Video delivery is incomplete.') }, async stopTask() { stopped = true } },
      createWorker: () => ({ async run() {}, async abort() {}, async dispose() {} }),
    })
    await runtime.executeTask(task.id)
    await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
    assert.equal((await manager.getTask(task.id))?.status, TaskStatus.FAILED)
    assert.equal(stopped, false)
    await runtime.stopAll()
  })
})

for (const kind of ['image cooldown', 'video wait expiry'] as const) {
  it(`does not stop the whole media task on ${kind}`, async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-media', 'enterprise-media')
    const task = await manager.createTask('media', 'deliver the original media', join(userData, 'workspace'), 'employee-media')
    const employee: EmployeeRuntimeConfig = { subscriptionId: 'employee-media', modelId: 'model-media', gatewayUrl: 'http://gateway' }
    const image = kind === 'image cooldown', stopped: string[] = []
    let runId: string | undefined, finished: string | undefined
    const runtime = new TaskRuntime({
      taskManager: manager, getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent: () => {},
      onApprovalRequest: () => {}, resolveEmployee: () => employee,
      media: { async prepareRun(input) { runId = input.runId; return undefined }, async waitForRun() {
        if (image) throw new ImageDownloadDeferredError(new Error('429'))
      }, async stopTask() { stopped.push('image') } },
      video: { async prepareRun() { return undefined }, async waitForRun() {
        if (!image) throw new Error(RUNTIME_FAILURE_MESSAGES.MEDIA_WAIT_EXPIRED)
      }, async stopTask() { stopped.push('video') }, async finishRun(_taskId, id) { finished = id } },
      createWorker: () => ({ async run() {}, async abort() {}, async dispose() {} }),
    })
    try {
      await runtime.executeTask(task.id)
      await waitFor(async () => !!finished)
      assert.ok(runId)
      assert.equal(finished, runId)
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.FAILED)
      assert.deepEqual(stopped, [])
    } finally { await runtime.stopAll() }
  })
}

describe('TaskRuntime resource boundaries', () => {
  it('runs tasks for the same employee concurrently in disjoint workspaces', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const first = await manager.createTask('first', 'one', join(userData, 'workspace-a'), 'employee-a')
    const second = await manager.createTask('second', 'two', join(userData, 'workspace-b'), 'employee-a')
    const started: string[] = []
    const release: Array<() => void> = []
    const employee: EmployeeRuntimeConfig = { subscriptionId: 'employee-a', modelId: 'model-a', gatewayUrl: 'http://gateway' }
    const runtime = new TaskRuntime({
      taskManager: manager,
      getRefreshToken: () => 'refresh-token',
      onAuthenticationRequired: () => {},
      onEvent: () => {},
      onApprovalRequest: () => {},
      resolveEmployee: id => id === employee.subscriptionId ? employee : null,
      createWorker: options => ({
        async run() {
          started.push(options.context.taskId)
          await new Promise<void>(resolve => release.push(resolve))
        },
        async abort() {},
        async dispose() {},
      }),
    })

    await Promise.all([runtime.executeTask(first.id), runtime.executeTask(second.id)])
    await waitFor(() => started.length === 2)
    assert.deepEqual(new Set(started), new Set([first.id, second.id]))
    release.splice(0).forEach(resolve => resolve())
    await waitFor(async () => {
      const tasks = await manager.getAllTasks()
      return tasks.every(task => task.status === TaskStatus.COMPLETED && task.activeRunId === null)
    })
  })

  it('serializes tasks that overlap the same workspace', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const workspace = join(userData, 'shared-workspace')
    const first = await manager.createTask('first', 'one', workspace, 'employee-a')
    const second = await manager.createTask('second', 'two', workspace, 'employee-a')
    const started: string[] = []
    const release: Array<() => void> = []
    const employee: EmployeeRuntimeConfig = { subscriptionId: 'employee-a', modelId: 'model-a', gatewayUrl: 'http://gateway' }
    const runtime = new TaskRuntime({
      taskManager: manager,
      getRefreshToken: () => 'refresh-token',
      onAuthenticationRequired: () => {},
      onEvent: () => {},
      onApprovalRequest: () => {},
      resolveEmployee: id => id === employee.subscriptionId ? employee : null,
      createWorker: options => ({
        async run() {
          started.push(options.context.taskId)
          await new Promise<void>(resolve => release.push(resolve))
        },
        async abort() {},
        async dispose() {},
      }),
    })

    await Promise.all([runtime.executeTask(first.id), runtime.executeTask(second.id)])
    await waitFor(() => started.length === 1)
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(started.length, 1)
    release.splice(0).forEach(resolve => resolve())
    await waitFor(() => started.length === 2)
    release.splice(0).forEach(resolve => resolve())
    await waitFor(async () => (await manager.getAllTasks()).every(task => task.status === TaskStatus.COMPLETED && task.activeRunId === null))
  })
})

describe('SEP platform-shaped conversation fixture', () => {
  it('runs a conversation with the platform subscription/model identifiers and real skill context', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    const runStore = new TaskRunStore(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-1', 'enterprise-1')
    const task = await manager.createTask('????', '???????', undefined, SEP_TEST_SUBSCRIPTION.subscriptionId)
    const seen: { subscriptionId: string; modelId: string; skillPaths?: string[] }[] = []
    const runtime = new TaskRuntime({
      taskManager: manager,
      taskRunStore: runStore,
      getRefreshToken: () => 'refresh-token',
      onAuthenticationRequired: () => {},
      onEvent: () => {},
      onApprovalRequest: () => {},
      resolveEmployee: id => id === SEP_TEST_SUBSCRIPTION.subscriptionId
        ? { subscriptionId: SEP_TEST_SUBSCRIPTION.subscriptionId, modelId: SEP_TEST_SUBSCRIPTION.allowedModels[0]!, gatewayUrl: 'https://longdaosep.cn/api/gateway/v1', additionalSkillPaths: ['/skills/orders/v1.0.0'] }
        : null,
      createWorker: options => ({
        async run() {
          seen.push({ subscriptionId: options.context.subscriptionId, modelId: options.context.modelId, skillPaths: options.context.additionalSkillPaths })
          await options.onEvent({ taskId: options.context.taskId, runId: options.context.runId, subscriptionId: options.context.subscriptionId, sequence: 1, type: 'text_delta', occurredAt: Date.now(), data: { text: `??${SEP_TEST_SUBSCRIPTION.name}????` } })
          await options.onEvent({ taskId: options.context.taskId, runId: options.context.runId, subscriptionId: options.context.subscriptionId, sequence: 2, type: 'agent_end', occurredAt: Date.now(), data: {} })
        },
        async abort() {},
        async dispose() {},
      }),
    })
    await runtime.executeTask(task.id, { conversation: true })
    await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
    assert.deepEqual(seen, [{ subscriptionId: 'sub-1', modelId: 'sep-employee', skillPaths: ['/skills/orders/v1.0.0'] }])
    assert.equal((await manager.getTask(task.id))?.status, TaskStatus.COMPLETED)
  })
})

describe('conversation task lifecycle', () => {
  it('queries the linked task and historical run from a scheduled follow-up window', async t => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    const runStore = new TaskRunStore(userData)
    const owner = { memberId: 'member-a', enterpriseId: 'enterprise-a' }
    await manager.initialize()
    await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
    const task = await manager.createTask('定时日报', '这个任务是什么？本次执行结果如何？', userData, 'employee-a', {
      id: 'followup-chat', followup: { taskId: 'source-work', definitionId: 'linked-task', occurrenceId: 'linked-run' },
    })
    const definition: ScheduledDefinition = {
      id: 'linked-task', revision: 1, enabled: true, deleted: false, nextRunAt: 3000, createdAt: 1, updatedAt: 1,
      plan: null, planInputKey: null, input: {
        mode: 'general', modelId: 'model-a', name: '定时日报', goal: '汇总销售数据', workDir: userData,
        scheduledAt: 1000, timezone: 'Asia/Shanghai', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' },
      },
    }
    assert.equal(definition.input.mode, 'general')
    const sourceRun: ScheduledOccurrence = {
      id: 'linked-run', taskId: 'source-work', definitionId: definition.id, revision: 1,
      input: { ...definition.input, permissions: { preset: 'full-local', approvalMode: 'auto-approve', unattendedFileAccess: true as const } },
      plan: { status: 'ready', objective: '日报', instruction: '汇总数据', expectedOutput: '日报', deliverables: [] },
      status: 'completed', scheduledAt: 1000, firstEligibleAt: 1000, startDeadline: 1500, startedAt: 1001, finishedAt: 1002,
      nextRetryAt: null, error: null, attempts: [], stopReason: null,
    }
    const source = task.scheduledFollowup!
    const current = { ...definition, input: sourceRun.input }
    assert.equal(scheduledFollowupFilePermission(source, [sourceRun], [current]), 'full-local')
    for (const definitions of [[], [definition], [{ ...current, deleted: true }]]) {
      assert.equal(scheduledFollowupFilePermission(source, [sourceRun], definitions), 'workspace-edit')
    }
    for (const change of [{ id: 'other' }, { taskId: 'other' }, { definitionId: 'other' }, { status: 'failed' as const }]) {
      assert.equal(scheduledFollowupFilePermission(source, [{ ...sourceRun, ...change }], [current]), 'workspace-edit')
    }
    assert.equal(scheduledFollowupFilePermission(source, [{ ...sourceRun, input: definition.input }], [current]), 'workspace-edit')
    assert.equal(scheduledFollowupFilePermission(source, [{ ...sourceRun, input: { ...definition.input,
      permissions: { preset: 'full-local', approvalMode: 'auto-approve' } } }], [current]), 'workspace-edit')
    const plan: WorkPlan = {
      schemaVersion: 1, id: task.id, owner, sourceDraftId: 'draft', sourceDraftRevision: 1, planHash: 'hash', createdAt: Date.now(),
      mode: 'conversation', title: task.title, goal: task.prompt, confirmedInputs: [],
      conversation: { participants: [{ subscriptionId: 'employee-a', modelId: 'model-a' }], activeSubscriptionId: 'employee-a' },
      nodes: [], workspace: { mode: 'shared', path: userData },
      permissions: effectivePermissionPolicy({ preset: 'workspace-edit' }),
    }
    const access: unknown[] = []
    const report = join(await makeUserDataDir(), '订单退款结算分析总结.md')
    let readError: Error | undefined
    let empty = false
    await writeFile(report, 'report contents')
    const resolved: string[] = []
    const unexpected = async (): Promise<never> => assert.fail('query must not change a schedule')
    const runtime = new TaskRuntime({
      scheduledFollowupPaths: async (scope, run, canRead, _signal, edits) => {
        assert.deepEqual(scope, owner)
        assert.equal(run.id, sourceRun.id)
        assert.ok(canRead(report))
        if (empty) return []
        if (access.length) assert.match(edits?.[report] ?? '', /^[a-f0-9]{64}$/)
        return [report]
      },
      workPlanStore: { get: async () => plan, save: async () => {} },
      authorizeEmployee: async (subscriptionId, modelId) => ({ subscriptionId, modelId: modelId ?? 'model-a', gatewayUrl: 'http://gateway' }),
      taskManager: manager, taskRunStore: runStore, getRefreshToken: () => 'fixture',
      onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest: () => assert.fail('query should not require approval'),
      resolveEmployee: subscriptionId => ({ subscriptionId, modelId: 'model-a', gatewayUrl: 'http://gateway' }),
      scheduledTaskManagement: {
        list: async () => {
          if (readError) throw readError
          return {
            definitions: [{ ...definition, id: 'other-task' }, current],
            occurrences: [{ ...sourceRun, id: 'newer-run', taskId: 'other-work', scheduledAt: 2000, status: 'failed' }, sourceRun],
          }
        },
        updateConversationSchedule: unexpected, pause: unexpected, plan: unexpected, confirm: unexpected,
        interpretTime: unexpected, workSource: unexpected, create: unexpected, createAndEnable: unexpected, edit: unexpected, createFromWork: unexpected,
        editFromWork: unexpected, check: unexpected, cancel: unexpected, resume: unexpected,
        runScheduledTaskNow: unexpected, rerunScheduledRun: unexpected,
      },
      createWorker: ({ context, onSessionCreated }) => ({
        async run(prompt) {
          access.push(context.toolPolicy?.fileAccess)
          if (readError || empty) {
            assert.doesNotMatch(prompt, /【本次定时执行的原文件】|\n\[\]/)
            return
          }
          assert.equal(context.toolPolicy?.confirmFileWrites, true)
          assert.ok(prompt.includes(JSON.stringify([report])))
          if (access.length === 1) {
            await writeFile(report, 'updated')
            await context.registerWrittenFile!(report)
          } else assert.match(prompt, /【本会话追问修改后的文件】/)
          assert.ok(!prompt.includes('report contents'))
          resolved.push(report)
          await mkdir(context.sessionDir, { recursive: true })
          const sessionFile = join(context.sessionDir, 'session.jsonl')
          await writeFile(sessionFile, '{}\n', 'utf8')
          await onSessionCreated?.({ sessionId: 'session', sessionFile })
          const manage = context.conversationScheduleManagement!
          const detail = await manage({ tool: SCHEDULE_QUERY_TOOL, input: { view: 'task', target: { fromConversation: true }, includeGoal: true } })
          assert.equal(detail.status, 'ok')
          assert.partialDeepStrictEqual(detail.data, { id: 'linked-task', title: '定时日报', goal: '汇总销售数据', nextRunAt: 3000 })
          assert.ok(prompt.includes('target={"id":"linked-task"}'))
          const runId = /runId="([^"]+)"/u.exec(prompt)?.[1]
          assert.ok(runId)
          const run = await manage({ tool: SCHEDULE_QUERY_TOOL, input: { view: 'run', runId } })
          assert.equal(run.status, 'ok')
          assert.partialDeepStrictEqual(run.data, { id: 'linked-run', definitionId: 'linked-task', status: 'completed' })
        },
        async abort() {},
        async dispose() {},
      }),
    })
    t.after(() => runtime.stopAll())
    await runtime.executeTask(task.id, { conversation: true })
    await waitFor(() => !runtime.hasConversationRun(task.id), 6000)
    assert.equal((await manager.getTask(task.id))?.status, TaskStatus.COMPLETED)
    await runtime.continueConversation(task.id, '再看一次')
    await waitFor(() => !runtime.hasConversationRun(task.id), 6000)
    assert.equal((await manager.getTask(task.id))?.status, TaskStatus.COMPLETED)
    assert.deepEqual(access, ['local', 'local'])
    assert.deepEqual(resolved, [report, report])
    empty = true
    await runtime.continueConversation(task.id, '没有原件')
    await waitFor(() => !runtime.hasConversationRun(task.id), 6000)
    assert.equal((await manager.getTask(task.id))?.status, TaskStatus.COMPLETED)
    readError = new AppError('PERSISTENCE_ERROR')
    await runtime.continueConversation(task.id, '继续讨论')
    await waitFor(() => !runtime.hasConversationRun(task.id), 6000)
    assert.equal((await manager.getTask(task.id))?.status, TaskStatus.COMPLETED)
    assert.deepEqual(access, ['local', 'local', 'local', 'workspace'])
    readError = new AppError('AUTH_REQUIRED')
    await runtime.continueConversation(task.id, '已切换用户')
    await waitFor(() => !runtime.hasConversationRun(task.id), 6000)
    assert.equal((await manager.getTask(task.id))?.status, TaskStatus.FAILED)
    assert.equal(access.length, 4)
    assert.equal(plan.permissions.preset, 'workspace-edit')
  })

  for (const control of ['pause', 'cancel', 'shutdown'] as const) {
    it(`does not start a worker when knowledge retrieval resolves after ${control}`, async () => {
      const userData = await makeUserDataDir()
      const manager = new TaskManager(userData)
      await manager.initialize()
      await manager.setCurrentUser('member-a', 'enterprise-a')
      const task = await manager.createTask('chat', 'knowledge base question', undefined, 'employee-a')
      let signal: AbortSignal | undefined
      let resolveSearch!: () => void
      const search = new Promise<void>(resolve => { resolveSearch = resolve })
      let started = false
      const runtime = new TaskRuntime({
        taskManager: manager, taskRunStore: new TaskRunStore(userData),
        getRefreshToken: () => 'fixture', onAuthenticationRequired: () => {}, onEvent: () => {}, onApprovalRequest: () => {},
        resolveEmployee: subscriptionId => ({ subscriptionId, modelId: 'model-a', gatewayUrl: 'http://gateway' }),
        knowledgeSearch: async (_query, searchSignal) => {
          signal = searchSignal
          await search
          return { status: 'NO_MATCH', actualStrategy: 'hybrid', degraded: false, partial: false, durationMs: 1, results: [] }
        },
        createWorker: () => ({
          async run() { started = true }, async abort() {}, async dispose() {},
        }),
      })
      await runtime.executeTask(task.id, { conversation: true, knowledge: { mode: 'auto', knowledgeBaseIds: ['kb'] } })
      await waitFor(() => signal !== undefined)
      const stopping = control === 'pause' ? runtime.pauseTask(task.id)
        : control === 'cancel' ? runtime.cancelTask(task.id) : runtime.stopAll()
      await waitFor(() => signal?.aborted === true)
      resolveSearch()
      await stopping
      assert.equal(started, false, 'a late search response must not start the cancelled worker')
      const settled = await manager.getTask(task.id)
      assert.equal(settled?.activeRunId, null)
      assert.equal(settled?.status, control === 'shutdown' ? TaskStatus.INTERRUPTED : TaskStatus.PAUSED)
    })
  }

  it('bounds retrieval queries without truncating a long user message sent to the worker', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const prompt = 'knowledge base ' + 'a'.repeat(1_500)
    const task = await manager.createTask('chat', prompt, undefined, 'employee-a')
    let query = ''
    let workerPrompt = ''
    const runtime = new TaskRuntime({
      taskManager: manager, taskRunStore: new TaskRunStore(userData),
      getRefreshToken: () => 'fixture', onAuthenticationRequired: () => {}, onEvent: () => {}, onApprovalRequest: () => {},
      resolveEmployee: subscriptionId => ({ subscriptionId, modelId: 'model-a', gatewayUrl: 'http://gateway' }),
      knowledgeSearch: async value => {
        query = value.query
        assert.ok(value.query.length <= 1_000)
        return { status: 'NO_MATCH', actualStrategy: 'hybrid', degraded: false, partial: false, durationMs: 1, results: [] }
      },
      createWorker: () => ({
        async run(value) { workerPrompt = value }, async abort() {}, async dispose() {},
      }),
    })
    await runtime.executeTask(task.id, { conversation: true, knowledge: { mode: 'auto', knowledgeBaseIds: ['kb'] } })
    await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
    assert.equal(query, prompt.slice(0, 1_000))
    assert.ok(workerPrompt.startsWith(prompt))
    assert.match(workerPrompt, /没有检索到匹配资料/)
  })

  it('keeps a conversation task open and reuses its shared session file across turns', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    const runStore = new TaskRunStore(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const task = await manager.createTask('chat', 'first', undefined, 'employee-a')
    const employee: EmployeeRuntimeConfig = { subscriptionId: 'employee-a', modelId: 'model-a', gatewayUrl: 'http://gateway' }
    const sessionFiles: string[] = []
    const knowledgeQueries: string[] = []
    let count = 0
    const runtime = new TaskRuntime({
      taskManager: manager,
      taskRunStore: runStore,
      getRefreshToken: () => 'refresh-token',
      onAuthenticationRequired: () => {},
      onEvent: () => {},
      onApprovalRequest: () => {},
      knowledgeSearch: async query => {
        knowledgeQueries.push(query.query)
        return { status: 'MATCHED', actualStrategy: 'hybrid', degraded: false, partial: false, durationMs: 1,
          results: [{ sourceId: 'source', knowledgeBaseId: 'kb', knowledgeBaseName: 'Internal', documentId: 'doc',
            documentName: 'Handbook', versionId: 'v1', content: `Reference for ${query.query}`, location: {} }] }
      },
      resolveEmployee: id => id === employee.subscriptionId ? employee : null,
      createWorker: options => ({
        async run(prompt) {
          count++
          assert.match(prompt, /Reference for/)
          const file = join(options.context.sessionDir, 'shared-session.jsonl')
          await mkdir(options.context.sessionDir, { recursive: true })
          await writeFile(file, '{}\n', { encoding: 'utf8' })
          sessionFiles.push(options.context.resumeSessionFile ?? file)
          await options.onSessionCreated?.({ sessionId: 'shared-session', sessionFile: file })
          await options.onEvent({ taskId: options.context.taskId, runId: options.context.runId, subscriptionId: options.context.subscriptionId, sequence: 1, type: 'text_delta', occurredAt: Date.now(), data: { text: `answer-${count}` } })
        },
        async abort() {},
        async dispose() {},
      }),
    })

    const knowledge = { mode: 'manual' as const, knowledgeBaseIds: ['kb'], sources: [{ knowledgeBaseId: 'kb', sourceId: 'source' }] }
    await runtime.executeTask(task.id, { conversation: true, knowledge })
    await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
    assert.equal((await manager.getTask(task.id))?.status, TaskStatus.COMPLETED)
    await runtime.continueConversation(task.id, 'second', { knowledge })
    await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
    assert.equal(count, 2)
    assert.deepEqual(knowledgeQueries, ['first', 'second'])
    assert.equal(sessionFiles[1], sessionFiles[0])
    const scope = { memberId: 'member-a', enterpriseId: 'enterprise-a' }
    const messages = await projectTaskMessages({ listRuns: id => runStore.list(scope, id), getTimeline: (id, runId) => runStore.events.getTimeline(scope, id, runId) }, task.id, 'legacy')
    assert.deepEqual(messages.map(message => message.content), ['first', 'answer-1', 'second', 'answer-2'])
  })

  it('does not restore an earlier knowledge scope when retrying after an explicit none selection', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData); const runStore = new TaskRunStore(userData)
    await manager.initialize(); await manager.setCurrentUser('member-a', 'enterprise-a')
    const task = await manager.createTask('retry knowledge', '按公司制度回答', undefined, 'employee-a')
    const searches: string[] = []; let attempts = 0
    const runtime = new TaskRuntime({
      taskManager: manager, taskRunStore: runStore, getRefreshToken: () => 'fixture', onAuthenticationRequired: () => {}, onEvent: () => {}, onApprovalRequest: () => {},
      resolveEmployee: id => ({ subscriptionId: id, modelId: 'model', gatewayUrl: 'http://gateway' }),
      knowledgeSearch: async request => { searches.push(request.query); return { status: 'NO_MATCH', actualStrategy: 'hybrid', degraded: false, partial: false, durationMs: 1, results: [] } },
      createWorker: options => ({ async run() { attempts++; await mkdir(options.context.sessionDir, { recursive: true }); await writeFile(join(options.context.sessionDir, 'session.jsonl'), '{}\n'); await options.onSessionCreated?.({ sessionId: 's', sessionFile: join(options.context.sessionDir, 'session.jsonl') }); if (attempts === 2) throw new Error('retry') }, async abort() {}, async dispose() {} }),
    })
    await runtime.executeTask(task.id, { conversation: true, knowledge: { mode: 'auto', knowledgeBaseIds: ['kb'] } })
    await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
    await runtime.continueConversation(task.id, '这次不要查知识库', { knowledge: { mode: 'none', knowledgeBaseIds: [] } })
    await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
    await runtime.retryTask(task.id, { conversation: true })
    await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
    assert.deepEqual(searches, ['按公司制度回答'])
  })

  it('preserves the selected model and permission policy on first and subsequent conversation turns', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const task = await manager.createTask('configured chat', 'first', undefined, 'employee-a')
    const plan: WorkPlan = {
      schemaVersion: 1, id: task.id, owner: { memberId: 'member-a', enterpriseId: 'enterprise-a' },
      sourceDraftId: 'draft', sourceDraftRevision: 1, planHash: 'hash', createdAt: Date.now(),
      mode: 'conversation', title: 'configured chat', goal: 'first', confirmedInputs: [],
      conversation: { participants: [{ subscriptionId: 'employee-a', modelId: 'selected' }], activeSubscriptionId: 'employee-a' },
      nodes: [], workspace: { mode: 'shared', path: null },
      permissions: effectivePermissionPolicy({ preset: 'workspace-edit', approvalMode: 'auto-approve' }),
    }
    const contexts: PiTaskWorkerOptions['context'][] = []
    const employeeProfile = {
      name: 'Frontend employee', position: 'Frontend Developer',
      functionalCategory: 'Engineering', description: 'Build web interfaces',
    }
    const runtime = new TaskRuntime({
      taskManager: manager, taskRunStore: new TaskRunStore(userData),
      workPlanStore: { get: async () => plan, save: async () => {} },
      getRefreshToken: () => 'fixture', onAuthenticationRequired: () => {}, onEvent: () => {}, onApprovalRequest: () => {},
      resolveEmployee: subscriptionId => ({ subscriptionId, modelId: 'default', gatewayUrl: 'http://gateway' }),
      authorizeEmployee: async (subscriptionId, modelId) => ({ subscriptionId, modelId: modelId ?? 'wrong-default', gatewayUrl: 'http://gateway', employeeProfile }),
      createWorker: options => ({
        async run() {
          contexts.push(options.context)
          await mkdir(options.context.sessionDir, { recursive: true })
          const sessionFile = join(options.context.sessionDir, 'session.jsonl')
          await writeFile(sessionFile, '{}\n', 'utf8')
          await options.onSessionCreated?.({ sessionId: 'session', sessionFile })
        },
        async abort() {}, async dispose() {},
      }),
    })
    await runtime.executeTask(task.id, { conversation: true })
    await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
    await runtime.continueConversation(task.id, 'second')
    await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
    assert.equal(contexts.length, 2)
    for (const context of contexts) {
      assert.deepEqual(context.employeeProfile, employeeProfile)
      assert.equal(context.modelId, 'selected')
      assert.equal(context.toolPolicy?.preset, 'workspace-edit')
      assert.equal(context.toolPolicy?.approvalMode, 'confirm-each')
      assert.ok(context.toolPolicy?.allowedTools.includes('write'))
      assert.ok(!context.toolPolicy?.allowedTools.includes('bash'))
    }
  })

  for (const preset of ['full-local', 'workspace-edit', 'read-only'] as const) {
    it(`runs local media without a popup when the conversation can write (${preset})`, async () => {
      const userData = await makeUserDataDir()
      const manager = new TaskManager(userData)
      await manager.initialize()
      await manager.setCurrentUser('member-a', 'enterprise-a')
      const task = await manager.createTask('general chat', 'compose a photo and a clip')
      // Attachment resolution below stops the operation before any binary runs.
      await Promise.all((['ffmpeg', 'ffprobe'] as const).map(tool => writeFile(join(userData, localMediaExecutable(tool)), '', { mode: 0o755 })))
      const ref = { attachmentId: 'clip', sha256: '0'.repeat(64) }
      const attachment = { ...ref, displayName: 'clip.mp4', mediaType: 'video/mp4',
        readPath: join(userData, 'clip.mp4'), byteLength: 42, extractionStatus: 'not-required' }
      const photoRef = { attachmentId: 'photo', sha256: '1'.repeat(64) }
      const photo = { ...attachment, ...photoRef, displayName: 'photo.jpg', mediaType: 'image/jpeg', readPath: join(userData, 'photo.jpg') }
      const plan: WorkPlan = {
        schemaVersion: 1, id: task.id, owner: { memberId: 'member-a', enterpriseId: 'enterprise-a' },
        sourceDraftId: 'draft', sourceDraftRevision: 1, planHash: 'hash', createdAt: Date.now(),
        mode: 'conversation', title: task.title, goal: task.prompt, confirmedInputs: [],
        conversation: { kind: 'general', modelId: 'model-a', participants: [], activeSubscriptionId: null },
        nodes: [], workspace: { mode: 'shared', path: null },
        permissions: effectivePermissionPolicy({ preset, approvalMode: 'auto-approve' }),
        inputSnapshot: { snapshotId: 'snapshot', inputDigest: 'digest', attachments: [ref, photoRef] },
      }
      const requests: ToolAuthorizationRequest[] = []
      const contexts: PiTaskWorkerOptions['context'][] = []
      let mediaReads = 0
      const employee = { subscriptionId: 'employee-a', modelId: 'model-a', gatewayUrl: 'http://gateway' }
      const runtime = new TaskRuntime({
        taskManager: manager, workPlanStore: { get: async () => plan, save: async () => {} },
        localMedia: new LocalMediaRuntime(userData, async () => assert.fail('an unavailable attachment must not create scratch files')),
        attachmentInputs: {
          describeTaskInputs: async () => [attachment, photo], resolvePlannerMaterials: async () => [],
          resolveTaskInputs: async (_scope, _taskId, refs) => {
            if (refs.length === 1) { mediaReads++; return { attachments: [], images: [], digest: 'digest' } }
            return { attachments: [attachment, photo], images: [], digest: 'digest' }
          },
        },
        getRefreshToken: () => 'fixture', onAuthenticationRequired: () => {}, onEvent: () => {},
        resolveEmployee: id => id === employee.subscriptionId ? employee : null,
        authorizeModel: async modelId => modelId === employee.modelId ? employee : null,
        onApprovalRequest: request => { requests.push(request); runtime.respondToApproval({ requestId: request.requestId, approved: false }) },
        createWorker: ({ context }) => ({
          async run() {
            contexts.push(context)
            if (!context.localMedia) return
            assert.deepEqual(await context.localMedia.execute({ operation: 'list' }), { files: [
              { attachmentId: 'clip', displayName: 'clip.mp4', kind: 'video' },
              { attachmentId: 'photo', displayName: 'photo.jpg', kind: 'image' },
            ] })
            assert.equal(requests.length, 0)
            await assert.rejects(context.localMedia.execute({ operation: 'trim', attachmentId: 'clip', start: 0, end: 1 }), /素材无法读取/)
          },
          async abort() {}, async dispose() {},
        }),
      })
      await runtime.executeTask(task.id)
      await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.COMPLETED)
      assert.equal(contexts.length, 1)
      assert.equal(contexts[0].toolPolicy?.preset, preset === 'read-only' ? 'read-only' : 'workspace-edit')
      assert.equal(!!contexts[0].localMedia, preset !== 'read-only')
      assert.deepEqual(requests, [])
      assert.equal(mediaReads, preset !== 'read-only' ? 1 : 0)
    })
  }

  it('selectively pushes renderer events while persisting the complete run timeline', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    const runStore = new TaskRunStore(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const task = await manager.createTask('chat', 'first', undefined, 'employee-a')
    const employee: EmployeeRuntimeConfig = { subscriptionId: 'employee-a', modelId: 'model-a', gatewayUrl: 'http://gateway' }
    const pushed: TaskExecutionEvent[] = []
    const runtime = new TaskRuntime({
      taskManager: manager,
      taskRunStore: runStore,
      getRefreshToken: () => 'refresh-token',
      onAuthenticationRequired: () => {},
      onEvent: event => pushed.push(event),
      onApprovalRequest: () => {},
      resolveEmployee: id => id === employee.subscriptionId ? employee : null,
      createWorker: options => ({
        async run() {
          assert.ok(options.context.fixedSystemPrompt?.includes(MODEL_THINKING_LANGUAGE_PROMPT))
          const base = { taskId: options.context.taskId, runId: options.context.runId, subscriptionId: options.context.subscriptionId, occurredAt: Date.now() }
          await options.onEvent({ ...base, sequence: 1, type: 'agent_start', data: {} })
          await options.onEvent({ ...base, sequence: 2, type: 'text_delta', data: { text: 'answer' } })
          await options.onEvent({ ...base, sequence: 3, type: 'tool_execution_start', data: { toolId: 'tool-1', toolName: 'write', input: { path: 'secret.txt' } } })
          await options.onEvent({ ...base, sequence: 4, type: 'tool_execution_end', data: { toolId: 'tool-1', toolName: 'write', success: true } })
          await options.onEvent({ ...base, sequence: 5, type: 'tool_execution_start', data: { toolId: 'tool-2', toolName: 'edit', input: { path: 'failed.txt' } } })
          await options.onEvent({ ...base, sequence: 6, type: 'tool_execution_end', data: { toolId: 'tool-2', toolName: 'edit', success: false } })
          await options.onEvent({ ...base, sequence: 7, type: 'tool_execution_start', data: { toolId: 'tool-3', toolName: 'edit', input: { path: 'updated.md' } } })
          await options.onEvent({ ...base, sequence: 8, type: 'tool_execution_end', data: { toolId: 'tool-3', toolName: 'edit', success: true } })
          await options.onEvent({ ...base, sequence: 9, type: 'agent_settled', data: {} })
          await options.onEvent({ ...base, sequence: 10, type: 'message_end', data: { message: { role: 'assistant', content: [
            { type: 'thinking', thinking: '检查目录。 Bearer private-value' },
            { type: 'thinking', thinking: 'opaque-block', redacted: true },
            { type: 'text', text: '最终回复' },
          ] } } })
          await options.onEvent({ ...base, sequence: 11, type: 'message_end',
            data: { message: { role: 'assistant', content: [{ type: 'text', text: '没有思考内容的回复' }] } } })
        },
        async abort() {},
        async dispose() {},
      }),
    })

    await runtime.executeTask(task.id, { conversation: true })
    await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
    assert.deepEqual((await manager.getTask(task.id))?.files, ['secret.txt', 'updated.md'])
    assert.deepEqual(pushed.map(event => event.type), ['text_delta', 'tool_execution_start', 'tool_execution_end',
      'tool_execution_start', 'tool_execution_end', 'tool_execution_start', 'tool_execution_end', 'model_thinking'])
    const runs = await runStore.list({ memberId: 'member-a', enterpriseId: 'enterprise-a' }, task.id)
    const timeline = await runStore.events.getTimeline({ memberId: 'member-a', enterpriseId: 'enterprise-a' }, task.id, runs[0]!.id)
    assert.deepEqual(timeline.map(event => event.type), ['agent_start', 'text_delta', 'tool_execution_start', 'tool_execution_end',
      'tool_execution_start', 'tool_execution_end', 'tool_execution_start', 'tool_execution_end', 'agent_settled', 'message_end', 'message_end', 'run_completed'])
    const service = new TaskService({
      scope: { currentScope: () => manager.getCurrentUserScope() }, taskManager: manager, taskRunStore: runStore,
      taskMetadataStore: new TaskMetadataStore(userData),
      get employees(): never { throw new Error('Timeline must not access the employee directory') },
      execution: async () => runtime,
    })
    const history = await service.timeline(task.id, runs[0]!.id)
    assert.deepEqual(pushed.at(-1), { ...timeline[9], type: 'model_thinking', data: { text: '检查目录。 Bearer [redacted]' } })
    assert.deepEqual(history.filter(event => event.type === 'model_thinking'), [pushed.at(-1)])
  })

  it('cancels an active conversation run while preserving its timeline', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    const runStore = new TaskRunStore(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const task = await manager.createTask('chat', 'first', undefined, 'employee-a')
    const employee: EmployeeRuntimeConfig = { subscriptionId: 'employee-a', modelId: 'model-a', gatewayUrl: 'http://gateway' }
    let release!: () => void
    const started = new Promise<void>(resolve => { release = resolve })
    const runtime = new TaskRuntime({
      taskManager: manager,
      taskRunStore: runStore,
      getRefreshToken: () => 'refresh-token',
      onAuthenticationRequired: () => {},
      onEvent: () => {},
      onApprovalRequest: () => {},
      resolveEmployee: id => id === employee.subscriptionId ? employee : null,
      createWorker: options => ({
        async run() {
          await options.onEvent({ taskId: options.context.taskId, runId: options.context.runId, subscriptionId: options.context.subscriptionId, sequence: 1, type: 'tool_execution_start', occurredAt: Date.now(), data: { toolId: 'tool-1', toolName: 'write' } })
          await started
        },
        async abort() { release() },
        async dispose() {},
      }),
    })

    await runtime.executeTask(task.id, { conversation: true })
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.RUNNING)
    const service = new TaskService({
      scope: { currentScope: () => manager.getCurrentUserScope() },
      taskManager: manager,
      taskRunStore: runStore,
      taskMetadataStore: new TaskMetadataStore(userData),
      get employees(): never { throw new Error('Stopping/deleting must not access the employee directory') },
      execution: async () => runtime,
    })
    await assert.rejects(service.delete(task.id), /任务正在执行/)
    await service.cancel(task.id, '资料需要修正')
    const settled = await manager.getTask(task.id)
    assert.equal(settled?.status, TaskStatus.PAUSED)
    assert.equal(settled?.error, '资料需要修正')
    assert.equal(settled?.activeRunId, null)
    const runs = await runStore.list({ memberId: 'member-a', enterpriseId: 'enterprise-a' }, task.id)
    assert.equal(runs[0]?.outcome, 'cancelled')
    const timeline = await runStore.events.getTimeline({ memberId: 'member-a', enterpriseId: 'enterprise-a' }, task.id, runs[0]!.id)
    assert.ok(timeline.some(event => event.type === 'SIDE_EFFECT_UNKNOWN'))
    await service.delete(task.id)
    assert.equal(await manager.getTask(task.id), null)
    assert.deepEqual(await service.list(), [])
    const reloaded = new TaskManager(userData)
    await reloaded.initialize()
    await reloaded.setCurrentUser('member-a', 'enterprise-a')
    assert.equal(await reloaded.getTask(task.id), null, 'deletion survives application restart')
  })
})

// Public surface regression coverage.
const PUBLIC_SIGNATURES = [
  'async executeTask(taskId: string, options: { conversation?: boolean; knowledge?: import(\'../../src/shared/knowledge-selection\').KnowledgeSelection; signal?: AbortSignal; beforeAdmission?: () => void; fullFileAccess?: boolean; scheduledNativeAdmission?: ScheduledNativeAdmission; remainingScheduledTime?: () => number } = {}): Promise<void> {',
  'async continueConversation(',
  'async getContextUsage(taskId: string)',
  'hasConversationRun(taskId: string): boolean {',
  'async switchConversationEmployee(taskId: string, subscriptionId: string, authorization?:',
  'async retryTask(taskId: string, options: { conversation?: boolean; nodeId?: string; inputReply?: ArrangementInputReply; signal?: AbortSignal } = {}): Promise<void> {',
  'async pauseTask(taskId: string): Promise<void> {',
  'async interruptConversation(taskId: string, expectedRunId: string, mode: \'steer\' | \'discard\' = \'steer\'): Promise<void> {',
  'async cancelTask(taskId: string, reason?: string): Promise<void> {',
  'async stopAll(): Promise<void> {',
  'releaseTaskResources(taskId: string, scope:',
  'async stopArrangement(taskId: string, reason?: string): Promise<void> {',
  'respondToApproval(response: { requestId: string; approved: boolean; reason?: string }): boolean {',
  'requestTaskToolApproval(request:',
  'pendingApproval(requestId: string): ToolAuthorizationRequest | undefined {',
]

describe('TaskRuntime public surface', () => {
  it('keeps the documented public methods including node-bound clarification replies', async () => {
    const source = await readFile(join(process.cwd(), 'electron', 'runtime', 'task-runtime.ts'), 'utf8')

    for (const signature of PUBLIC_SIGNATURES) {
      assert.ok(source.includes(`  ${signature}`), `missing public method: ${signature}`)
    }

    // Public members are intentionally limited to the documented runtime API.
    const declared = source
      .split(/\r?\n/)
      .flatMap(line => /^ {2}(?:async )?([A-Za-z_$][\w$]*)\(/.exec(line)?.slice(1, 2) ?? [])
      .filter(name => name !== 'constructor')
    assert.deepEqual(
      declared.sort(),
      [
        'cancelTask', 'confirmArrangementNodes', 'continueConversation', 'controlScriptJob', 'executeTask', 'getContextUsage', 'hasActiveScriptJobs', 'hasConversationRun', 'interruptConversation', 'pauseTask',
        'pendingApproval', 'releaseTaskResources', 'requestTaskToolApproval', 'respondToApproval', 'resumeScriptJobs', 'retryTask', 'scriptJobView', 'startWechatConversation', 'stopAll', 'stopArrangement', 'stopScriptJobs', 'switchConversationEmployee',
      ],
      'public method set changed: runtime must expose only the documented methods',
    )
  })

  it('delegates to the five collaborators instead of owning their state', async () => {
    const source = await readFile(join(process.cwd(), 'electron', 'runtime', 'task-runtime.ts'), 'utf8')

    for (const collaborator of ['RunQueue', 'WorkerRegistry', 'EventPipeline', 'WorkspaceLockManager', 'ToolApprovals']) {
      assert.ok(source.includes(collaborator), `runtime must delegate to ${collaborator}`)
    }

    // These states moved to collaborators and must not be reintroduced here.
    for (const field of ['this.queue', 'this.activeByTask', 'this.eventChains', 'this.responseBuffers', 'this.inFlightSideEffects']) {
      assert.ok(!source.includes(field), `${field} must stay outside the runtime`)
    }
  })
})
