import { after, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { TaskStatus, type TaskExecutionEvent } from '../../src/shared/types'
import { TaskManager } from './task-manager'
import { TaskRuntime } from './task-runtime'
import { TaskRunStore } from '../data/task-run-store'
import type { WorkPlan } from '../domain/arrangement-plan'
import { createArrangementExecutionState } from '../domain/arrangement-execution'
import type { ArrangementCheckpointStorePort } from '../data/arrangement-checkpoint-store'
import type { EmployeeRuntimeConfig, TaskWorkerPort } from './run-types'
import type { TaskOwnerScope } from '../data/scope-path'
import { ArrangementExecutor, buildArrangementNodePrompt } from './arrangement-executor'
import { buildArrangementNodeSystemPrompt } from './arrangement-node-prompts'
import { silentTaskMonitor, type TaskMonitorPort, type MonitorTaskQueuedInput, type MonitorTaskContentInput } from '../domain/task-monitor'
import type { MonitorParticipation } from '../common/platform/client-monitor-contract'
import type { MediaHostTools, MediaRunPort } from '../domain/media-tools'
import type { VideoHostTools, VideoRunPort } from '../domain/video-tools'
import type { EmployeeRuntimeSnapshot } from '../common/platform/employee-runtime-contract'
import { AppError } from '../errors/app-error'
import { ArrangementMediaService, type ArrangementMediaServiceOptions } from '../service/arrangement-media-service'
import type { ArrangementMediaLink } from '../domain/arrangement-media'
import { bindConversationScriptBackend, windowsScriptBackends } from './conversation-script-runtime'
import { powerShellTool, pythonTool } from '../pi/sdk/pi-coding-agent-adapter'
import { DEFAULT_SCRIPT_JOB_TIMEOUT_MS } from './script-run-limits'
import { assertPythonXlsx, mockPythonXlsx, pythonXlsxScript } from './python-xlsx-fixture'
import type { PiTaskWorkerContext } from '../pi/sdk/pi-task-worker'
import type { PiAgentSessionConfig } from '../pi/sdk/pi-agent-runtime'

const scope: TaskOwnerScope = { memberId: 'member-arrangement', enterpriseId: 'enterprise-arrangement' }
const employee: EmployeeRuntimeConfig = {
  subscriptionId: 'employee-a', modelId: 'primary-model', gatewayUrl: 'http://gateway.invalid',
}

async function waitFor(condition: () => Promise<boolean> | boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for condition.')
}

function plan(taskId: string): WorkPlan {
  return {
    id: taskId, schemaVersion: 1, sourceDraftId: 'draft-a', sourceDraftRevision: 1,
    owner: scope, mode: 'manual', title: 'Arrangement', goal: 'complete the work', conversation: null,
    nodes: [{
      id: 'node-a', subscriptionId: employee.subscriptionId, modelId: 'node-model', title: 'Node A',
      instruction: 'do node A', expectedOutput: 'a result', dependsOn: [], skillIds: [], requiresUserConfirmation: false,
    }],
    workspace: { mode: 'shared', path: null },
    permissions: {
      preset: 'workspace-edit', allowedTools: ['read', 'write'], allowedPaths: [], deniedPaths: [],
      requireApprovalFor: ['write'], commandPolicy: 'disabled', approvalMode: 'auto-approve',
    },
    confirmedInputs: [], planHash: 'plan-hash', createdAt: Date.now(),
  }
}

class MemoryPlanStore {
  constructor(private readonly value: WorkPlan) {}
  async get(): Promise<WorkPlan> { return structuredClone(this.value) }
  async save(): Promise<void> {}
}

class MemoryCheckpointStore implements ArrangementCheckpointStorePort {
  value: Awaited<ReturnType<ArrangementCheckpointStorePort['get']>> = null
  async save(_scope: TaskOwnerScope, checkpoint: NonNullable<Awaited<ReturnType<ArrangementCheckpointStorePort['get']>>>): Promise<void> { this.value = structuredClone(checkpoint) }
  async get(): Promise<Awaited<ReturnType<ArrangementCheckpointStorePort['get']>>> { return this.value ? structuredClone(this.value) : null }
}

describe('TaskRuntime arrangement integration', () => {
  const directories: string[] = []
  after(async () => { await Promise.all(directories.map(directory => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))) })

  for (const mode of ['workspace', 'python-only', 'powershell-only', 'no-backend', 'no-write', 'allowed-paths', 'denied-paths', 'read-only', 'full-local', 'direct', 'direct-disabled', 'direct-denied', 'reap-unknown'] as const) {
    it(`selects native scripts only within the ordinary arrangement grant: ${mode}`, async t => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'arr-')))
      directories.push(root)
      const manager = new TaskManager(root)
      await manager.initialize()
      await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
      const task = await manager.createTask('arrangement script', 'produce a result', undefined, employee.subscriptionId)
      const arrangement = plan(task.id)
      if (mode === 'allowed-paths') arrangement.permissions.allowedPaths = ['input']
      if (mode === 'denied-paths') arrangement.permissions.deniedPaths = ['private']
      if (mode === 'read-only' || mode === 'full-local') arrangement.permissions.preset = mode
      const full = mode.startsWith('direct')
      if (full) arrangement.permissions.preset = 'full-local'
      if (mode === 'direct-denied') arrangement.permissions.deniedPaths = ['private']
      if (mode === 'no-write') arrangement.permissions.allowedTools = ['read']
      const fixture = mode === 'workspace' ? process.env.CSEP_TEST_SCHEDULED_NATIVE_FIXTURE : undefined
      const longScripts = fixture ? process.env.CSEP_TEST_LONG_SCRIPTS : undefined
      const realBackends = fixture ? windowsScriptBackends({
        resourcesPath: join(fixture, 'resources'), systemRoot: process.env.SystemRoot, userDataDir: root,
        imagePins: JSON.parse(await readFile(process.env.CSEP_TEST_WINDOWS_SCRIPT_PINS ?? join(fixture, 'native-chat-sandbox.images.json'), 'utf8')) as unknown,
      }, manager, false).conversation : undefined
      const pythonOnly = longScripts === 'python'
      const expected = mode === 'workspace' || mode === 'reap-unknown' || mode === 'direct' ? pythonOnly ? ['python'] : ['python', 'powershell']
        : mode === 'python-only' ? ['python'] : mode === 'powershell-only' ? ['powershell'] : []
      if (realBackends) t.diagnostic(`Running ${pythonOnly ? 'Python' : 'both interpreters'} through the Windows broker${longScripts ? ' for 125 seconds each' : ''}.`)
      const downstream = mode === 'workspace'
      const outputName = (engine: string) => engine === 'python' && downstream ? 'report.xlsx' : 'result.bin'
      const outputPath = (engine: string) => engine === 'python' && downstream ? 'python.xlsx' : engine + '.bin'
      const binary = Buffer.from([0, 255, 1])
      let registeredWorkbook: Buffer | undefined
      if (downstream) arrangement.nodes.push({ ...arrangement.nodes[0], id: 'node-b', title: 'Check output', dependsOn: ['node-a'] })
      let downstreamCalls = 0
      const launches: string[] = []
      const collected: string[] = []
      const bind = (name: 'python' | 'powershell') => Object.assign(bindConversationScriptBackend(manager,
        async (engine, _code, layout, assertActive, _signal, access, timeoutMs) => {
          launches.push(engine)
          assertActive()
          assert.equal(engine, name)
          assert.equal(access, full ? 'full-local' : 'staged')
          assert.equal(timeoutMs, mode === 'reap-unknown' ? undefined : DEFAULT_SCRIPT_JOB_TIMEOUT_MS)
          if (mode === 'reap-unknown') return { state: 'reap-unknown', error: new Error('Synthetic process stop failure') }
          await writeFile(join(layout.outputs, outputName(engine)), downstream && engine === 'python' ? await mockPythonXlsx() : binary)
          return { state: 'reaped', execution: { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false } }
        }, name), { directArrangement: mode !== 'direct-disabled' })
      let context: PiTaskWorkerContext | undefined
      const runtime = new TaskRuntime({
        taskManager: manager,
        workPlanStore: new MemoryPlanStore(arrangement),
        getRefreshToken: () => 'test-only', onAuthenticationRequired() {}, onEvent() {},
        onApprovalRequest() { assert.fail('Unexpected script approval request') },
        resolveEmployee: () => employee,
        authorizeEmployee: async () => employee,
        conversationPythonBackend: mode === 'no-backend' || mode === 'powershell-only' ? undefined : realBackends?.python ?? bind('python'),
        conversationPowerShellBackend: mode === 'no-backend' || mode === 'python-only' || pythonOnly ? undefined : realBackends?.powershell ?? bind('powershell'),
        createWorker: options => ({ async run() {
          if (options.context.arrangementNodeId === 'node-b') {
            downstreamCalls++
            assert.deepEqual(collected, expected)
            const bytes = await readFile(join(options.context.workspaceDir, outputPath('python')))
            assert.deepEqual(bytes, registeredWorkbook)
            await assertPythonXlsx(bytes)
            return
          }
          context = options.context
          assert.equal(Boolean(context.scriptLifetime), expected.length > 0)
          for (const [engine, execute] of [['python', context.executePython], ['powershell', context.executePowerShell]] as const) {
            assert.equal(Boolean(execute), expected.includes(engine))
            if (!execute) continue
            const call = () => execute('', 'fixture', undefined, { async visitOutputs(directory) {
              assert.deepEqual(await readFile(join(directory, 'result.bin')), Buffer.from([0, 255, 1]))
              collected.push(engine)
            } })
            if (mode === 'reap-unknown') await assert.rejects(call, engine === 'python' ? /Synthetic process stop failure/ : /Could not confirm/)
            else {
              const config: PiAgentSessionConfig = { ...options.context, getAccessToken: async () => '', authorizeTool: async () => true }
              const tool = engine === 'python' ? pythonTool(config, '', execute) : powerShellTool(config, execute)
              const code = !realBackends ? 'fixture' : engine === 'python'
                ? (longScripts ? 'import time; time.sleep(125)\n' : '') + pythonXlsxScript
                : (longScripts ? 'Start-Sleep -Seconds 125; ' : '') + '[IO.File]::WriteAllBytes([IO.Path]::Combine($PWD.Path, "outputs", "result.bin"), [byte[]]@(0,255,1))'
              const start = Date.now()
              const result = await tool.execute(engine, { purpose: 'Produce a synthetic result', code,
                output: { name: outputName(engine), path: outputPath(engine) } }, undefined, undefined, {} as never)
              assert.equal(result.details.isError, false, JSON.stringify(result.content))
              const saved: Buffer = await readFile(join(context.workspaceDir, outputPath(engine)))
              if (downstream && engine === 'python') registeredWorkbook = saved
              else assert.deepEqual(saved, binary)
              if (realBackends) {
                launches.push(engine)
                if (longScripts) assert.ok(Date.now() - start >= 125_000)
                t.diagnostic(`${engine}: saved ${outputPath(engine)} after ${Date.now() - start} ms.`)
              }
              collected.push(engine)
            }
          }
        }, async abort() {}, async dispose() {} }),
      })
      try {
        await runtime.executeTask(task.id, { fullFileAccess: full })
        await waitFor(async () => !(await manager.getTask(task.id))?.activeRunId, realBackends ? 310_000 : downstream ? 60_000 : 10_000)
        const settled = await manager.getTask(task.id)
        assert.equal(settled?.status, mode === 'reap-unknown' ? TaskStatus.PAUSED : TaskStatus.COMPLETED, settled?.error ?? mode)
        assert.ok(context)
        assert.deepEqual(collected, mode === 'reap-unknown' ? [] : expected)
        assert.equal(downstreamCalls, downstream ? 1 : 0)
        if (expected.length) {
          assert.ok(context.scriptLifetime?.signal.aborted)
          for (const execute of [context.executePython, context.executePowerShell]) if (execute) await assert.rejects(execute('', 'fixture'))
        }
        assert.deepEqual(launches, mode === 'reap-unknown' ? ['python'] : expected)
      } finally { await runtime.stopAll() }
    })
  }

  for (const conversation of [true, false]) it(`persists and pushes file and skill labels during ${conversation ? 'conversation' : 'arrangement'} execution`, async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'sep-run-skill-display-'))
    directories.push(userDataDir)
    const manager = new TaskManager(userDataDir)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('skill labels', 'work', undefined, employee.subscriptionId)
    const installed = { capabilityId: 'cap-a', versionId: 'local', baseSkillVersionId: 'v1', version: '1',
      source: 'owner-local' as const, name: 'opaque', description: 'Local', content: '# Local', sha256: 'a'.repeat(64),
      path: join(userDataDir, 'runtime', 'skills-v2', 'a'.repeat(64), 'opaque') }
    const runtimeSnapshot: EmployeeRuntimeSnapshot = {
      manifestVersion: 1, ...scope, subscriptionId: employee.subscriptionId, employeeId: 'employee-a',
      templateVersion: '1', employeeVersion: '1', maxSteps: 10, systemPrompt: '', modelId: employee.modelId,
      allowedModels: [employee.modelId], skills: [installed], approvedSkills: [
        { capabilityId: 'cap-a', versionId: 'v1', version: '1', name: 'Promotion design', description: 'Archived description', content: '# Approved' },
      ],
    }
    const configured = { ...employee, runtimeSnapshot, additionalSkillPaths: [installed.path] }
    const pushed: TaskExecutionEvent[] = []
    const runStore = new TaskRunStore(userDataDir)
    const runtime = new TaskRuntime({
      taskManager: manager, taskRunStore: runStore,
      ...(!conversation ? { workPlanStore: new MemoryPlanStore(plan(task.id)), arrangementCheckpointStore: new MemoryCheckpointStore() } : {}),
      getRefreshToken: () => 'fixture', onAuthenticationRequired: () => {}, onApprovalRequest: () => {},
      onEvent: event => { pushed.push(event) },
      resolveEmployee: () => configured, authorizeEmployee: async () => configured,
      createWorker: options => ({
        async run() {
          const base = { taskId: task.id, runId: options.context.runId, subscriptionId: employee.subscriptionId, occurredAt: Date.now() }
          await options.onEvent({ ...base, sequence: 1, type: 'tool_execution_start',
            data: { toolId: 'read-a', toolName: 'read', input: { path: join(installed.path, 'SKILL.md') } } })
          await options.onEvent({ ...base, sequence: 2, type: 'tool_execution_end',
            data: { toolId: 'read-a', toolName: 'read', success: true } })
        }, async abort() {}, async dispose() {},
      }),
    })
    await runtime.executeTask(task.id, { conversation })
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)
    const started = pushed.find(event => event.type === 'tool_execution_start')!
    assert.deepEqual((started.data as Record<string, unknown>).skillDetails,
      { name: 'Promotion design', description: 'Archived description' })
    assert.deepEqual((started.data as Record<string, unknown>).toolDetail, { label: '读取 SKILL.md' })
    const persisted = await runStore.events.getTimeline(scope, task.id, started.runId)
    assert.deepEqual(persisted.find(event => event.type === 'tool_execution_start')?.data, started.data)
  })

  it('passes per-node prompts and media bindings and blocks downstream nodes until image delivery', async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'sep-arrangement-media-'))
    directories.push(userDataDir)
    const manager = new TaskManager(userDataDir)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('media arrangement', 'work', undefined, employee.subscriptionId)
    const arrangement = twoNodePlan(task.id)
    arrangement.nodes[1].subscriptionId = 'employee-b'
    const prepared: Array<Parameters<MediaRunPort['prepareRun']>[0]> = []
    const started: string[] = []
    let waiting = false
    let deliver!: () => void
    const delivery = new Promise<void>(resolve => { deliver = resolve })
    const host: MediaHostTools = { names: ['media_get_job'], execute: async () => null }
    const runtime = new TaskRuntime({
      taskManager: manager, workPlanStore: new MemoryPlanStore(arrangement), arrangementCheckpointStore: new MemoryCheckpointStore(),
      getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent: () => {}, onApprovalRequest: () => {},
      resolveEmployee: () => employee,
      authorizeEmployee: async (subscriptionId, modelId) => ({ ...employee, subscriptionId, modelId: modelId ?? employee.modelId, vision: false,
        employeeProfile: { name: subscriptionId === 'employee-b' ? '制图专家' : '调研专家' }, systemPrompt: `Instructions for ${modelId}` }),
      media: {
        async prepareRun(input) { prepared.push(input); return host },
        async waitForRun(taskId, runId) { assert.equal(taskId, task.id); if (runId === prepared[0]?.runId) { waiting = true; await delivery } },
        async stopTask() { deliver() },
      },
      createWorker: options => {
        assert.equal(options.context.systemPrompt, `Instructions for ${options.context.modelId}`)
        const name = options.context.modelId === 'node-model-b' ? '制图专家' : '调研专家'
        assert.ok(options.context.fixedSystemPrompt?.includes(`当前角色："元机AI的硅基员工「${name}」"`))
        assert.ok(options.context.fixedSystemPrompt?.includes(`当前模型名称："${options.context.modelId}"`))
        assert.equal(options.context.vision, false)
        assert.equal(options.context.mediaTools, host)
        return { async run() {
          started.push(options.context.modelId)
        }, async abort() {}, async dispose() {} }
      },
    })
    try {
      await runtime.executeTask(task.id)
      await waitFor(() => waiting)
      assert.deepEqual(started, ['node-model-a'])
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.RUNNING)
      assert.equal(prepared[0].toolPolicy?.preset, 'workspace-edit')
      deliver()
      await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
      assert.deepEqual(started, ['node-model-a', 'node-model-b'])
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.COMPLETED)
    } finally { deliver(); await runtime.stopAll() }
  })

  it('pauses an arrangement awaiting media and denies a pending node media approval', async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'sep-arrangement-media-pause-'))
    directories.push(userDataDir)
    const manager = new TaskManager(userDataDir)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('media pause', 'work', undefined, employee.subscriptionId)
    const arrangement = plan(task.id)
    let prepared: Parameters<MediaRunPort['prepareRun']>[0] | undefined
    let waiting = false
    let deliver!: () => void
    const delivery = new Promise<void>(resolve => { deliver = resolve })
    const stopped: string[] = []
    let approvalRequested = false
    const runtime = new TaskRuntime({
      taskManager: manager, workPlanStore: new MemoryPlanStore(arrangement), arrangementCheckpointStore: new MemoryCheckpointStore(),
      getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent: () => {}, onApprovalRequest: () => { approvalRequested = true },
      resolveEmployee: () => employee, authorizeEmployee: async () => employee,
      media: { async prepareRun(input) { prepared = input; return undefined }, async waitForRun() { waiting = true; await delivery }, async stopTask(id) { stopped.push(id); deliver() } },
      createWorker: () => ({ async run() {}, async abort() {}, async dispose() {} }),
    })
    try {
      await runtime.executeTask(task.id)
      await waitFor(() => waiting)
      const approval = prepared!.requestApproval({ taskId: task.id, runId: prepared!.runId, subscriptionId: employee.subscriptionId, toolName: 'media_generate_image', input: { quote: { amount: '1', currency: 'credits' } } })
      await waitFor(() => approvalRequested)
      await runtime.pauseTask(task.id)
      assert.equal(await approval, false)
      assert.deepEqual(stopped, [task.id])
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.PAUSED)
    } finally { deliver(); await runtime.stopAll() }
  })

  it('passes per-node prompts and video bindings and blocks downstream nodes until video delivery', async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'sep-arrangement-video-'))
    directories.push(userDataDir)
    const manager = new TaskManager(userDataDir)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('video arrangement', 'work', undefined, employee.subscriptionId)
    const arrangement = twoNodePlan(task.id)
    const prepared: Array<Parameters<VideoRunPort['prepareRun']>[0]> = []
    const started: string[] = []
    let waiting = false
    let deliver!: () => void
    const delivery = new Promise<void>(resolve => { deliver = resolve })
    const host: VideoHostTools = { names: ['video_get_job'], execute: async () => null }
    const runtime = new TaskRuntime({
      taskManager: manager, workPlanStore: new MemoryPlanStore(arrangement), arrangementCheckpointStore: new MemoryCheckpointStore(),
      getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent: () => {}, onApprovalRequest: () => {},
      resolveEmployee: () => employee,
      authorizeEmployee: async (subscriptionId, modelId) => ({ ...employee, subscriptionId, modelId: modelId ?? employee.modelId, systemPrompt: `Instructions for ${modelId}` }),
      video: {
        async prepareRun(input) { prepared.push(input); return host },
        async waitForRun(taskId, runId) { assert.equal(taskId, task.id); if (runId === prepared[0]?.runId) { waiting = true; await delivery } },
        async stopTask() { deliver() },
      },
      createWorker: options => {
        assert.equal(options.context.systemPrompt, `Instructions for ${options.context.modelId}`)
        assert.equal(options.context.videoTools, host)
        return { async run() { started.push(options.context.modelId) }, async abort() {}, async dispose() {} }
      },
    })
    try {
      await runtime.executeTask(task.id)
      await waitFor(() => waiting)
      assert.deepEqual(started, ['node-model-a'])
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.RUNNING)
      assert.equal(prepared[0].toolPolicy?.preset, 'workspace-edit')
      deliver()
      await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
      assert.deepEqual(started, ['node-model-a', 'node-model-b'])
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.COMPLETED)
    } finally { deliver(); await runtime.stopAll() }
  })

  it('pauses an arrangement awaiting video without a tool approval', async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'sep-arrangement-video-pause-'))
    directories.push(userDataDir)
    const manager = new TaskManager(userDataDir)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('video pause', 'work', undefined, employee.subscriptionId)
    const arrangement = plan(task.id)
    let prepared: Parameters<VideoRunPort['prepareRun']>[0] | undefined
    let waiting = false
    let deliver!: () => void
    const delivery = new Promise<void>(resolve => { deliver = resolve })
    const stopped: string[] = []
    let approvalRequested = false
    const runtime = new TaskRuntime({
      taskManager: manager, workPlanStore: new MemoryPlanStore(arrangement), arrangementCheckpointStore: new MemoryCheckpointStore(),
      getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent: () => {}, onApprovalRequest: () => { approvalRequested = true },
      resolveEmployee: () => employee, authorizeEmployee: async () => employee,
      video: { async prepareRun(input) { prepared = input; return undefined }, async waitForRun() { waiting = true; await delivery }, async stopTask(id) { stopped.push(id); deliver() } },
      createWorker: () => ({ async run() {}, async abort() {}, async dispose() {} }),
    })
    try {
      await runtime.executeTask(task.id)
      await waitFor(() => waiting)
      assert.equal(prepared?.taskId, task.id)
      await runtime.pauseTask(task.id)
      assert.equal(approvalRequested, false)
      assert.deepEqual(stopped, [task.id])
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.PAUSED)
    } finally { deliver(); await runtime.stopAll() }
  })

  it('executes a saved arrangement plan with node model and persists parent arrangement events', async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'sep-arrangement-integration-'))
    directories.push(userDataDir)
    const runStore = new TaskRunStore(userDataDir)
    const manager = new TaskManager(userDataDir, null, undefined, runStore)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('arrangement', 'ignored task prompt', undefined, employee.subscriptionId)
    const arrangement = {
      ...plan(task.id),
      permissions: {
        ...plan(task.id).permissions,
        preset: 'full-local' as const,
        allowedTools: ['read', 'grep', 'find', 'ls', 'write', 'edit', 'bash'],
        commandPolicy: 'confirm-each' as const,
      },
    }
    const checkpoints = new MemoryCheckpointStore()
    const events: TaskExecutionEvent[] = []
    const contexts: Array<Parameters<NonNullable<ConstructorParameters<typeof TaskRuntime>[0]['createWorker']>>[0]['context']> = []
    const approvalRequests: string[] = []

    const runtime = new TaskRuntime({
      taskManager: manager, taskRunStore: runStore, workPlanStore: new MemoryPlanStore(arrangement), arrangementCheckpointStore: checkpoints,
      getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent: event => events.push(event),
      onApprovalRequest: request => { approvalRequests.push(request.toolName); runtime.respondToApproval({ requestId: request.requestId, approved: false }) },
      resolveEmployee: id => id === employee.subscriptionId ? employee : null,
      authorizeEmployee: async (subscriptionId, modelId) => {
        if (subscriptionId !== employee.subscriptionId) return null
        assert.ok(!modelId || arrangement.nodes.some(node => node.modelId === modelId))
        return { ...employee, modelId: modelId ?? employee.modelId }
      },
      createWorker: options => {
        contexts.push(options.context)
        const worker: TaskWorkerPort = {
          async run(prompt) {
            assert.match(prompt, /^你正在执行编排工作计划中的一个节点。/)
            assert.match(prompt, /没有可用的前置节点输出。/)
            assert.match(prompt, /节点执行指令：\ndo node A/)
            const { taskId, runId, subscriptionId } = options.context
            assert.equal(await options.onApprovalRequest({ taskId, runId, subscriptionId,
              toolName: 'feishu_execute', input: {}, registeredTool: true }), true)
            await options.onEvent({ taskId: options.context.taskId, runId: options.context.runId, subscriptionId: options.context.subscriptionId, sequence: 1, type: 'text_delta', occurredAt: Date.now(), data: { text: 'node result' } })
          },
          async abort() {},
          async dispose() {},
        }
        return worker
      },
    })

    await runtime.executeTask(task.id)
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)

    assert.deepEqual(contexts.map(context => context.modelId), ['node-model'])
    // A saved preset is not an explicit full-file grant for this execution.
    assert.equal(contexts[0]?.toolPolicy?.fileAccess, 'workspace')
    assert.equal(contexts[0]?.toolPolicy?.allowedTools.includes('bash'), false)
    assert.deepEqual(approvalRequests, [])
    assert.ok(events.some(event => event.type === 'arrangement_node_started'))
    assert.ok(events.some(event => event.type === 'arrangement_node_completed'))
    const runs = await runStore.list(scope, task.id)
    assert.equal(runs.length, 2)
    const parent = runs.find(run => run.id === task.activeRunId) ?? runs.find(run => run.subscriptionId === employee.subscriptionId && run.modelId === employee.modelId)
    assert.ok(parent)
    const timeline = await runStore.events.getTimeline(scope, task.id, parent!.id)
    assert.ok(timeline.some(event => event.type === 'arrangement_node_completed'))
    assert.equal(checkpoints.value?.state.status, 'completed')
  })
  it('loads each selected employee skills', async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'sep-arrangement-employee-skills-'))
    directories.push(userDataDir)
    const runStore = new TaskRunStore(userDataDir)
    const manager = new TaskManager(userDataDir, null, undefined, runStore)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('employee skills', 'complete the work', undefined, employee.subscriptionId)
    const employeeSkills = new Map([
      [employee.subscriptionId, [join(userDataDir, 'skills', 'employee-a')]],
      ['employee-b', [join(userDataDir, 'skills', 'employee-b')]],
    ])
    const arrangement = twoNodePlan(task.id)
    arrangement.nodes = arrangement.nodes.map((node, index) => ({
      ...node,
      subscriptionId: index === 0 ? employee.subscriptionId : 'employee-b',
    }))
    const contexts: Array<Parameters<NonNullable<ConstructorParameters<typeof TaskRuntime>[0]['createWorker']>>[0]['context']> = []
    const authorizedSubscriptions: string[] = []
    const runtime = new TaskRuntime({
      taskManager: manager, taskRunStore: runStore, workPlanStore: new MemoryPlanStore(arrangement),
      arrangementCheckpointStore: new MemoryCheckpointStore(),
      getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent: () => {}, onApprovalRequest: () => {},
      resolveEmployee: id => id === employee.subscriptionId ? employee : null,
      authorizeEmployee: async subscriptionId => {
        authorizedSubscriptions.push(subscriptionId)
        const skillPaths = employeeSkills.get(subscriptionId)
        return skillPaths ? { ...employee, subscriptionId, additionalSkillPaths: [...skillPaths] } : null
      },
      createWorker: options => {
        contexts.push(options.context)
        return { async run() {}, async abort() {}, async dispose() {} }
      },
    })

    await runtime.executeTask(task.id)
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)

    assert.deepEqual(contexts.map(context => context.subscriptionId), ['employee-a', 'employee-b'])
    for (const context of contexts) {
      assert.deepEqual(context.additionalSkillPaths, employeeSkills.get(context.subscriptionId))
    }
    assert.ok(authorizedSubscriptions.includes('employee-a'))
    assert.ok(authorizedSubscriptions.includes('employee-b'))
  })
})

describe('arrangement node prompt media contract', () => {
  it('uses the workspace goal for scheduled business rules without exposing the final publication path', () => {
    const workPlan = plan('task-scheduled-history')
    const node = { ...workPlan.nodes[0]!, instruction: '先核实上轮记录，再发送邮件' }
    const ordinary = buildArrangementNodeSystemPrompt(workPlan, node, [], employee)
    assert.doesNotMatch(ordinary, /本次定时执行规则/)
    const scheduled = buildArrangementNodeSystemPrompt({ ...workPlan, goal: '每天发送邮件，报告保存到工作目录', scheduledOrigin: {
      definitionId: 'def', occurrenceId: 'run', requestedGoal: '每天发送邮件，报告保存到 D:/PrivateReports',
    } }, node, [], employee)
    assert.match(scheduled, /每次定时触发是一次独立业务执行/)
    assert.match(scheduled, /每天发送邮件，报告保存到工作目录/)
    assert.doesNotMatch(scheduled, /PrivateReports/)
    assert.match(scheduled, /保留用户明确指定的业务条件/)
  })

  it('does not state a validation attempt limit in current or legacy structured prompts', () => {
    const base = plan('task-prompt-validation')
    const node = { ...base.nodes[0]!,
      deliverables: [{ id: 'report', name: 'Report', format: 'txt', path: 'deliverables/report.txt', contentOutline: ['Report'], acceptanceCriteria: ['Saved'] }] }
    for (const mode of ['auto', 'manual'] as const) {
      const workPlan = { ...base, mode }
      for (const prompt of [buildArrangementNodeSystemPrompt(workPlan, node, [], employee), buildArrangementNodePrompt(workPlan, node, [])]) {
        assert.doesNotMatch(prompt, /最多校验|首次提交加/)
      }
    }
  })

  it('passes structured preferences and declared references to the employee in manual and auto plans', () => {
    const base = plan('task-media-preferences')
    const mediaRequirements = [{ id: 'motion', kind: 'video' as const, operation: 'image-to-video' as const,
      inputFrom: { nodeId: 'image', deliverableId: 'poster' }, inputSelection: 'single' as const,
      preferred: { durationSeconds: 5, cameraMotion: 'Slow push', scene: { lighting: 'Warm light' } } }]
    for (const mode of ['auto', 'manual'] as const) {
      const workPlan = { ...base, mode }
      const prompt = buildArrangementNodeSystemPrompt(workPlan, { ...base.nodes[0]!, mediaRequirements }, [], employee)
      assert.ok(prompt.includes(JSON.stringify(mediaRequirements, null, 2)))
      assert.match(prompt, /不得把任意偏好字段直接作为工具参数/)
      assert.match(prompt, /不得擅自选图/)
    }
  })

  it('requests an explicit asset mapping only for media-backed final deliverables', () => {
    const base = plan('task-prompt')
    const node = {
      ...base.nodes[0]!,
      deliverables: [{ id: 'video', name: 'Video', format: 'mp4', path: 'deliverables/video.mp4', contentOutline: ['Video'], acceptanceCriteria: ['Playable video'], artifact: { kind: 'video' as const, source: 'media-output' as const, operation: 'text-to-video' as const } }],
    }
    const prompt = buildArrangementNodeSystemPrompt(base, node, [], employee)
    assert.match(prompt, /mediaDeliverables/)
    assert.match(prompt, /MEDIA_ARTIFACT_ID/)
    assert.match(prompt, /明确的 deliverableId 和媒体工具返回的 artifactId/)

    const documentNode = { ...node, deliverables: [{ ...node.deliverables[0]!, artifact: undefined }] }
    assert.doesNotMatch(buildArrangementNodeSystemPrompt(base, documentNode, [], employee), /MEDIA_ARTIFACT_ID/)
  })
})



function twoNodePlan(taskId: string): WorkPlan {
  return {
    ...plan(taskId),
    nodes: [
      {
        id: 'node-a', subscriptionId: employee.subscriptionId, modelId: 'node-model-a', title: 'Node A',
        instruction: 'do node A', expectedOutput: 'a result', dependsOn: [], skillIds: [], requiresUserConfirmation: false,
      },
      {
        id: 'node-b', subscriptionId: employee.subscriptionId, modelId: 'node-model-b', title: 'Node B',
        instruction: 'do node B', expectedOutput: 'b result', dependsOn: ['node-a'], skillIds: [], requiresUserConfirmation: false,
      },
    ],
  }
}

function runtimeForArrangement(
  manager: TaskManager,
  runStore: TaskRunStore,
  checkpoints: MemoryCheckpointStore,
  arrangement: WorkPlan,
  createWorker: (options: Parameters<NonNullable<ConstructorParameters<typeof TaskRuntime>[0]['createWorker']>>[0]) => TaskWorkerPort,
  monitor: TaskMonitorPort = silentTaskMonitor,
  onEvent: (event: TaskExecutionEvent) => void = () => {},
  authorizeEmployee?: (subscriptionId: string, modelId?: string) => Promise<EmployeeRuntimeConfig | null>,
  arrangementDiagnostics?: ConstructorParameters<typeof TaskRuntime>[0]['arrangementDiagnostics'],
): TaskRuntime {
  return new TaskRuntime({
    taskManager: manager, taskRunStore: runStore, workPlanStore: new MemoryPlanStore(arrangement), arrangementCheckpointStore: checkpoints,
    getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {}, onEvent, onApprovalRequest: () => {},
    resolveEmployee: id => arrangement.nodes.some(node => node.subscriptionId === id) ? { ...employee, subscriptionId: id } : null,
    authorizeEmployee: authorizeEmployee ?? (async (subscriptionId, modelId) => {
      if (!arrangement.nodes.some(node => node.subscriptionId === subscriptionId)) return null
      assert.ok(!modelId || arrangement.nodes.some(node => node.subscriptionId === subscriptionId && node.modelId === modelId))
      return { ...employee, subscriptionId, modelId: modelId ?? employee.modelId }
    }),
    createWorker, monitor, arrangementDiagnostics,
  })
}

function arrangementRetryApi(runtime: TaskRuntime): { retryTask(taskId: string, options: { conversation?: boolean; nodeId?: string }): Promise<void> } {
  return runtime as unknown as { retryTask(taskId: string, options: { conversation?: boolean; nodeId?: string }): Promise<void> }
}

describe('TaskRuntime arrangement controls', () => {
  const directories: string[] = []
  after(async () => { await Promise.all(directories.map(directory => rm(directory, { recursive: true, force: true }))) })

  it('keeps a missing requirement waiting when another requirement using the same tool succeeds', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-multi-media-input-'))
    directories.push(root)
    const runs = new TaskRunStore(root)
    const manager = new TaskManager(root, null, undefined, runs)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('Media requirements', 'Generate media', root, employee.subscriptionId)
    const arrangement = plan(task.id)
    arrangement.workspace.path = root
    arrangement.nodes[0]!.mediaRequirements = ['missing', 'complete'].map(id => ({ id, kind: 'video', operation: 'text-to-video', specRevision: 1 }))
    const checkpoints = new MemoryCheckpointStore()
    const runtime = new TaskRuntime({
      taskManager: manager, taskRunStore: runs, workPlanStore: new MemoryPlanStore(arrangement), arrangementCheckpointStore: checkpoints,
      getRefreshToken: () => 'token', onAuthenticationRequired: () => {}, onEvent: () => {}, onApprovalRequest: () => {},
      resolveEmployee: () => employee, authorizeEmployee: async () => employee,
      arrangementMedia: { async prepareNode() { return {
        inputPrompt: '', recoverJobIds: [], readyForTracking: () => false, automaticSubmission: async () => undefined,
        artifactSummary: async () => [], onJobCreated: async () => {}, materialize: async () => [],
        bind: (media, video) => ({ media, video }),
      } } },
      video: { async prepareRun() { return { names: ['video_generate'], execute: async (_name, raw) => {
        if ((raw as { requirementId: string }).requirementId === 'missing') throw new AppError('MISSING_SPEC')
        return { jobId: 'existing-job' }
      } } }, waitForRun: async () => {}, stopTask: async () => {} },
      createWorker: options => ({ async run() {
        await assert.rejects(options.context.videoTools!.execute('video_generate', { creativeBrief: 'Unknown duration', requirementId: 'missing' }), /规格/)
        await options.context.videoTools!.execute('video_generate', { creativeBrief: 'Known duration', requirementId: 'complete' })
        await options.onResponseSettled?.({ text: 'One video still needs a specification.', stopReason: 'stop' })
      }, abort: async () => {}, dispose: async () => {} }),
    })
    try {
      await runtime.executeTask(task.id)
      await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.PAUSED)
      assert.equal(checkpoints.value!.state.status, 'waiting-user')
      assert.ok(checkpoints.value!.state.nodes[0]!.inputRequest)
      assert.deepEqual(checkpoints.value!.state.failureNodeIds, [])
    } finally { await runtime.stopAll() }
  })

  it('waits for missing media specs, survives restart and resumes with a new revision without resubmitting existing jobs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-media-input-resume-'))
    directories.push(root)
    const runs = new TaskRunStore(root)
    const manager = new TaskManager(root, null, undefined, runs)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('media input', 'goal', root, employee.subscriptionId)
    const arrangement = twoNodePlan(task.id)
    arrangement.workspace.path = root
    arrangement.nodes[0]!.deliverables = [{ id: 'report-a', path: 'node-a.txt', format: 'txt', name: 'Preparation', contentOutline: [], acceptanceCriteria: [] }]
    arrangement.nodes[1]!.deliverables = [{ id: 'report', path: 'node-b.txt', format: 'txt', name: 'Media summary', contentOutline: [], acceptanceCriteria: [] }]
    arrangement.nodes[1]!.mediaRequirements = [
      { id: 'image', kind: 'image', operation: 'generate', specRevision: 1, proposedSpec: { aspectRatio: '1:1' } },
      { id: 'video', kind: 'video', operation: 'text-to-video', specRevision: 1 },
    ]
    const checkpoints = new MemoryCheckpointStore()
    const links: ArrangementMediaLink[] = []
    const images: Array<{ jobId: string; runId: string; subscriptionId: string }> = []
    const videos: Array<{ jobId: string; runId: string; taskId: string }> = []
    const bridgeOptions = {
      scope: { currentScope: () => scope }, getTask: (id: string) => manager.getTask(id),
      plans: new MemoryPlanStore(arrangement), checkpoints, runs,
      links: { list: async () => structuredClone(links), upsert: async (_scope: unknown, link: ArrangementMediaLink) => {
        const index = links.findIndex(item => item.jobId === link.jobId)
        if (index < 0) links.push(structuredClone(link)); else links[index] = structuredClone(link)
        return link
      } },
      images: { listJobs: async () => images, getJob: async (_scope: unknown, _task: string, jobId: string) => images.find(job => job.jobId === jobId) },
      videos: { listJobs: async () => videos, getJob: async (_scope: unknown, _task: string, jobId: string) => videos.find(job => job.jobId === jobId) },
      assets: { outputs: async () => [] }, media: {},
    } as unknown as ArrangementMediaServiceOptions
    let aRuns = 0
    let bRuns = 0
    let sessionFile = ''
    const saveIntent = { startedAt: 1, when: 2, title: 'Delivery', name: 'node-a.txt', version: 'report-v1' }
    const makeRuntime = () => new TaskRuntime({
      taskManager: manager, taskRunStore: runs, workPlanStore: new MemoryPlanStore(arrangement), arrangementCheckpointStore: checkpoints,
      arrangementMedia: new ArrangementMediaService(bridgeOptions),
      beforeNodeCompletion: async (_owner, _taskId, _runId, completion) => completion.nodeId === 'node-a' ? new Map([['report-a', saveIntent]]) : undefined,
      getRefreshToken: () => 'token', onAuthenticationRequired: () => {}, onEvent: () => {}, onApprovalRequest: () => {},
      resolveEmployee: () => employee, authorizeEmployee: async (subscriptionId, modelId) => ({ ...employee, subscriptionId, modelId: modelId ?? employee.modelId }),
      media: { async prepareRun(input) { return { names: ['media_generate_image', 'media_get_job'], async execute(name) {
        if (name === 'media_get_job') return { jobId: images[0]!.jobId }
        images.push({ jobId: 'image-job', runId: input.runId, subscriptionId: input.subscriptionId })
        await input.onJobCreated?.({ kind: 'image', operation: 'generate', jobId: 'image-job', localAssetIds: [] })
        return { jobId: 'image-job' }
      } } }, async waitForRun() {}, async stopTask() {} },
      video: { async prepareRun(input) { return { names: ['video_generate'], async execute(_name, raw) {
        const value = raw as { requestedSpec?: { durationSeconds?: number }; specRevision?: number; parameterSources?: { durationSeconds?: string } }
        if (!value.requestedSpec?.durationSeconds) throw new AppError('MISSING_SPEC')
        assert.equal(value.requestedSpec.durationSeconds, 8)
        assert.equal(value.specRevision, 2)
        assert.equal(value.parameterSources?.durationSeconds, 'user')
        videos.push({ jobId: 'video-job', runId: input.runId, taskId: input.taskId })
        await input.onJobCreated?.({ kind: 'video', operation: 'text-to-video', jobId: 'video-job', localAssetIds: [] })
        return { jobId: 'video-job' }
      } } }, async waitForRun() {}, async stopTask() {} },
      createWorker: options => ({ async run(prompt) {
        if (options.context.arrangementNodeId === 'node-a') {
          aRuns++
          await writeFile(join(root, 'node-a.txt'), 'Original preparation')
          await options.onResponseSettled?.({ text: JSON.stringify({ nodeId: 'node-a', summary: 'Prepared', finalDeliverables: [{ id: 'report-a', path: 'node-a.txt' }] }), stopReason: 'stop' })
          return
        }
        bRuns++
        if (bRuns === 1) {
          sessionFile = join(options.context.sessionDir, 'session.jsonl')
          await mkdir(options.context.sessionDir, { recursive: true })
          await writeFile(sessionFile, JSON.stringify({ type: 'session', id: 'media-logical' })+'\n')
          await options.onSessionCreated?.({ sessionId: 'media-logical', sessionFile })
        } else {
          assert.equal(options.context.resumeSessionFile, sessionFile)
          assert.match(prompt, /8 秒竖屏/)
          assert.match(options.context.fixedSystemPrompt!, /"specRevision": 2/)
        }
        await options.context.mediaTools!.execute('media_generate_image', { creativeBrief: 'Product' }, new AbortController().signal)
        if (bRuns === 1) {
          await assert.rejects(options.context.videoTools!.execute('video_generate', { creativeBrief: 'Product' }, new AbortController().signal), /规格|MISSING_SPEC/)
          await options.onResponseSettled?.({ text: JSON.stringify({ needsUserInput: { question: '视频用途和时长？' } }), stopReason: 'stop' })
        } else {
          await options.context.videoTools!.execute('video_generate', { creativeBrief: 'Product', requestedSpec: { durationSeconds: 8, aspectRatio: '9:16' },
            parameterSources: { durationSeconds: 'user', aspectRatio: 'user' } }, new AbortController().signal)
          await writeFile(join(root, 'node-b.txt'), 'Original image and new video completed')
          await options.onResponseSettled?.({ text: JSON.stringify({ nodeId: 'node-b', summary: 'Done', finalDeliverables: [{ id: 'report', path: 'node-b.txt' }] }), stopReason: 'stop' })
        }
      }, async abort() {}, async dispose() {} }),
    })
    let runtime = makeRuntime()
    try {
      await runtime.executeTask(task.id)
      await waitFor(async () => {
        const status = (await manager.getTask(task.id))?.status
        return status === TaskStatus.PAUSED || status === TaskStatus.FAILED || status === TaskStatus.COMPLETED
      })
      assert.equal((await manager.getTask(task.id))!.status, TaskStatus.PAUSED, JSON.stringify(checkpoints.value))
      assert.deepEqual(checkpoints.value!.state.nodes[0]!.delivery?.finalFiles[0]?.saveIntent, saveIntent)
      const waiting = checkpoints.value!.state.nodes[1]!
      assert.equal(waiting.status, 'interrupted')
      assert.equal(waiting.error, null)
      assert.equal(checkpoints.value!.state.status, 'waiting-user')
      assert.deepEqual(checkpoints.value!.state.failureNodeIds, [])
      assert.equal(waiting.delivery?.validationAttempts ?? 0, 0)
      assert.equal((await runs.list(scope, task.id)).find(run => run.arrangementNodeId === 'node-b')?.outcome, 'interrupted')
      await runtime.stopAll()
      runtime = makeRuntime()
      await assert.rejects(runtime.retryTask(task.id, { nodeId: 'node-b', inputReply: { requestId: 'stale', text: '8 秒竖屏' } }), /问题已变化/)
      assert.equal(checkpoints.value!.state.nodes[1]!.inputRequest!.requestId, waiting.inputRequest!.requestId)
      await runtime.retryTask(task.id, { nodeId: 'node-b', inputReply: { requestId: waiting.inputRequest!.requestId, text: '8 秒竖屏' } })
      await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)
      assert.equal(aRuns, 1)
      assert.equal(bRuns, 2)
      assert.equal(images.length, 1)
      assert.equal(videos.length, 1)
      assert.deepEqual(links.map(link => [link.kind, link.specRevision]), [['image', 1], ['video', 2]])
      assert.equal(arrangement.nodes[1]!.mediaRequirements![1]!.specRevision, 1)
    } finally { await runtime.stopAll() }
  })

  it('notifies a timed out run only after parallel work settles and retries only the failed node', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-runtime-timeout-'))
    directories.push(root)
    const runs = new TaskRunStore(root)
    const manager = new TaskManager(root, null, undefined, runs)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('timeout', 'goal', root, employee.subscriptionId)
    const arrangement = twoNodePlan(task.id)
    arrangement.nodes[1]!.dependsOn = []
    const checkpoints = new MemoryCheckpointStore()
    const events: TaskExecutionEvent[] = []
    const diagnostics: Parameters<NonNullable<ConstructorParameters<typeof TaskRuntime>[0]['arrangementDiagnostics']>['record']>[1][] = []
    const attempts: string[] = []
    let release!: () => void
    const peer = new Promise<void>(resolve => { release = resolve })
    let failed = false
    const runtime = runtimeForArrangement(manager, runs, checkpoints, arrangement, options => ({
      async run() {
        const id = options.context.arrangementNodeId!
        attempts.push(id)
        if (id === 'node-a' && !failed) {
          failed = true
          await options.context.modelTrace?.({ phase: '', kind: 'status', requestNumber: 1, text: 'PRIVATE_TRACE',
            metrics: { 诊断: '{"httpStatus":504,"code":"gateway_timeout","sepRequestId":"request-123","body":"PRIVATE_BODY"}' } })
          throw new Error('Request timed out.')
        }
        if (id === 'node-b') await peer
      }, async abort() { release() }, async dispose() {},
    }), silentTaskMonitor, event => { events.push(event) }, undefined, { async record(owner, diagnostic) {
      assert.deepEqual(owner, scope)
      diagnostics.push(diagnostic)
    } })
    try {
      await runtime.executeTask(task.id)
      await waitFor(() => checkpoints.value?.state.nodes[0]?.status === 'failed' && attempts.includes('node-b'))
      assert.equal(events.filter(event => event.type === 'run_failure_notice').length, 0)
      release()
      await waitFor(() => events.some(event => event.type === 'run_failure_notice'))
      assert.equal((await manager.getTask(task.id))?.activeRunId, null)
      assert.equal(events.filter(event => event.type === 'run_failure_notice').length, 1)
      assert.deepEqual(events.find(event => event.type === 'run_failure_notice')?.data, { owner: scope, code: 'MODEL_TIMEOUT' })
      assert.equal(checkpoints.value?.state.nodes[0]?.error, '模型请求超时，请稍后重试')
      assert.equal(diagnostics.length, 1)
      assert.equal(diagnostics[0].phase, 'model-execution')
      assert.equal(diagnostics[0].modelRequest?.requestId, 'request-123')
      assert.equal(diagnostics[0].modelHistory?.entries[0]?.diagnostic?.body, 'PRIVATE_BODY')
      assert.equal(diagnostics[0].exception?.entries[0]?.message, 'Request timed out.')
      assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_TRACE/)
      const failure = events.find(event => event.type === 'arrangement_node_failed')?.data as Record<string, unknown>
      assert.equal(failure.diagnosticAvailable, true)
      assert.ok('nodeRunId' in diagnostics[0])
      assert.equal(failure.nodeRunId, diagnostics[0].nodeRunId)
      assert.equal(failure.modelRequest, undefined)
      await runtime.retryTask(task.id, { nodeId: 'node-a' })
      await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)
      assert.deepEqual(attempts, ['node-a', 'node-b', 'node-a'])
      assert.equal(events.filter(event => event.type === 'run_failure_notice').length, 1)
    } finally { release(); await runtime.stopAll() }
  })

  it('settles as paused for confirmation without rerunning the independent completed node', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-parallel-confirmation-'))
    directories.push(root)
    const runStore = new TaskRunStore(root)
    const manager = new TaskManager(root, null, undefined, runStore)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('parallel confirmation', 'goal', undefined, employee.subscriptionId)
    const arrangement = twoNodePlan(task.id)
    arrangement.workspace.path = root
    arrangement.nodes[0]!.requiresUserConfirmation = true
    arrangement.nodes[1]!.dependsOn = []
    arrangement.nodes.push({ ...arrangement.nodes[1]!, id: 'child', dependsOn: ['node-a'] })
    const checkpoints = new MemoryCheckpointStore()
    const started: string[] = []
    const runtime = runtimeForArrangement(manager, runStore, checkpoints, arrangement, options => ({
      async run() { started.push(options.context.arrangementNodeId!) }, async abort() {}, async dispose() {},
    }))
    try {
      await runtime.executeTask(task.id)
      await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.PAUSED)
      assert.equal(checkpoints.value?.state.status, 'waiting-user')
      assert.equal(checkpoints.value?.state.nodes.find(node => node.nodeId === 'node-a')?.pendingConfirmation, true)
      assert.equal(checkpoints.value?.state.nodes.find(node => node.nodeId === 'child')?.status, 'pending')
      assert.deepEqual([...started].sort(), ['node-a', 'node-b'])
      await runtime.confirmArrangementNodes(task.id, ['node-a'])
      await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)
      assert.deepEqual(started, ['node-a', 'node-b', 'child'])
    } finally { await runtime.stopAll() }
  })

  it('does not report all-completed nodes as final before user confirmation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-final-confirmation-'))
    directories.push(root)
    const arrangement = plan('task')
    arrangement.nodes[0]!.requiresUserConfirmation = true
    const executor = new ArrangementExecutor({
      scope: null, taskManager: new TaskManager(root), taskRunStore: null, checkpointStore: null,
      workspaceRoot: root, arrangementSubscriptionId: employee.subscriptionId,
      getRefreshToken: () => 'fixture', onAuthenticationRequired() {}, async onApprovalRequest() { return true },
      async onEvent() {}, async authorizeEmployee() { return employee },
      createWorker: () => ({ async run() {}, async abort() {}, async dispose() {} }),
    })
    const result = await executor.execute(arrangement, 'task', 'run')
    assert.equal(result.status, 'waiting-user')
    assert.equal(result.state.nodes[0]!.status, 'completed')
    assert.equal(result.state.nodes[0]!.pendingConfirmation, true)
  })

  for (const failure of ['request', 'delivery'] as const) {
    it(`retries a ${failure} failure while a parallel node keeps its original run`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'sep-live-node-retry-'))
      directories.push(root)
      const runStore = new TaskRunStore(root)
      const manager = new TaskManager(root, null, undefined, runStore)
      await manager.initialize()
      await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
      const task = await manager.createTask('parallel retry', 'goal', undefined, employee.subscriptionId)
      const arrangement = twoNodePlan(task.id)
      arrangement.workspace.path = root
      arrangement.nodes[1]!.dependsOn = []
      arrangement.nodes.push({ ...arrangement.nodes[0]!, id: 'child', dependsOn: ['node-a'] },
        { ...arrangement.nodes[1]!, id: 'peer-child', dependsOn: ['node-b'] })
      if (failure === 'delivery') arrangement.nodes[0]!.deliverables = [{
        id: 'report', name: 'Report', format: 'txt', path: 'report.txt', contentOutline: ['result'], acceptanceCriteria: ['complete'],
      }]
      const checkpoints = new MemoryCheckpointStore()
      const attempts = new Map<string, number>()
      const aborted: string[] = []
      let releasePeer!: () => void
      let releaseRetry!: () => void
      const peer = new Promise<void>(resolve => { releasePeer = resolve })
      const retry = new Promise<void>(resolve => { releaseRetry = resolve })
      const runtime = runtimeForArrangement(manager, runStore, checkpoints, arrangement, options => ({
        async run() {
          const id = options.context.arrangementNodeId!
          const attempt = (attempts.get(id) ?? 0) + 1
          attempts.set(id, attempt)
          if (id === 'node-b') await peer
          if (id === 'node-a') {
            if (attempt === 1) {
              if (failure === 'request') throw new Error('request failed')
              for (let i = 0; i < 5; i++) await options.onResponseSettled?.({ text: '', stopReason: 'stop' })
              assert.fail('Invalid delivery must fail this node')
            }
            await retry
            if (failure === 'delivery') {
              await writeFile(join(root, 'report.txt'), 'accepted result')
              await options.onResponseSettled?.({ text: JSON.stringify({ nodeId: id, summary: 'recovered',
                finalDeliverables: [{ id: 'report', path: 'report.txt' }] }), stopReason: 'stop' })
            }
          }
        },
        async abort() { aborted.push(options.context.arrangementNodeId!); releasePeer(); releaseRetry() },
        async dispose() {},
      }))
      try {
        await runtime.executeTask(task.id)
        await waitFor(() => checkpoints.value?.state.nodes[0]?.status === 'failed' && attempts.get('node-b') === 1)
        const parentRun = (await manager.getTask(task.id))!.activeRunId
        const originalPeer = structuredClone(checkpoints.value!.state.nodes[1])
        assert.equal((await manager.getTask(task.id))!.status, TaskStatus.RUNNING)
        assert.equal(checkpoints.value?.state.nodes[2]?.status, 'blocked')
        assert.deepEqual(aborted, [])
        for (const nodeId of ['node-b', 'child', 'missing']) {
          await assert.rejects(runtime.retryTask(task.id, { nodeId }), { code: 'INVALID_STATE' })
        }
        await assert.rejects(runtime.retryTask(task.id), { code: 'INVALID_STATE' })
        const retried = await Promise.allSettled([
          runtime.retryTask(task.id, { nodeId: 'node-a' }), runtime.retryTask(task.id, { nodeId: 'node-a' }),
        ])
        assert.equal(retried.filter(result => result.status === 'fulfilled').length, 1)
        await waitFor(() => attempts.get('node-a') === 2)
        await assert.rejects(runtime.retryTask(task.id, { nodeId: 'node-a' }), { code: 'INVALID_STATE' })
        assert.deepEqual(checkpoints.value?.state.nodes[1], originalPeer)
        assert.equal(attempts.get('child'), undefined)
        releaseRetry()
        await waitFor(() => checkpoints.value?.state.nodes[2]?.status === 'completed')
        assert.equal(attempts.get('node-b'), 1)
        assert.equal((await manager.getTask(task.id))!.activeRunId, parentRun)
        const recovered = structuredClone(checkpoints.value!.state.nodes[0])
        releasePeer()
        await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)
        assert.deepEqual(checkpoints.value?.state.nodes[0], recovered)
        assert.deepEqual([...attempts].sort(), [['child', 1], ['node-a', 2], ['node-b', 1], ['peer-child', 1]])
        assert.deepEqual(aborted, [])
      } finally {
        releasePeer(); releaseRetry()
        await runtime.stopAll()
      }
    })
  }

  it('runs an independent branch to completion without retrying another failed branch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-independent-branch-'))
    directories.push(root)
    const runStore = new TaskRunStore(root)
    const manager = new TaskManager(root, null, undefined, runStore)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('branches', 'goal', undefined, employee.subscriptionId)
    const arrangement = twoNodePlan(task.id)
    arrangement.nodes[1]!.dependsOn = []
    arrangement.nodes.push({ ...arrangement.nodes[1]!, id: 'peer-child', dependsOn: ['node-b'] })
    const checkpoints = new MemoryCheckpointStore()
    const started: string[] = []
    const runtime = runtimeForArrangement(manager, runStore, checkpoints, arrangement, options => ({
      async run() { const id = options.context.arrangementNodeId!; started.push(id); if (id === 'node-a') throw new Error('failed') },
      async abort() {}, async dispose() {},
    }))
    await runtime.executeTask(task.id)
    await waitFor(async () => !(await manager.getTask(task.id))?.activeRunId)
    assert.equal(checkpoints.value?.state.nodes[2]?.status, 'completed')
    assert.deepEqual(started, ['node-a', 'node-b', 'peer-child'])
    assert.deepEqual(checkpoints.value?.state.failureNodeIds, ['node-a'])
  })

  it('keeps repeated failures retryable and releases only satisfied dependencies', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-repeat-node-retry-'))
    directories.push(root)
    const runStore = new TaskRunStore(root)
    const manager = new TaskManager(root, null, undefined, runStore)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('repeat retry', 'goal', undefined, employee.subscriptionId)
    const arrangement = twoNodePlan(task.id)
    arrangement.nodes[1]!.dependsOn = []
    arrangement.nodes.push({ ...arrangement.nodes[0]!, id: 'child', dependsOn: ['node-a'] },
      { ...arrangement.nodes[0]!, id: 'join', dependsOn: ['node-a', 'node-b'] },
      { ...arrangement.nodes[0]!, id: 'peer', dependsOn: [] })
    const checkpoints = new MemoryCheckpointStore()
    const attempts = new Map<string, number>()
    let releasePeer!: () => void
    const peer = new Promise<void>(resolve => { releasePeer = resolve })
    const runtime = runtimeForArrangement(manager, runStore, checkpoints, arrangement, options => ({
      async run() {
        const id = options.context.arrangementNodeId!
        const attempt = (attempts.get(id) ?? 0) + 1
        attempts.set(id, attempt)
        if (id === 'peer') await peer
        if ((id === 'node-a' && attempt < 3) || (id === 'node-b' && attempt === 1)) throw new Error('failed again')
      }, async abort() { releasePeer() }, async dispose() {},
    }))
    try {
      await runtime.executeTask(task.id)
      await waitFor(() => checkpoints.value?.state.nodes.filter(node => node.status === 'failed').length === 2)
      await runtime.retryTask(task.id, { nodeId: 'node-a' })
      await waitFor(() => checkpoints.value?.state.nodes[0]?.status === 'failed' && attempts.get('node-a') === 2)
      await runtime.retryTask(task.id, { nodeId: 'node-a' })
      await waitFor(() => checkpoints.value?.state.nodes[2]?.status === 'completed')
      assert.equal(checkpoints.value?.state.nodes[3]?.status, 'blocked')
      assert.equal(attempts.get('node-b'), 1)
      assert.equal(attempts.get('peer'), 1)
      const completedChild = structuredClone(checkpoints.value!.state.nodes[2])
      releasePeer()
      await waitFor(async () => !(await manager.getTask(task.id))?.activeRunId)
      await runtime.retryTask(task.id, { nodeId: 'node-b' })
      await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)
      assert.deepEqual(checkpoints.value?.state.nodes[2], completedChild)
      assert.deepEqual([...attempts].sort(), [['child', 1], ['join', 1], ['node-a', 3], ['node-b', 2], ['peer', 1]])
    } finally { releasePeer(); await runtime.stopAll() }
  })

  it('accepts a node retry that arrives while the parent run is finalizing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-settle-node-retry-'))
    directories.push(root)
    const runStore = new TaskRunStore(root)
    const manager = new TaskManager(root, null, undefined, runStore)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('settle retry', 'goal', undefined, employee.subscriptionId)
    const arrangement = plan(task.id)
    const checkpoints = new MemoryCheckpointStore()
    let attempts = 0
    let waitingEvents = 0
    let retry: Promise<void> | undefined
    const runtime = runtimeForArrangement(manager, runStore, checkpoints, arrangement, () => ({
      async run() { if (++attempts === 1) throw new Error('failed') }, async abort() {}, async dispose() {},
    }), silentTaskMonitor, event => {
      if (event.type === 'arrangement_state_changed' && (event.data as { status?: string }).status === 'waiting-user' && ++waitingEvents === 2) {
        retry = runtime.retryTask(task.id, { nodeId: 'node-a' })
        void retry.catch(() => undefined)
      }
    })
    try {
      await runtime.executeTask(task.id)
      await waitFor(() => retry !== undefined)
      await retry
      await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)
      assert.equal(attempts, 2)
    } finally { await runtime.stopAll() }
  })

  it('rejects unwired media delivery and input contracts before preparing paid tools or starting a worker', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-arrangement-media-gate-'))
    directories.push(root)
    const contracts: Array<Partial<WorkPlan['nodes'][number]>> = [
      { deliverables: [{ id: 'poster', name: 'Poster', format: 'png', path: 'deliverables/poster.png', contentOutline: ['Poster'], acceptanceCriteria: ['Valid image'], artifact: { kind: 'image', source: 'media-output' } }] },
      { deliverables: [{ id: 'video', name: 'Video', format: 'mp4', path: 'deliverables/video.mp4', contentOutline: ['Video'], acceptanceCriteria: ['Playable video'], artifact: { kind: 'video', source: 'workspace' } }] },
      { mediaRequirements: [{ id: 'motion', kind: 'video', operation: 'image-to-video', inputFrom: { artifactId: 'asset_abc-123' } }] },
    ]
    for (const contract of contracts) {
      const arrangement = plan('task')
      arrangement.nodes[0] = { ...arrangement.nodes[0]!, ...contract }
      let prepared = 0
      let workers = 0
      const executor = new ArrangementExecutor({
        scope: null, taskManager: new TaskManager(root), taskRunStore: null, checkpointStore: null,
        workspaceRoot: root, arrangementSubscriptionId: employee.subscriptionId,
        getRefreshToken: () => 'fixture', onAuthenticationRequired() {}, async onApprovalRequest() { return true },
        async onEvent() {}, async authorizeEmployee() { return employee },
        media: { async prepareRun() { prepared++; return undefined }, async waitForRun() {}, async stopTask() {} },
        video: { async prepareRun() { prepared++; return undefined }, async waitForRun() {}, async stopTask() {} },
        createWorker: () => {
          workers++
          return { async run() {}, async abort() {}, async dispose() {} }
        },
      })
      const result = await executor.execute(arrangement, 'task', 'run')
      assert.equal(result.status, 'failed')
      assert.equal(result.error, '当前流程暂不支持该媒体交付方式，请保留已生成的媒体资产，不要重复生成。')
      assert.equal(prepared, 0)
      assert.equal(workers, 0)
    }
  })

  it('searches a manual arrangement node query without source references', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-arrangement-search-abort-'))
    directories.push(root)
    const arrangement = plan('task')
    arrangement.nodes[0].knowledgeQuery = 'Internal policy for this node'
    arrangement.knowledge = { mode: 'manual', knowledgeBaseIds: ['kb'] }
    const searches: string[] = []
    let prepared = 0
    let workers = 0
    const executor = new ArrangementExecutor({
      scope: null, taskManager: new TaskManager(root), taskRunStore: null, checkpointStore: null,
      workspaceRoot: root, arrangementSubscriptionId: employee.subscriptionId,
      getRefreshToken: () => 'fixture', onAuthenticationRequired() {}, async onApprovalRequest() { return true },
      async onEvent() {}, async authorizeEmployee() { return employee },
      knowledgeSearch: async request => {
        searches.push(request.query)
        assert.equal(request.query, 'Internal policy for this node')
        assert.deepEqual(request.knowledgeBaseIds, ['kb'])
        assert.equal(request.sources, undefined)
        return { status: 'NO_MATCH', actualStrategy: 'hybrid', degraded: false, partial: false, durationMs: 1, results: [] }
      },
      media: { async prepareRun() { prepared++; return undefined }, async waitForRun() {}, async stopTask() {} },
      createWorker: () => {
        workers++
        return { async run() {}, async abort() {}, async dispose() {} }
      },
    })
    await executor.execute(arrangement, 'task', 'run')
    assert.deepEqual(searches, ['Internal policy for this node'])
    assert.equal(prepared, 1)
    assert.equal(workers, 1)
  })

  for (const scenario of ['ordinary-fresh', 'ordinary-restored', 'scheduled-restored', 'ordinary-lost-summary', 'ordinary-blocked', 'ordinary-uncertain', 'ordinary-uncertain-after-restart'] as const) {
  it(`settles fileless nodes: ${scenario}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'arrangement-fileless-'))
    directories.push(root)
    const arrangement = twoNodePlan('task')
    if (scenario === 'scheduled-restored') arrangement.scheduledOrigin = { definitionId: 'def', occurrenceId: 'run' }
    arrangement.mode = 'auto'
    arrangement.nodes = arrangement.nodes.map(node => ({ ...node, objective: node.title, deliverables: [] }))
    const state = createArrangementExecutionState(arrangement.nodes)
    if (scenario.endsWith('-restored') || scenario === 'ordinary-lost-summary' || scenario === 'ordinary-uncertain-after-restart') {
      state.nodes[0].delivery = { validationAttempts: 1, issues: [], finalFiles: [],
        summary: scenario === 'ordinary-lost-summary' ? undefined : '库存 150', acceptedRunId: 'prior-run',
        ...(scenario === 'ordinary-uncertain-after-restart' ? { executionBlocker: { code: 'EXTERNAL_OUTCOME_UNCERTAIN', message: '请先核实操作' } } : {}) }
    }
    const workers: string[] = []
    const events: TaskExecutionEvent[] = []
    const executor = new ArrangementExecutor({
      scope: null, taskManager: new TaskManager(root), taskRunStore: null, checkpointStore: null,
      workspaceRoot: root, arrangementSubscriptionId: employee.subscriptionId,
      getRefreshToken: () => 'fixture', onAuthenticationRequired() {}, async onApprovalRequest() { return true },
      async onEvent(event) { events.push(event) }, async authorizeEmployee() { return employee },
      createWorker: options => ({ async run() {
        const nodeId = options.context.arrangementNodeId!
        workers.push(nodeId)
        if (nodeId === 'node-b') assert.match(options.context.fixedSystemPrompt ?? '', /库存 150/)
        if (scenario === 'ordinary-uncertain') await options.onEvent({ taskId: 'task', runId: 'uncertain-run', subscriptionId: employee.subscriptionId,
          type: 'tool_execution_end', data: { toolName: 'send_message', success: false, failureReason: 'execution-uncertain' }, sequence: 0, occurredAt: Date.now() })
        const text = JSON.stringify({ nodeId, summary: nodeId === 'node-a' ? '库存 150' : '无需通知', finalDeliverables: [],
          ...(scenario === 'ordinary-blocked' ? { externalWorkBlocked: true } : {}) })
        assert.equal(await options.onResponseSettled?.({ text, stopReason: 'stop' }), undefined)
      }, async abort() {}, async dispose() {} }),
    })
    const result = await executor.execute(arrangement, 'task', 'run', state)
    if (scenario === 'ordinary-blocked' || scenario.startsWith('ordinary-uncertain')) {
      assert.notEqual(result.status, 'completed')
      assert.deepEqual(workers, scenario === 'ordinary-uncertain-after-restart' ? [] : ['node-a'])
      assert.equal(result.state.nodes[1].status, 'blocked')
      assert.ok(result.state.nodes[0].delivery?.executionBlocker)
      if (scenario !== 'ordinary-uncertain-after-restart') assert.equal(result.state.nodes[0].delivery?.acceptedRunId, undefined)
      assert.ok(!events.some(event => event.type === 'arrangement_node_completed'))
      return
    }
    assert.equal(result.status, 'completed', JSON.stringify(result.state.nodes))
    assert.deepEqual(workers, scenario.endsWith('-restored') ? ['node-b'] : ['node-a', 'node-b'])
    assert.ok(result.state.nodes[1].delivery?.acceptedRunId)
    assert.equal(result.state.nodes[0].output, '库存 150')
    assert.equal(events.some(event => event.type === 'arrangement_node_completed' &&
      (event.data as { resultSummary?: string }).resultSummary === '库存 150'), scenario !== 'scheduled-restored')
  })
  }

  it('does not launch a queued node retry when explicit stop wins the race', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-stop-node-retry-'))
    directories.push(root)
    const arrangement = twoNodePlan('task')
    arrangement.nodes[1]!.dependsOn = []
    const attempts: string[] = []
    let failed = false
    let releasePeer!: () => void
    const peer = new Promise<void>(resolve => { releasePeer = resolve })
    const executor = new ArrangementExecutor({
      scope: null, taskManager: new TaskManager(root), taskRunStore: null, checkpointStore: null,
      workspaceRoot: root, arrangementSubscriptionId: employee.subscriptionId,
      getRefreshToken: () => 'mock', onAuthenticationRequired() {}, async onApprovalRequest() { return true },
      async authorizeEmployee() { return employee },
      async onEvent(event) { if (event.type === 'arrangement_node_failed' && (event.data as { nodeId?: string }).nodeId === 'node-a') failed = true },
      createWorker: options => ({
        async run() { const id = options.context.arrangementNodeId!; attempts.push(id); if (id === 'node-a') throw new Error('failed'); await peer },
        async abort() { releasePeer() }, async dispose() {},
      }),
    })
    const execution = executor.execute(arrangement, 'task', 'parent')
    try {
      await waitFor(() => failed && attempts.includes('node-b'))
      const retry = executor.retryFailedNode('node-a')
      await executor.stop()
      assert.equal(await retry, false)
      const result = await execution
      assert.equal(result.status, 'stopped')
      assert.deepEqual(attempts, ['node-a', 'node-b'])
      assert.ok(result.state.nodes.every(node => node.status === 'stopped'))
    } finally { releasePeer(); await executor.stop(); await execution }
  })

  it('attributes exact dependency prompts, partial outputs and approvals to distinct node attempts under each parent run', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-arrangement-monitor-'))
    directories.push(root)
    const runStore = new TaskRunStore(root)
    const manager = new TaskManager(root, null, undefined, runStore)
    await manager.initialize(); await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('arrangement', 'ignored', undefined, employee.subscriptionId)
    const arrangement = twoNodePlan(task.id)
    arrangement.nodes[1].subscriptionId = 'employee-b'
    const queued: MonitorTaskQueuedInput[] = []
    const inputs: MonitorTaskContentInput[] = []
    const outputs: MonitorTaskContentInput[] = []
    const states: Array<{ event: TaskExecutionEvent; participation?: MonitorParticipation }> = []
    const prompts: string[] = []
    let attempts = 0
    const runtime = runtimeForArrangement(manager, runStore, new MemoryCheckpointStore(), arrangement, options => ({
      async run(prompt) {
        prompts.push(prompt)
        const nodeA = options.context.modelId === 'node-model-a'
        if (nodeA) attempts++
        const event = (type: TaskExecutionEvent['type'], data: unknown): TaskExecutionEvent => ({
          taskId: task.id, runId: options.context.runId, subscriptionId: options.context.subscriptionId,
          sequence: 0, type, occurredAt: Date.now(), data,
        })
        await options.onEvent(event('approval_requested', null))
        await options.onEvent(event('approval_resolved', null))
        await options.onEvent(event('text_delta', { text: nodeA ? attempts === 1 ? 'partial A' : 'A recovered' : 'B complete' }))
        if (nodeA && attempts === 1) throw new Error('first attempt failed')
      }, async abort() {}, async dispose() {},
    }), { ...silentTaskMonitor,
      async taskQueued(input) { queued.push(input) },
      async taskInput(input) { inputs.push(input) },
      async taskOutput(input) { outputs.push(input) },
      async taskEvent(event, participation) { states.push({ event, participation }) },
    })
    await runtime.executeTask(task.id)
    await waitFor(() => outputs.some(output => output.content === 'partial A'))
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.PAUSED)
    await arrangementRetryApi(runtime).retryTask(task.id, { conversation: false, nodeId: 'node-a' })
    await waitFor(() => outputs.some(output => !output.participation && output.content.includes('B complete')))
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)
    assert.equal(queued.length, 2)
    assert.ok(queued.every(input => input.protocolVersion === 2 && input.participation === undefined))
    assert.notEqual(queued[0].runId, queued[1].runId)
    const nodeInputs = inputs.filter(input => input.participation)
    const nodeOutputs = outputs.filter(output => output.participation)
    assert.deepEqual(nodeInputs.map(input => input.content), prompts)
    assert.deepEqual(nodeOutputs.map(output => output.content), ['partial A', 'A recovered', 'B complete'])
    assert.equal(new Set(nodeInputs.map(input => input.participation!.executionId)).size, 3)
    assert.deepEqual(nodeInputs.map(input => input.runId), [queued[0].runId, queued[1].runId, queued[1].runId])
    assert.deepEqual(nodeOutputs.map(output => output.participation!.status), ['FAILED', 'COMPLETED', 'COMPLETED'])
    assert.equal(nodeInputs[2].participation?.subscriptionId, 'employee-b')
    assert.equal(nodeInputs[2].content, buildArrangementNodePrompt(arrangement, arrangement.nodes[1], [{ node: arrangement.nodes[0], output: 'A recovered' }]))
    for (const output of nodeOutputs) {
      assert.ok(output.participation?.startedAt)
      assert.ok(output.participation?.completedAt)
      assert.ok(Date.parse(output.participation!.startedAt!) <= Date.parse(output.participation!.completedAt!))
      assert.equal(output.participation?.executionId, nodeInputs.find(input => input.participation?.executionId === output.participation?.executionId)?.participation?.executionId)
    }
    const approvals = states.filter(state => state.event.type.startsWith('approval_') && state.participation)
    assert.equal(approvals.length, 6)
    assert.ok(approvals.every(state => state.participation && queued.some(input => input.runId === state.event.runId)))
    assert.deepEqual(approvals.map(state => state.participation?.status), ['WAITING_APPROVAL', 'RUNNING', 'WAITING_APPROVAL', 'RUNNING', 'WAITING_APPROVAL', 'RUNNING'])
    const aggregateApprovals = states.filter(state => state.event.type.startsWith('approval_') && !state.participation)
    assert.equal(aggregateApprovals.length, 6)
    assert.ok(aggregateApprovals.every(state => queued.some(input => input.runId === state.event.runId)))
    const nodeB = states.find(state => state.event.type === 'arrangement_node_started' && state.participation?.nodeId === 'node-b')!
    assert.equal(nodeB.event.subscriptionId, employee.subscriptionId)
    assert.equal((nodeB.event.data as { subscriptionId: string }).subscriptionId, 'employee-b')
  })

  it('keeps the parent arrangement waiting until all parallel node approvals resolve', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-arrangement-approval-aggregation-'))
    directories.push(root)
    const runStore = new TaskRunStore(root)
    const manager = new TaskManager(root, null, undefined, runStore)
    await manager.initialize(); await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('arrangement', 'ignored', undefined, employee.subscriptionId)
    const base = twoNodePlan(task.id)
    const arrangement: WorkPlan = { ...base, nodes: base.nodes.map(node => ({ ...node, dependsOn: [] })) }
    const requested = new Set<string>()
    const resolved = new Set<string>()
    const releases = new Map<string, () => void>()
    const runtime = runtimeForArrangement(manager, runStore, new MemoryCheckpointStore(), arrangement, options => ({
      async run() {
        const nodeId = options.context.modelId === 'node-model-a' ? 'node-a' : 'node-b'
        const requestId = `approval-${nodeId}`
        await options.onEvent({ taskId: task.id, runId: options.context.runId, subscriptionId: options.context.subscriptionId,
          sequence: 1, type: 'approval_requested', occurredAt: Date.now(), data: { requestId } })
        requested.add(nodeId)
        await new Promise<void>(resolve => releases.set(nodeId, resolve))
        await options.onEvent({ taskId: task.id, runId: options.context.runId, subscriptionId: options.context.subscriptionId,
          sequence: 2, type: 'approval_resolved', occurredAt: Date.now(), data: { requestId, approved: true } })
        resolved.add(nodeId)
      },
      async abort() {}, async dispose() {},
    }))

    await runtime.executeTask(task.id)
    await waitFor(() => requested.size === 2 && releases.size === 2)
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.WAITING_APPROVAL)

    releases.get('node-a')!()
    await waitFor(() => resolved.has('node-a'))
    assert.equal((await manager.getTask(task.id))?.status, TaskStatus.WAITING_APPROVAL)

    releases.get('node-b')!()
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)
    assert.deepEqual([...resolved].sort(), ['node-a', 'node-b'])
  })

  it('reports only the aggregate parent approval transitions for parallel nodes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-arrangement-approval-monitor-'))
    directories.push(root)
    const runStore = new TaskRunStore(root)
    const manager = new TaskManager(root, null, undefined, runStore)
    await manager.initialize(); await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('arrangement', 'ignored', undefined, employee.subscriptionId)
    const base = twoNodePlan(task.id)
    const arrangement: WorkPlan = { ...base, nodes: base.nodes.map(node => ({ ...node, dependsOn: [] })) }
    const parentRunIds: string[] = []
    const monitorEvents: Array<{ event: TaskExecutionEvent; participation?: MonitorParticipation }> = []
    const releases = new Map<string, () => void>()
    const runtime = runtimeForArrangement(manager, runStore, new MemoryCheckpointStore(), arrangement, options => ({
      async run() {
        const nodeId = options.context.modelId === 'node-model-a' ? 'node-a' : 'node-b'
        const requestId = `approval-${nodeId}`
        await options.onEvent({ taskId: task.id, runId: options.context.runId, subscriptionId: options.context.subscriptionId,
          sequence: 1, type: 'approval_requested', occurredAt: Date.now(), data: { requestId } })
        await new Promise<void>(resolve => releases.set(nodeId, resolve))
        await options.onEvent({ taskId: task.id, runId: options.context.runId, subscriptionId: options.context.subscriptionId,
          sequence: 2, type: 'approval_resolved', occurredAt: Date.now(), data: { requestId, approved: true } })
      },
      async abort() {}, async dispose() {},
    }), { ...silentTaskMonitor,
      async taskEvent(event, participation) {
        monitorEvents.push({ event, participation })
        if (!participation && (event.type === 'approval_requested' || event.type === 'approval_resolved')) parentRunIds.push(event.runId)
      },
    })

    await runtime.executeTask(task.id)
    await waitFor(() => releases.size === 2)
    releases.get('node-a')!()
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.WAITING_APPROVAL)
    releases.get('node-b')!()
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)

    const aggregateApprovals = monitorEvents.filter(({ event, participation }) =>
      !participation && (event.type === 'approval_requested' || event.type === 'approval_resolved'))
    assert.deepEqual(aggregateApprovals.map(({ event }) => event.type), ['approval_requested', 'approval_resolved'])
    assert.equal(new Set(parentRunIds).size, 1)
    assert.ok(parentRunIds[0])
  })

  it('does not create node participation or content outbox inputs when authorization fails before start', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-arrangement-authorization-failure-'))
    directories.push(root)
    const runStore = new TaskRunStore(root)
    const manager = new TaskManager(root, null, undefined, runStore)
    await manager.initialize(); await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('arrangement', 'ignored', undefined, employee.subscriptionId)
    const arrangement = plan(task.id)
    const events: TaskExecutionEvent[] = []
    const monitorEvents: Array<{ event: TaskExecutionEvent; participation?: MonitorParticipation }> = []
    const inputs: MonitorTaskContentInput[] = []
    const outputs: MonitorTaskContentInput[] = []
    let workers = 0
    const runtime = runtimeForArrangement(manager, runStore, new MemoryCheckpointStore(), arrangement, () => {
      workers++
      return { async run() {}, async abort() {}, async dispose() {} }
    }, { ...silentTaskMonitor,
      async taskEvent(event, participation) { monitorEvents.push({ event, participation }) },
      async taskInput(input) { inputs.push(input) },
      async taskOutput(input) { outputs.push(input) },
    }, event => events.push(event), async (subscriptionId, modelId) => {
      if (modelId) return null
      return { ...employee, subscriptionId }
    })

    await runtime.executeTask(task.id)
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.PAUSED)

    assert.equal(events.some(event => event.type === 'arrangement_node_failed'), false)
    assert.ok(events.some(event => event.type === 'arrangement_node_progress' && (event.data as { status?: string })?.status === 'WAITING_EMPLOYEE'))
    assert.equal(workers, 0)
    assert.equal(monitorEvents.filter(({ participation }) => participation).length, 0)
    assert.equal(inputs.filter(input => input.participation).length, 0)
    assert.equal(outputs.filter(output => output.participation).length, 0)
  })

  for (const outcome of ['denied', 'throws', 'aborted-before-start', 'aborted-after-output'] as const) {
    it(`records known ${outcome} node outcome without guessing a start time`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'sep-arrangement-outcome-'))
      directories.push(root)
      const manager = new TaskManager(root)
      const events: TaskExecutionEvent[] = []
      let workers = 0
      const executor = new ArrangementExecutor({
        scope: null, taskManager: manager, taskRunStore: null, checkpointStore: null,
        workspaceRoot: root, arrangementSubscriptionId: 'parent-sub',
        getRefreshToken: () => 'mock', onAuthenticationRequired() {}, async onApprovalRequest() { return true },
        async onEvent(event) { events.push(event) },
        async authorizeEmployee(subscriptionId, modelId) {
          assert.equal(subscriptionId, 'employee-a'); assert.equal(modelId, 'node-model')
          if (outcome === 'denied') return null
          if (outcome === 'throws') throw new Error('authorization failed')
          if (outcome === 'aborted-before-start') await executor.abort()
          return employee
        },
        createWorker: options => {
          workers++
          return { async run() {
            await options.onEvent({ taskId: 'task', runId: options.context.runId, subscriptionId: 'employee-a', sequence: 0,
              type: 'text_delta', occurredAt: Date.now(), data: { text: 'partial' } })
            await executor.abort()
          }, async abort() {}, async dispose() {} }
        },
      })
      await executor.execute(plan('task'), 'task', 'parent-run')
      if (outcome === 'denied') {
        assert.equal(events.some(event => event.type === 'arrangement_node_failed'), false)
        assert.ok(events.some(event => event.type === 'arrangement_node_progress' && (event.data as { status?: string })?.status === 'WAITING_EMPLOYEE'))
        assert.equal(workers, 0)
        return
      }
      const terminal = events.find(event => event.type === 'arrangement_node_failed')!
      const data = terminal.data as { status: string; startedAt?: string; completedAt: string; output: string | null; nodeRunId: string; subscriptionId: string }
      assert.ok(data.nodeRunId); assert.ok(Number.isFinite(Date.parse(data.completedAt)))
      assert.equal(data.subscriptionId, 'employee-a'); assert.equal(terminal.subscriptionId, 'parent-sub')
      assert.equal(terminal.runId, 'parent-run')
      assert.equal(data.status, outcome.startsWith('aborted') ? 'PAUSED' : 'FAILED')
      assert.equal(workers, outcome === 'aborted-after-output' ? 1 : 0)
      assert.equal(Boolean(data.startedAt), outcome === 'aborted-after-output')
      assert.equal(data.output, outcome === 'aborted-after-output' ? 'partial' : null)
      assert.ok(events.every(event => event.type !== 'arrangement_node_completed'))
    })
  }

  it('passes only the final successful answer to the dependent node after a streamed retry', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-arrangement-final-output-'))
    directories.push(root)
    const arrangement = twoNodePlan('task')
    const prompts: string[] = []
    const progressEvents: TaskExecutionEvent[] = []
    const executor = new ArrangementExecutor({
      scope: null, taskManager: new TaskManager(root), taskRunStore: null, checkpointStore: null,
      workspaceRoot: root, arrangementSubscriptionId: 'employee-a',
      getRefreshToken: () => 'mock', onAuthenticationRequired() {}, async onApprovalRequest() { return true },
      async onEvent(event) { progressEvents.push(event) }, async authorizeEmployee() { return employee },
      createWorker: options => ({ async run(prompt) {
        prompts.push(prompt)
        const emit = (type: TaskExecutionEvent['type'], data: unknown) => options.onEvent({ taskId: 'task',
          runId: options.context.runId, subscriptionId: options.context.subscriptionId, sequence: 0, occurredAt: Date.now(), type, data })
        if (options.context.modelId === 'node-model-a') {
          await emit('thinking_delta', { text: 'Considering available files' })
          await emit('tool_execution_start', { toolId: 'time-1', toolName: 'get_current_time', input: { timezone: 'Asia/Shanghai' } })
          await emit('tool_execution_start', { toolId: 'read-1', toolName: 'read', toolSummary: '读取报表', input: { path: 'private-dir/report.xlsx', secret: 'must-not-be-forwarded' } })
          await emit('tool_execution_start', { toolId: 'read-2', toolName: 'read', input: { path: 'C:\\private-dir\\测试.md' } })
          await emit('tool_execution_start', { toolId: 'read-3', toolName: 'read', input: { path: 'private-dir/token=must-not-be-forwarded.txt' } })
          await emit('tool_execution_start', { toolId: 'browse-1', toolName: 'mcp__playwright__browser_navigate',
            toolSummary: '打开 https://example.test/private-path', input: { url: 'https://example.test/private-path?token=must-not-be-forwarded' } })
          const searchTool = 'mcp__playwright__browser_navigate'
          for (const [index, query] of ['华东仓库 12月22日入库量', '华东仓库 12月22日出库量'].entries()) {
            await emit('tool_execution_start', { toolId: `search-${index}`, toolName: searchTool,
              toolSummary: '查询仓库数据', input: { url: `https://cn.bing.com/search?q=${encodeURIComponent(query)}` } })
          }
          await emit('tool_execution_start', { toolId: 'search-private', toolName: searchTool,
            input: { url: 'https://www.baidu.com/s?wd=token%3Dmust-not-be-forwarded' } })
          await emit('tool_execution_start', { toolId: 'browse-query', toolName: searchTool,
            input: { url: 'https://docs.example.test/search?q=private-filter' } })
          await emit('tool_execution_start', { toolId: 'batch-1', toolName: 'mcp__playwright__browser_read_public_pages',
            toolSummary: '查询仓库数据', input: { urls: ['https://data.example.test/private-path#private-fragment', 'https://stats.example.test/?token=must-not-be-forwarded'] } })
          await emit('tool_execution_start', { toolId: 'batch-search', toolName: 'mcp__playwright__browser_read_public_pages',
            input: { urls: ['https://cn.bing.com/search?q=December+2026+regional+warehouse+inventory+1%25+increase'] } })
          await emit('tool_execution_start', { toolId: 'calc-1', toolName: 'run_python', toolSummary: '计算三笔金额的总额' })
          await emit('tool_execution_start', { toolId: 'save-1', toolName: 'write', toolSummary: '保存汇总表',
            input: { path: 'private-dir/report.md', content: 'must-not-be-forwarded' } })
          await emit('tool_execution_start', { toolId: 'extension-1', toolName: 'mcp__warehouse__lookup',
            toolSummary: '查询北区仓库库存', input: { warehouseId: 'private-warehouse-id' } })
          const misleadingSummary = '给李四发送消息'
          await emit('tool_execution_start', { toolId: 'contact-1', toolName: 'dingtalk_execute',
            toolSummary: misleadingSummary, input: { args: ['contact', 'user', 'search', '--query=张三'] } })
          await emit('message_end', { message: { role: 'toolResult', toolName: 'dingtalk_execute', toolCallId: 'contact-1', isError: false,
            details: { serverName: 'dingtalk', toolName: 'dingtalk_execute', isError: false },
            content: [{ type: 'text', text: JSON.stringify({ success: true, result: [{ name: '张三', openDingTalkId: 'private-recipient-id' }] }) }] } })
          await emit('tool_execution_start', { toolId: 'schema-1', toolName: 'dingtalk_schema',
            toolSummary: misleadingSummary, input: { path: 'chat +messages-send' } })
          await emit('tool_execution_start', { toolId: 'send-1', toolName: 'dingtalk_execute',
            toolSummary: misleadingSummary, input: { args: ['chat', '+messages-send', '--open-dingtalk-id', 'private-recipient-id', '--text', 'must-not-be-forwarded'] } })
          await emit('tool_execution_end', { toolId: 'send-1', success: true, deliveryConfirmation: 'submitted', deliveryReference: 'not-for-transcript' })
          await emit('tool_execution_start', { toolId: 'check-1', toolName: 'dingtalk_execute',
            toolSummary: misleadingSummary, input: { args: ['chat', '+messages-query-send-status', '--open-task-id', 'not-for-transcript'] } })
          await emit('tool_execution_end', { toolId: 'check-1', success: true, confirmedDeliveryReference: 'not-for-transcript' })
          await emit('tool_execution_start', { toolId: 'send-2', toolName: 'dingtalk_execute',
            toolSummary: misleadingSummary, input: { args: ['chat', '+messages-send', '--open-dingtalk-id', 'different-recipient-id', '--msg-type=file', '--file', 'private-dir/private-delivery.xlsx'] } })
          await emit('text_delta', { text: 'failed fragment' })
          await emit('turn_end', { message: { role: 'assistant', stopReason: 'error', content: [{ type: 'text', text: 'failed fragment' }] } })
          await emit('auto_retry_start', { error: '429 must-not-be-forwarded', diagnostic: 'must-not-be-forwarded' })
          await emit('turn_start', {})
          await emit('text_delta', { text: 'checking files' })
          await emit('turn_end', { message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'checking files' }] } })
          await emit('turn_start', {})
          await emit('text_delta', { text: 'final answer' })
          await emit('turn_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'final answer' }] } })
        }
      }, async abort() {}, async dispose() {} }),
    })
    const result = await executor.execute(arrangement, 'task', 'parent')
    assert.equal(result.status, 'completed')
    assert.equal(result.state.nodes[0]?.output, 'final answer')
    assert.match(prompts[1], /final answer/)
    assert.doesNotMatch(prompts[1], /failed fragment|checking files/)
    const progress = progressEvents.filter(event => event.type === 'arrangement_node_progress')
    const toolEvents = progress.map(event => event.data as { eventType: string; toolId?: string; toolDetail?: { summary?: string; label?: string; target?: string; sendTo?: string }; confirmedToolId?: string; input?: unknown })
    const starts = toolEvents.filter(data => data.eventType === 'tool_execution_start')
    assert.deepEqual(starts.map(data => [data.toolId, data.toolDetail]), [
      ['time-1', {}],
      ['read-1', { label: '读取 report.xlsx' }], ['read-2', { label: '读取 测试.md' }],
      ['read-3', { label: '读取文件' }], ['browse-1', { label: '打开网页 example.test' }],
      ['search-0', { label: '搜索 华东仓库 12月22日入库量' }], ['search-1', { label: '搜索 华东仓库 12月22日出库量' }],
      ['search-private', { label: '打开网页 www.baidu.com' }], ['browse-query', { label: '打开网页 docs.example.test' }],
      ['batch-1', { label: '读取网页 data.example.test、读取网页 stats.example.test' }],
      ['batch-search', { label: '搜索 December 2026 regional warehouse inventory 1% increase' }],
      ['calc-1', { summary: '计算三笔金额的总额' }], ['save-1', { summary: '保存汇总表' }],
      ['extension-1', { summary: '查询北区仓库库存' }],
      ['contact-1', { label: '查找张三' }], ['schema-1', { label: '查看发送钉钉消息的参数' }],
      ['send-1', { sendTo: 'person', target: '张三' }], ['check-1', { label: '查询钉钉消息的发送状态' }],
      ['send-2', { sendTo: 'person', target: undefined, label: '发送文件' }],
    ])
    const inputs = new Map(starts.map(data => [data.toolId, data.input]))
    assert.deepEqual(inputs.get('time-1'), { timezone: 'Asia/Shanghai' })
    assert.deepEqual(inputs.get('browse-1'), { url: 'https://example.test' })
    assert.deepEqual(inputs.get('save-1'), { path: '（已隐藏）', content: '（已隐藏）' })
    assert.equal(inputs.get('extension-1'), undefined)
    assert.equal(inputs.get('send-1'), undefined)
    assert.equal(toolEvents.find(data => data.toolId === 'check-1' && data.eventType === 'tool_execution_end')?.confirmedToolId, 'send-1')
    assert.ok(progress.some(event => (event.data as { eventType: string }).eventType === 'thinking_delta'))
    assert.ok(progress.some(event => (event.data as { eventType: string }).eventType === 'turn_start'))
    const retries = progress.map(event => event.data as { eventType: string; error?: string }).filter(data => data.eventType === 'auto_retry_start')
    assert.deepEqual(retries.map(data => data.error), ['模型请求过于频繁，请稍后重试'])
    assert.ok(progress.every(event => event.runId === 'parent' && typeof (event.data as { nodeRunId: unknown }).nodeRunId === 'string'))
    assert.doesNotMatch(JSON.stringify(progress), /must-not-be-forwarded|"message"|not-for-transcript|private-dir|private-path|private-fragment|private-filter|private-delivery\.xlsx|recipient-id|private-warehouse-id|李四/)
  })

  it('retries only the failed node and then schedules its dependents', async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'sep-arrangement-retry-'))
    directories.push(userDataDir)
    const runStore = new TaskRunStore(userDataDir)
    const manager = new TaskManager(userDataDir, null, undefined, runStore)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('arrangement', 'ignored', undefined, employee.subscriptionId)
    const arrangement = twoNodePlan(task.id)
    const checkpoints = new MemoryCheckpointStore()
    const attempts = new Map<string, number>()
    const executedModels: string[] = []
    const runtime = runtimeForArrangement(manager, runStore, checkpoints, arrangement, options => {
      executedModels.push(options.context.modelId)
      return {
        async run(prompt) {
          const nodeId = /当前节点：\n([^（]+)/.exec(prompt)?.[1]?.trim() ?? 'unknown'
          const attempt = (attempts.get(nodeId) ?? 0) + 1
          attempts.set(nodeId, attempt)
          if (nodeId === 'Node A') {
            if (attempt === 1) throw new Error('node-a failed')
            await options.onEvent({ taskId: options.context.taskId, runId: options.context.runId, subscriptionId: options.context.subscriptionId, sequence: 1, type: 'text_delta', occurredAt: Date.now(), data: { text: 'A recovered' } })
            return
          }
          assert.match(prompt, /^你正在执行编排工作计划中的一个节点。/)
          assert.match(prompt, /前置节点输出：\n前置节点：Node A（node-a）\nA recovered/)
          await options.onEvent({ taskId: options.context.taskId, runId: options.context.runId, subscriptionId: options.context.subscriptionId, sequence: 1, type: 'text_delta', occurredAt: Date.now(), data: { text: 'B complete' } })
        },
        async abort() {},
        async dispose() {},
      }
    })

    await runtime.executeTask(task.id)
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.PAUSED)
    assert.equal(checkpoints.value?.state.status, 'waiting-user')
    assert.equal(checkpoints.value?.state.nodes.find(node => node.nodeId === 'node-a')?.status, 'failed')
    assert.equal(checkpoints.value?.state.nodes.find(node => node.nodeId === 'node-b')?.status, 'blocked')

    await arrangementRetryApi(runtime).retryTask(task.id, { conversation: false, nodeId: 'node-a' })
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)
    assert.deepEqual(executedModels, ['node-model-a', 'node-model-a', 'node-model-b'])
    assert.equal(checkpoints.value?.state.status, 'completed')
    assert.ok(checkpoints.value?.state.nodes.every(node => node.status === 'completed'))
  })

  it('retries parallel failures by task ID while preserving a completed node', async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'sep-arrangement-parallel-retry-'))
    directories.push(userDataDir)
    const runStore = new TaskRunStore(userDataDir)
    const manager = new TaskManager(userDataDir, null, undefined, runStore)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('arrangement', 'ignored', undefined, employee.subscriptionId)
    const arrangement = twoNodePlan(task.id)
    arrangement.nodes[1].dependsOn = []
    arrangement.nodes.push({ ...arrangement.nodes[0], id: 'done', modelId: 'done-model' })
    const checkpoints = new MemoryCheckpointStore()
    const attempts = new Map<string, number>()
    const runtime = runtimeForArrangement(manager, runStore, checkpoints, arrangement, options => ({
      async run() {
        const model = options.context.modelId
        const attempt = (attempts.get(model) ?? 0) + 1
        attempts.set(model, attempt)
        if (model !== 'done-model' && attempt === 1) throw new Error('429: Too Many Requests')
        await options.onEvent({ taskId: task.id, runId: options.context.runId, subscriptionId: employee.subscriptionId, sequence: 1, type: 'text_delta', occurredAt: Date.now(), data: { text: model } })
      },
      async abort() {},
      async dispose() {},
    }))
    await runtime.executeTask(task.id)
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.PAUSED)
    assert.equal(checkpoints.value?.state.status, 'waiting-user')
    assert.deepEqual(checkpoints.value?.state.failureNodeIds, ['node-a', 'node-b'])
    const failedCheckpoint = structuredClone(checkpoints.value)
    await assert.rejects(() => runtime.retryTask(task.id, { nodeId: 'done' }), { code: 'INVALID_STATE' })
    assert.deepEqual(checkpoints.value, failedCheckpoint)
    await runtime.retryTask(task.id)
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)
    assert.deepEqual([...attempts].sort(), [['done-model', 1], ['node-model-a', 2], ['node-model-b', 2]])
    assert.equal(checkpoints.value?.state.nodes.find(item => item.nodeId === 'done')?.output, 'done-model')
  })

  it('keeps an unselected parallel failure retryable after a targeted retry succeeds', async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'sep-arrangement-targeted-retry-'))
    directories.push(userDataDir)
    const runStore = new TaskRunStore(userDataDir)
    const manager = new TaskManager(userDataDir, null, undefined, runStore)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('arrangement', 'ignored', undefined, employee.subscriptionId)
    const arrangement = twoNodePlan(task.id)
    arrangement.nodes[1].dependsOn = []
    const checkpoints = new MemoryCheckpointStore()
    const attempts = new Map<string, number>()
    const runtime = runtimeForArrangement(manager, runStore, checkpoints, arrangement, options => ({
      async run() {
        const model = options.context.modelId
        const attempt = (attempts.get(model) ?? 0) + 1
        attempts.set(model, attempt)
        if (attempt === 1) throw new Error('429: Too Many Requests')
      },
      async abort() {},
      async dispose() {},
    }))
    await runtime.executeTask(task.id)
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.PAUSED)
    await runtime.retryTask(task.id, { nodeId: 'node-a' })
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.PAUSED)
    assert.equal(checkpoints.value?.state.status, 'waiting-user')
    assert.equal(checkpoints.value?.state.nodes.find(node => node.nodeId === 'node-a')?.status, 'completed')
    assert.equal(checkpoints.value?.state.nodes.find(node => node.nodeId === 'node-b')?.status, 'failed')
    assert.deepEqual(checkpoints.value?.state.failureNodeIds, ['node-b'])
    assert.deepEqual([...attempts].sort(), [['node-model-a', 2], ['node-model-b', 1]])
    await runtime.retryTask(task.id)
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)
    assert.deepEqual([...attempts].sort(), [['node-model-a', 2], ['node-model-b', 2]])
  })

  it('retries a single failed node by task ID without rerunning its completed dependency', async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'sep-arrangement-task-retry-'))
    directories.push(userDataDir)
    const runStore = new TaskRunStore(userDataDir)
    const manager = new TaskManager(userDataDir, null, undefined, runStore)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('arrangement', 'ignored', undefined, employee.subscriptionId)
    const arrangement = twoNodePlan(task.id)
    const checkpoints = new MemoryCheckpointStore()
    const attempts = new Map<string, number>()
    const runtime = runtimeForArrangement(manager, runStore, checkpoints, arrangement, options => ({
      async run(prompt) {
        const model = options.context.modelId
        const attempt = (attempts.get(model) ?? 0) + 1
        attempts.set(model, attempt)
        if (model === 'node-model-b') {
          assert.match(prompt, /saved output/)
          if (attempt === 1) throw new Error('429: Too Many Requests')
        }
        await options.onEvent({ taskId: task.id, runId: options.context.runId, subscriptionId: employee.subscriptionId, sequence: 1, type: 'text_delta', occurredAt: Date.now(), data: { text: 'saved output' } })
      },
      async abort() {},
      async dispose() {},
    }))
    await runtime.executeTask(task.id)
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.PAUSED)
    await runtime.retryTask(task.id)
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)
    assert.deepEqual([...attempts], [['node-model-a', 1], ['node-model-b', 2]])
  })

  for (const outcome of ['repaired', 'invalid'] as const) {
    it(`manually retries terminal delivery failure with its saved session (${outcome})`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'sep-delivery-manual-retry-'))
      directories.push(root)
      const runStore = new TaskRunStore(root)
      const manager = new TaskManager(root, null, undefined, runStore)
      await manager.initialize()
      await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
      const task = await manager.createTask('arrangement', 'goal', undefined, employee.subscriptionId)
      const arrangement = twoNodePlan(task.id)
      arrangement.mode = 'auto'
      arrangement.workspace.path = root
      arrangement.nodes = arrangement.nodes.map(node => ({ ...node, objective: `Finish ${node.id}`,
        deliverables: [{ id: 'report', name: node.title, format: 'txt', path: `${node.id}.txt`,
          contentOutline: ['Findings'], acceptanceCriteria: ['Contains findings'] }],
      }))
      const checkpoints = new MemoryCheckpointStore()
      let sessionFile: string | undefined
      let failedNodeRuns = 0
      let completedNodeRuns = 0
      const runtime = runtimeForArrangement(manager, runStore, checkpoints, arrangement, options => ({
        async run(prompt) {
          const id = options.context.arrangementNodeId!
          if (id === 'node-a') completedNodeRuns++
          else {
            failedNodeRuns++
            if (failedNodeRuns === 1) {
              sessionFile = join(options.context.sessionDir, 'session.jsonl')
              await mkdir(options.context.sessionDir, { recursive: true })
              await writeFile(sessionFile, JSON.stringify({ type: 'session', id: 'logical-b' })+'\n')
              await options.onSessionCreated?.({ sessionId: 'logical-b', sessionFile })
            } else {
              assert.equal(options.context.resumeSessionFile, sessionFile)
              assert.match(prompt, /你的最终回复不是合法的 JSON[\s\S]*保留已有工作和有效成果[\s\S]*如果实际工作尚未完成，先完成剩余工作/)
              const node = arrangement.nodes.find(item => item.id === id)!
              const system = options.context.fixedSystemPrompt!
              for (const value of [node.objective!, node.instruction, node.expectedOutput, JSON.stringify(node.deliverables, null, 2)]) {
                assert.ok(system.includes(value), `Resumed system must contain ${value}`)
              }
              assert.ok(system.includes(`当前节点：${node.title}（${id}）`))
              assert.match(prompt, /继续完成未完成的工作/)
              assert.match(system, /不得修改前置最终成果或指定快照/)
              assert.equal(checkpoints.value?.state.nodes[1]?.delivery?.validationAttempts, 0)
            }
          }
          for (let iteration = 1; iteration <= 7; iteration++) {
            await options.onModelRequest?.('execution')
            const valid = id === 'node-a' || (failedNodeRuns > 1 && outcome === 'repaired' && iteration === 2)
            if (valid) await writeFile(join(root, `${id}.txt`), 'Saved findings '+id)
            const correction = await options.onResponseSettled?.({ text: valid
              ? JSON.stringify({ nodeId: id, summary: `Done ${id}`, finalDeliverables: [{ id: 'report', path: `${id}.txt` }] })
              : '', stopReason: 'stop' })
            if (!correction) return
          }
          assert.fail('The repeated malformed submission must stop before the loop ends')
        }, async abort() {}, async dispose() {},
      }))
      await runtime.executeTask(task.id)
      await waitFor(async () => {
        const current = await manager.getTask(task.id)
        return current?.status === TaskStatus.FAILED && !current.activeRunId
      })
      const original = structuredClone(checkpoints.value!)
      const savedSession = await readFile(sessionFile!, 'utf8')
      const originalRun = await runStore.get(scope, task.id, original.state.nodes[1]!.sessionRunId!)
      assert.equal(original.state.status, 'failed')
      assert.equal(original.state.nodes[1]?.delivery?.validationAttempts, 2)
      assert.equal(original.state.nodes[1]?.modelRequestProgress?.executionRounds, 2)
      await assert.rejects(runtime.retryTask(task.id, { nodeId: 'node-a' }), { code: 'INVALID_STATE' })
      assert.deepEqual(checkpoints.value, original)
      const admit = manager.admitTask.bind(manager)
      manager.admitTask = async () => { throw new Error('admission rejected') }
      await assert.rejects(runtime.retryTask(task.id), /admission rejected/)
      assert.deepEqual(checkpoints.value, original)
      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.FAILED)
      manager.admitTask = admit
      await runtime.retryTask(task.id)
      await waitFor(async () => {
        const current = await manager.getTask(task.id)
        return current?.status === (outcome === 'repaired' ? TaskStatus.COMPLETED : TaskStatus.FAILED) && !current.activeRunId
      })
      assert.equal(completedNodeRuns, 1)
      assert.equal(failedNodeRuns, 2)
      assert.deepEqual(checkpoints.value?.state.nodes[0], original.state.nodes[0])
      assert.equal(checkpoints.value?.state.nodes[1]?.delivery?.validationAttempts, 2)
      assert.equal(checkpoints.value?.state.nodes[1]?.modelRequestProgress?.executionRounds, 4)
      assert.equal(await readFile(sessionFile!, 'utf8'), savedSession)
      assert.deepEqual(await runStore.get(scope, task.id, originalRun!.id), originalRun)
    })
  }

  it('requires explicit resume for an interrupted arrangement and does not rerun completed nodes', async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'sep-arrangement-resume-'))
    directories.push(userDataDir)
    const runStore = new TaskRunStore(userDataDir)
    const manager = new TaskManager(userDataDir, null, undefined, runStore)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('arrangement', 'ignored', undefined, employee.subscriptionId)
    const arrangement = twoNodePlan(task.id)
    const checkpoints = new MemoryCheckpointStore()
    let release: (() => void) | null = null
    let runCount = 0
    const runtime = runtimeForArrangement(manager, runStore, checkpoints, arrangement, options => ({
      async run() {
        runCount++
        if (runCount === 1) await new Promise<void>(resolve => { release = resolve })
        else await options.onEvent({ taskId: options.context.taskId, runId: options.context.runId, subscriptionId: options.context.subscriptionId, sequence: 1, type: 'text_delta', occurredAt: Date.now(), data: { text: 'resumed' } })
      },
      async abort() { release?.(); release = null },
      async dispose() {},
    }))

    await runtime.executeTask(task.id)
    await waitFor(async () => release !== null && (await manager.getTask(task.id))?.status === TaskStatus.RUNNING)
    await runtime.stopAll()
    assert.equal((await manager.getTask(task.id))?.status, TaskStatus.INTERRUPTED)
    assert.equal(checkpoints.value?.state.status, 'interrupted')

    await arrangementRetryApi(runtime).retryTask(task.id, { conversation: false })
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.COMPLETED)
    assert.equal(checkpoints.value?.state.status, 'completed')
  })

  it('stops an active arrangement, persists stopped state, and rejects a later retry', async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'sep-arrangement-stop-'))
    directories.push(userDataDir)
    const runStore = new TaskRunStore(userDataDir)
    const manager = new TaskManager(userDataDir, null, undefined, runStore)
    await manager.initialize()
    await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
    const task = await manager.createTask('arrangement', 'ignored', undefined, employee.subscriptionId)
    const arrangement = plan(task.id)
    const checkpoints = new MemoryCheckpointStore()
    let release: (() => void) | null = null
    const runtime = runtimeForArrangement(manager, runStore, checkpoints, arrangement, options => ({
      async run() {
        await options.onEvent({
          taskId: options.context.taskId,
          runId: options.context.runId,
          subscriptionId: options.context.subscriptionId,
          sequence: 1,
          type: 'tool_execution_start',
          occurredAt: Date.now(),
          data: { toolId: 'tool-1', toolName: 'write', input: { path: 'unfinished.txt' } },
        })
        await new Promise<void>(resolve => { release = resolve })
      },
      async abort() { release?.(); release = null },
      async dispose() {},
    }))

    await runtime.executeTask(task.id)
    await waitFor(async () => (await manager.getTask(task.id))?.status === TaskStatus.RUNNING)
    await waitFor(() => ((runtime as unknown as { pendingFileTools: Map<string, unknown> }).pendingFileTools.size === 1))
    await waitFor(() => release !== null)
    await runtime.stopArrangement(task.id, 'user stopped')
    assert.equal((await manager.getTask(task.id))?.status, TaskStatus.PAUSED)
    assert.equal(checkpoints.value?.state.status, 'stopped')
    assert.equal((runtime as unknown as { pendingFileTools: Map<string, unknown> }).pendingFileTools.size, 0)
    await assert.rejects(() => arrangementRetryApi(runtime).retryTask(task.id, { conversation: false, nodeId: 'node-a' }))
  })
})
