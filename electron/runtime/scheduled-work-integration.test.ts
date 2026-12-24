import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { tmpdir } from 'node:os'
import { TaskManager } from './task-manager'
import { TaskRuntime } from './task-runtime'
import { TaskRunStore } from '../data/task-run-store'
import { WorkPlanStore } from '../data/work-plan-store'
import { TaskMetadataStore } from '../data/task-metadata-store'
import { ArrangementCheckpointStore } from '../data/arrangement-checkpoint-store'
import { ScheduledTaskStore } from '../data/scheduled-task-store'
import { AttachmentStore } from '../data/attachment-store'
import { ScopePath } from '../data/scope-path'
import { AttachmentService } from '../service/attachment-service'
import { ScheduledWorkSource } from '../service/scheduled-work-source'
import { ScheduledTaskRunner } from '../service/scheduled-task-runner'
import { ScheduledTaskService } from '../service/scheduled-task-service'
import { ScheduledOperations } from '../service/scheduled-operations'
import { effectivePermissionPolicy, type WorkPlan } from '../domain/arrangement-plan'
import { AppError } from '../errors/app-error'
import { WECHAT_SEND_TOOL } from '../../src/shared/wechat-connector'
import { bindScheduledScriptBackends } from './conversation-script-runtime'
import { runScheduledNativeFixture } from './scheduled-native-fixture'
import type { PiTaskWorkerContext } from '../pi/sdk/pi-task-worker'

test('native scheduled scripts require a matching host grant and expire with the node', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'csep-schedule-native-')))
  const data = join(root, 'data'), runs = new TaskRunStore(data), tasks = new TaskManager(data, null, undefined, runs)
  const workPlans = new WorkPlanStore(data)
  const scope = { memberId: 'm', enterpriseId: 'e' }
  const origin = { definitionId: 'a'.repeat(64), occurrenceId: 'b'.repeat(64) }
  const employee = { subscriptionId: 'sub', modelId: 'model', gatewayUrl: 'http://gateway.invalid' }
  const cases = ['unmarked', 'other-task', 'other-revision', 'other-owner', 'paths', 'local-only', 'allowed', 'python', 'powershell', 'full-local', 'unconfirmed-full-local', 'reap-unknown'] as const
  const grants = await Promise.all(cases.map(async (name, index) => {
    const workspace = join(root, name)
    await mkdir(workspace)
    return { name, workspace, planHash: `${origin.occurrenceId}:${index + 1}` }
  }))
  await tasks.initialize(); await tasks.setCurrentUser(scope.memberId, scope.enterpriseId)
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const grant of grants) {
    const task = await tasks.createTask('Synthetic report', 'Build report', grant.workspace, 'sub', { id: `test-${grant.name}`, origin })
    const fullLocal = grant.name === 'full-local' || grant.name === 'unconfirmed-full-local'
    const explicitlyGranted = grant.name === 'full-local'
    await workPlans.save(scope, { id: task.id, schemaVersion: 2, owner: scope, sourceDraftId: 'draft', sourceDraftRevision: 1,
      title: task.title, goal: task.prompt, mode: 'auto', conversation: null, confirmedInputs: [], createdAt: 1,
      planHash: grant.planHash, workspace: { mode: 'shared', path: grant.workspace },
      scheduledOrigin: { ...origin, ...(grant.name === 'local-only' ? { localOnly: true } : {}), ...(explicitlyGranted ? { fullFileAccess: true as const } : {}) },
      nodes: [{ id: 'node', subscriptionId: 'sub', modelId: 'model', title: 'Report', objective: 'Report', instruction: 'Create report',
        expectedOutput: 'File', dependsOn: [], skillIds: [], deliverables: [{ id: 'report', name: 'Report', format: 'md', path: 'report.md',
          contentOutline: ['Result'], acceptanceCriteria: ['Result'] }] }],
      permissions: { ...effectivePermissionPolicy({ preset: fullLocal ? 'full-local' : 'workspace-edit' }), deniedPaths: grant.name === 'paths' ? ['private'] : [] } })
    let context: PiTaskWorkerContext | undefined
    const engines: string[] = []
    const backends = bindScheduledScriptBackends(tasks, async (engine, _code, layout, _assert, _signal, access) => {
      engines.push(engine)
      assert.equal(access, explicitlyGranted ? 'full-local' : 'staged')
      if (grant.name === 'reap-unknown') return { state: 'reap-unknown', error: new Error('Fixture could not confirm stop') }
      await writeFile(join(layout.outputs, 'result.txt'), engine)
      return { state: 'reaped', execution: { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false } }
    })
    const runtime = new TaskRuntime({ taskManager: tasks, taskRunStore: runs, workPlanStore: workPlans,
      getRefreshToken: () => 'test-only', onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() {}, resolveEmployee: () => employee,
      authorizeScheduledEmployee: async () => employee,
      scheduledScriptBackends: grant.name === 'python' ? { python: backends.python }
        : grant.name === 'powershell' ? { powershell: backends.powershell } : backends,
      conversationPythonBackend: () => assert.fail('Scheduled work must not use the interactive script backend'),
      conversationPowerShellBackend: () => assert.fail('Scheduled work must not use the interactive script backend'),
      createWorker: options => ({ async run() {
        context = options.context
        if (grant.name === 'python' || grant.name === 'powershell') {
          assert.ok(context.scriptLifetime)
          assert.equal(Boolean(context.executePowerShell), grant.name === 'powershell')
          assert.equal(Boolean(context.executePython), grant.name === 'python')
          const execute = context.executePython ?? context.executePowerShell
          assert.ok(execute)
          await execute('', 'fixture', undefined, { visitOutputs: async out => assert.equal(await readFile(join(out, 'result.txt'), 'utf8'), grant.name) })
        } else if (grant.name === 'allowed' || grant.name === 'full-local' || grant.name === 'reap-unknown') {
          assert.ok(context.executePython && context.executePowerShell && context.scriptLifetime)
          if (grant.name === 'reap-unknown') {
            const collect = async () => assert.fail('A process with unknown exit status collected outputs')
            await assert.rejects(context.executePython('', 'fixture', undefined, { visitOutputs: collect }), /Fixture could not confirm stop/)
            await assert.rejects(context.executePowerShell('', 'fixture'), /Could not confirm/)
          } else {
            for (const [engine, execute] of [['python', context.executePython], ['powershell', context.executePowerShell]] as const) {
              await execute('', 'fixture', undefined, { visitOutputs: async out => assert.equal(await readFile(join(out, 'result.txt'), 'utf8'), engine) })
            }
          }
        } else {
          assert.equal(context.executePython, undefined)
          assert.equal(context.executePowerShell, undefined)
          assert.equal(context.scriptLifetime, undefined)
          if (grant.name === 'local-only') assert.equal(context.disablePython, true)
        }
        await writeFile(join(grant.workspace, 'report.md'), 'Synthetic result')
        await options.onResponseSettled?.({ text: JSON.stringify({ nodeId: 'node', summary: 'Ready', finalDeliverables: [{ id: 'report', path: 'report.md' }] }), stopReason: 'stop' })
      }, async abort() {}, async dispose() {} }),
    })
    try {
      await runtime.executeTask(task.id, { beforeAdmission() {}, scheduledNativeAdmission: grant.name === 'unmarked' || grant.name === 'unconfirmed-full-local' ? undefined : {
        owner: grant.name === 'other-owner' ? { ...scope, memberId: 'other' } : scope,
        planHash: grant.name === 'other-revision' ? `${origin.occurrenceId}:99` : grant.planHash,
        taskId: grant.name === 'other-task' ? 'unrelated' : task.id,
      } })
      const deadline = Date.now() + 10_000
      while ((await tasks.getTask(task.id))?.activeRunId && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 15))
      const settled = await tasks.getTask(task.id)
      assert.equal(settled?.activeRunId, null)
      assert.equal(settled?.status, grant.name === 'reap-unknown' ? 'paused' : 'completed', settled?.error ?? grant.name)
      assert.deepEqual(engines, grant.name === 'allowed' || grant.name === 'full-local' ? ['python', 'powershell']
        : grant.name === 'python' || grant.name === 'powershell' ? [grant.name] : grant.name === 'reap-unknown' ? ['python'] : [])
      if (grant.name === 'allowed' || grant.name === 'full-local') {
        assert.ok(context?.scriptLifetime?.signal.aborted)
        await assert.rejects(context!.executePython!('', 'fixture'))
      }
    } finally { await runtime.stopAll() }
  }
})

test('scheduled staging rechecks the live budget and never retries an expired launch', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sched-budget-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  let remaining = 31_000, calls = 0, unknown = 0, next = 0
  const { python } = bindScheduledScriptBackends({ async allocateActiveScriptStaging() {
    return { root: join(root, String(++next)), assertActive() {} }
  } }, async (_engine, _code, _layout, _assert, _signal, _access, timeout, _lifecycle, budget) => {
    calls++
    assert.equal(timeout, 1000)
    remaining = 30_000
    assert.equal(budget?.(), remaining)
    return { state: 'not-started', error: new Error('expired during preparation') }
  })
  const run = python({ assertCurrent() {}, signal: new AbortController().signal, remainingScheduledTime: () => remaining,
    onReapUnknown() { unknown++ }, policy: { workspaceDir: root, allowedPaths: [], deniedPaths: [], allowedTools: ['read', 'write'],
      approvalMode: 'auto-approve', commandPolicy: 'disabled', fileAccess: 'workspace', unattended: true,
      preset: 'workspace-edit', scheduledPermissionPreset: 'workspace-edit' } })!
  await assert.rejects(run('', 'pass', undefined, { timeoutMs: 60_000 }), /expired during preparation/)
  await assert.rejects(run('', 'pass'), /剩余时间不足/)
  assert.equal(calls, 1)
  assert.equal(unknown, 0)
})

async function scheduledWindowsFixture(fixture: string | undefined) {
  if (!fixture) return undefined
  assert.ok(isAbsolute(fixture) && process.platform === 'win32' && process.arch === 'x64')
  return { packaged: true, resourcesPath: join(fixture, 'resources'),
    imagePins: JSON.parse(await readFile(process.env.CSEP_TEST_WINDOWS_SCRIPT_PINS ?? join(fixture, 'native-chat-sandbox.images.json'), 'utf8')) as unknown }
}

test('a one-time scheduled occurrence supplies the exact host grant and is not dispatched twice', async t => {
  const fixture = process.env.CSEP_TEST_SCHEDULED_NATIVE_FIXTURE
  const longScripts = fixture ? process.env.CSEP_TEST_LONG_SCRIPTS : undefined
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sched-')))
  if (!fixture) t.after(() => rm(root, { recursive: true, force: true }))
  if (fixture) {
    t.diagnostic('Using the real Windows broker and interpreters from a pinned fixture.')
    t.diagnostic(`Fixture data and evidence: ${root}`)
    if (longScripts) t.diagnostic(`Running ${longScripts === 'python' ? 'Python' : 'both interpreters'} through the Windows broker for 125 seconds each.`)
  }
  await runScheduledNativeFixture(root, await scheduledWindowsFixture(fixture),
    undefined, { scriptDelayMs: longScripts ? 125_000 : 0, onlyEngine: longScripts === 'python' ? 'python' : undefined })
})

test('a scheduled Python script registers and publishes its XLSX output once', async t => {
  // Keep the nested staging paths within the Windows broker's path budget.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sx-')))
  const fixture = await scheduledWindowsFixture(process.env.CSEP_TEST_SCHEDULED_NATIVE_FIXTURE)
  if (!fixture) t.after(() => rm(root, { recursive: true, force: true }))
  else t.diagnostic(`Windows broker XLSX evidence: ${root}`)
  const receipt = await runScheduledNativeFixture(join(root, 'new'), fixture, 'windows-v1', { xlsx: true, onlyEngine: 'python' })
  assert.equal(receipt.published, 'report.xlsx')
})

test('a macOS direct schedule supplies the occurrence grant and publishes once across recovery', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'csep-mac-direct-occurrence-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await runScheduledNativeFixture(root, undefined, 'mac-direct-v1')
})

test('a macOS staged schedule supplies the exact host grant and publishes once', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'csep-mac-native-occurrence-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await runScheduledNativeFixture(root, undefined, 'mac-staged-v1')
})

for (const onlyEngine of ['python', 'powershell'] as const) test(`a macOS schedule with only ${onlyEngine} publishes once across recovery`, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'csep-mac-single-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const receipt = await runScheduledNativeFixture(root, undefined, 'mac-staged-v1', { onlyEngine })
  assert.deepEqual(receipt.engines, [onlyEngine])
  assert.equal(receipt.attempts, 1)
})

for (const mode of ['single', 'multi', 'scheduled-file', 'missing-wechat', 'text-only', 'unclassified'] as const) test(mode === 'text-only'
  ? 'an imported text-only plan completes successive occurrences from accepted summaries'
  : mode === 'unclassified' ? 'a finished fileless plan needs no external operation evidence'
    : `${mode} work completes independently of WeChat receipts`, async t => {
  const fileless = mode === 'text-only' || mode === 'unclassified'
  const root = await mkdtemp(join(tmpdir(), 'sep-work-schedule-integration-'))
  const data = join(root, 'app-data'), workspace = join(root, 'workspace')
  await mkdir(workspace)
  const scope = { memberId: 'm', enterpriseId: 'e' }
  const runs = new TaskRunStore(data), tasks = new TaskManager(data, null, undefined, runs)
  const workPlans = new WorkPlanStore(data), metadata = new TaskMetadataStore(data), checkpoints = new ArrangementCheckpointStore(data)
  const storage = new ScheduledTaskStore(data), attachments = new AttachmentStore(data)
  const source = new ScheduledWorkSource({ workPlans, metadata, tasks, storage, attachments: new AttachmentService(attachments) })
  let now = 1000, executions = 0, authorized = true
  const deliveries: string[] = []
  const employee = { subscriptionId: 'sub', modelId: 'model', gatewayUrl: 'http://gateway.invalid', additionalSkillPaths: ['current-skill'] }
  const authorize = async (subscriptionId: string, modelId = 'model') => ({ ...employee, subscriptionId, modelId })
  const authorizeModel = async () => {
    if (!authorized) throw new AppError('EMPLOYEE_UNAVAILABLE')
    return { subscriptionId: 'sub' }
  }
  const runtime = new TaskRuntime({ taskManager: tasks, taskRunStore: runs, workPlanStore: workPlans, arrangementCheckpointStore: checkpoints,
    getRefreshToken: () => 'test-only', onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() {}, resolveEmployee: () => employee,
    authorizeScheduledEmployee: authorize, authorizeEmployee: authorize,
    authorizeScheduledModel: (modelId, subscriptionId) => authorize(subscriptionId, modelId),
    scheduledOperations: new ScheduledOperations(storage, () => tasks.getCurrentUserScope()),
    wechatOutbound: (owner, signal) => ({
      async sendText(body) { assert.deepEqual(owner, scope); deliveries.push(body); return true },
      async send(load, toolSignal) { assert.ok(toolSignal ?? signal); deliveries.push((await load((toolSignal ?? signal)!)).name); return true },
    }),
    createWorker: options => ({ async run() {
      executions++
      assert.deepEqual(options.context.additionalSkillPaths, ['current-skill'])
      const reviewer = options.context.subscriptionId === 'reviewer'
      const nodeId = mode === 'scheduled-file' ? 'employee-work' : reviewer ? 'reviewer' : 'writer'
      if (fileless) {
        assert.equal(await options.onResponseSettled?.({ text: JSON.stringify({ nodeId, summary: 'The supplied note says the office opens at nine.', finalDeliverables: [] }), stopReason: 'stop' }), undefined)
        return
      }
      const fileId = reviewer ? 'review' : 'report', path = mode === 'scheduled-file' ? '测试.md' : `${fileId}.md`
      await writeFile(join(options.context.workspaceDir, path), mode === 'scheduled-file' ? '测试' : 'Findings from copied plan')
      const send = options.context.sendWechat
      assert.ok(send)
      if (mode === 'single') {
        assert.deepEqual(await send({ text: 'summary' }), { sent: true })
        assert.deepEqual(await send({ path }), { sent: true })
      } else if (mode === 'scheduled-file') {
        assert.deepEqual(await send({ path }), { sent: true })
      } else if (mode === 'multi') {
        await assert.rejects(send({ text: 'unauthorized' }), /没有匹配的微信投递授权/)
        await assert.rejects(send({ path }), /微信只能发送本节点已授权的交付文件/)
      }
      const correction = await options.onResponseSettled?.({ text: JSON.stringify({ nodeId, summary: 'Ready', finalDeliverables: [{ id: fileId, path }] }), stopReason: 'stop' })
      assert.equal(correction, undefined)
    }, async abort() {}, async dispose() {} }) })
  const runner = new ScheduledTaskRunner({ scope: { currentScope: () => tasks.getCurrentUserScope() }, tasks, workPlans, metadata, checkpoints, runs, storage, source,
    authorize: async subscriptionId => authorized || (mode === 'multi' && subscriptionId === 'sub') ? employee : null, authorizeModel, execution: async () => runtime })
  const service = new ScheduledTaskService({ repository: storage, scope: { currentScope: () => tasks.getCurrentUserScope() }, source, now: () => now,
    employee: async () => employee, authorizeModel, planner: async () => {
      assert.equal(mode, 'scheduled-file')
      return { status: 'ready', objective: '测试', instruction: '生成 Markdown 后通过微信发送', expectedOutput: '一份文件',
        deliverables: [{ id: 'report', name: '测试', format: 'md', path: '测试.md', contentOutline: ['测试'], acceptanceCriteria: ['正文仅为测试'] }] }
    }, runner })
  t.after(async () => { service.stop(); await runtime.stopAll(); await rm(root, { recursive: true, force: true }) })
  await tasks.initialize(); await tasks.setCurrentUser(scope.memberId, scope.enterpriseId)
  const task = await tasks.createTask('Source report', fileless ? 'Summarize this note without a file: The office opens at nine.'
    : mode === 'multi' ? 'Produce report' : '每天生成日报，将摘要和文件发送到当前绑定微信。', workspace, 'sub')
  const session = await attachments.begin(scope, { kind: 'draft', draftId: 'draft', expectedRevision: 1 })
  const bytes = Buffer.from('Confirmed source bytes')
  const attachment = await attachments.importBytes(scope, session.sessionId, bytes, 'requirements.txt', 'text/plain')
  const snapshot = await attachments.freeze(scope, task.id, session.sessionId, [attachment])
  const plan: WorkPlan = { id: task.id, schemaVersion: 2, sourceDraftId: 'draft', sourceDraftRevision: 1, owner: scope, mode: 'auto', title: task.title, goal: task.prompt, conversation: null,
    nodes: [{ id: 'writer', subscriptionId: 'sub', modelId: 'model', title: 'Write report', objective: 'Produce a usable report', instruction: 'Write report.md', expectedOutput: 'Report file',
      dependsOn: [], skillIds: ['obsolete-skill'], deliverables: [{ id: 'report', name: 'Report', format: 'md', path: 'report.md', contentOutline: ['Findings'], acceptanceCriteria: ['Contains findings'] }] }],
    workspace: { mode: 'shared', path: workspace }, permissions: { ...effectivePermissionPolicy({ preset: 'workspace-edit' }), commandPolicy: 'disabled', deniedPaths: ['D:/private'] },
    knowledge: { mode: 'none', knowledgeBaseIds: [] }, confirmedInputs: ['Confirmed requirement'], inputSnapshot: snapshot, planHash: 'hash', createdAt: 1 }
  if (mode === 'multi') plan.nodes.push({ ...structuredClone(plan.nodes[0]!), id: 'reviewer', subscriptionId: 'reviewer', title: 'Review report',
    dependsOn: ['writer'], deliverables: [{ id: 'review', name: 'Review', format: 'md', path: 'review.md', contentOutline: ['Review'], acceptanceCriteria: ['Contains review'] }] })
  if (fileless) plan.nodes[0] = { ...plan.nodes[0]!, objective: 'Summarize the supplied note', instruction: 'Summarize the note in text only', expectedOutput: 'Text summary',
    deliverables: [], ...(mode === 'text-only' ? { textResultOnly: true } : {}) }
  await workPlans.save(scope, plan)
  await metadata.save(scope, { version: 1, taskId: task.id, kind: 'arrangement', participantSubscriptionIds: ['sub'], currentSubscriptionId: 'sub', createdAt: 1 })
  const requestId = '11111111-1111-4111-8111-111111111111'
  const definition = await (async () => {
    const timing = { name: 'Scheduled report', scheduledAt: 2000, timezone: 'UTC', recurrence: { frequency: 'daily' as const, interval: 1 } }
    if (mode === 'scheduled-file') {
      const draft = await service.create(requestId, { ...timing, mode: 'general', modelId: 'model', workDir: workspace,
        goal: '生成一份 Markdown 文档（正文为“测试”），然后发送该文件到用户绑定的微信。', permissions: { preset: 'workspace-edit', approvalMode: 'auto-approve' } })
      const planned = await service.plan(draft.id, draft.revision)
      return service.confirm(planned.id, planned.revision)
    }
    const context = await service.workSource(task.id)
    return service.createFromWork({ ...timing, requestId, taskId: task.id, expectedPlanHash: context.planHash })
  })()
  assert.deepEqual(definition.wechatIntent, mode === 'multi' || fileless ? undefined : mode === 'scheduled-file' ? { file: { single: true } } : { text: 'summary', file: {} })
  // Remove the original task's complete storage, including attachments, after capture.
  await rm(new ScopePath(data).taskDir(scope, task.id), { recursive: true, force: true })
  await rm(new ScopePath(data).attachmentTaskDir(scope, task.id), { recursive: true, force: true })
  const directories: string[] = []
  for (let cycle = 0; cycle < 2; cycle++) {
    now = 2000 + cycle * 86400000
    await service.scan()
    const occurrence = (await service.list()).occurrences.at(-1)!
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const current = await tasks.getTask(occurrence.taskId)
      if (current && ['completed', 'failed'].includes(current.status) && !current.activeRunId) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await service.scan(); await service.scan()
    const settled = (await service.list()).occurrences.at(-1)!
    assert.equal(settled.status, 'completed', settled.error?.message)
    assert.equal(settled.error, null)
    assert.equal((await tasks.getTask(occurrence.taskId))?.status, 'completed')
    if (mode === 'missing-wechat') {
      assert.equal((await checkpoints.get(scope, occurrence.taskId))?.state.nodes[0]?.delivery?.finalFiles.length, 1)
      assert.ok(!settled.operations?.some(operation => operation.tool === WECHAT_SEND_TOOL))
    }
    assert.deepEqual(deliveries, Array.from({ length: cycle + 1 }, () => mode === 'single' ? ['summary', 'report.md'] : mode === 'scheduled-file' ? ['测试.md'] : []).flat())
    if (mode === 'scheduled-file') {
      const expectedHash = createHash('sha256').update('测试').digest('hex')
      assert.deepEqual(settled.operations?.filter(item => item.tool === WECHAT_SEND_TOOL).map(item => item.delivery), [
        { action: 'send', target: 'bound-wechat', confirmation: 'submitted', attachmentSha256: expectedHash },
      ])
      const checkpoint = (await checkpoints.get(scope, occurrence.taskId))!
      assert.equal(checkpoint.state.nodes[0]?.delivery?.finalFiles[0]?.sha256, expectedHash)
      directories.push((await workPlans.get(scope, occurrence.taskId))!.workspace.path!)
      continue
    }
    assert.equal(executions, (cycle + 1) * plan.nodes.length)
    const copied = (await workPlans.get(scope, occurrence.taskId))!
    if (fileless) {
      assert.deepEqual(copied.nodes[0]!.deliverables, [])
      assert.equal(copied.nodes[0]!.textResultOnly, mode === 'text-only' ? true : undefined)
      const progress = (await checkpoints.get(scope, occurrence.taskId))?.state.nodes[0]?.delivery
      assert.deepEqual(progress?.finalFiles, [])
      assert.equal(progress?.summary, 'The supplied note says the office opens at nine.')
      assert.ok(progress?.acceptedRunId)
    }
    assert.deepEqual(copied.permissions, plan.permissions)
    assert.deepEqual(copied.confirmedInputs, plan.confirmedInputs)
    assert.deepEqual(copied.knowledge, plan.knowledge)
    assert.deepEqual(copied.nodes[0]!.skillIds, [])
    assert.deepEqual(await attachments.readTask(scope, occurrence.taskId, attachment.attachmentId), bytes)
    assert.notEqual(copied.inputSnapshot!.snapshotId, snapshot.snapshotId)
    directories.push(copied.workspace.path!)
  }
  let expectedExecutionCycles = 2
  if (mode === 'single') {
    await service.resume()
    const sourceRun = (await service.list()).occurrences.at(-1)!
    const currentInputRunId = await service.rerunScheduledRun(sourceRun.id, 'current-folder-rerun', 'current')
    const deadline = Date.now() + 15000
    let currentRun = (await service.list()).occurrences.find(run => run.id === currentInputRunId)!
    while (Date.now() < deadline && !['completed', 'failed'].includes(currentRun.status)) {
      await service.scan()
      currentRun = (await service.list()).occurrences.find(run => run.id === currentInputRunId)!
      if (!['completed', 'failed'].includes(currentRun.status)) await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(currentRun.status, 'completed')
    assert.equal(currentRun.manualRetry?.inputStrategy, 'current')
    assert.equal((await workPlans.get(scope, currentRun.taskId))?.inputSnapshot, undefined)
    expectedExecutionCycles++
  }
  assert.notEqual(directories[0], directories[1])
  await service.recover(); await service.scan()
  assert.equal(executions, expectedExecutionCycles * plan.nodes.length)
  authorized = false; now += 86400000
  await service.scan()
  const blocked = (await service.list()).occurrences.at(-1)!
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.error?.code, 'EMPLOYEE_UNAVAILABLE')
  assert.equal(await tasks.getTask(blocked.taskId), null)
  assert.equal(executions, expectedExecutionCycles * plan.nodes.length)
  assert.equal((await service.list()).definitions[0]!.id, definition.id)
})
