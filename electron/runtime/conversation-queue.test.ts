import * as assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { TaskManager } from './task-manager'
import { TaskRuntime, type TaskRuntimeOptions } from './task-runtime'
import { TaskRunStore } from '../data/task-run-store'
import { projectTaskMessages } from '../data/task-messages'
import { silentTaskMonitor } from '../domain/task-monitor'
import { ConversationQueueStore } from '../data/conversation-queue-store'
import { ConversationQueueService } from '../service/conversation-queue-service'
import { toEnvelope } from '../errors/error-mapper'
import { TaskMetadataStore } from '../data/task-metadata-store'
import { WorkPlanStore } from '../data/work-plan-store'
import { TaskService } from '../service/task-service'
import { ConversationService } from '../service/conversation-service'
import type { EmployeeAuthorizer } from '../service/employee-authorizer'
import { ArrangementDiagnosticStore } from '../data/arrangement-diagnostic-store'
import { ArrangementDiagnosticService } from '../service/arrangement-diagnostic-service'
import { ConversationContextStore } from '../domain/conversation-context'
import { openWechatConversation, openSharedWechatConversation } from '../service/wechat-conversation'
import { captureWechatWorkspace } from '../data/wechat-workspace'
import { createWechatChannel } from '../bootstrap/create-wechat-channel'
import { WechatMediaStore } from '../data/wechat-media-store'
import type { WechatJournal } from '../domain/wechat-inbox'
import type { ScheduledDefinition, ScheduledOccurrence } from '../../src/shared/scheduled-tasks'
import { defaultScheduledPermissions } from '../../src/shared/scheduled-tasks'
import { evaluateToolCall, managedFilePath } from '../../pi-extension/guard'
import { setTimeout as delay } from 'node:timers/promises'
import { effectivePermissionPolicy, type WorkPlan } from '../domain/arrangement-plan'
import { bindConversationScriptBackend } from './conversation-script-runtime'
import { pythonTool, powerShellTool } from '../pi/sdk/pi-coding-agent-adapter'
import { scriptJobDeferred } from './script-job-manager'

async function waitFor(predicate: () => boolean | Promise<boolean>, budgetMs = 6000) {
  const deadline = Date.now() + budgetMs
  while (!await predicate()) {
    if (Date.now() > deadline) assert.fail('queue failed to reach expected state')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

for (const [engine, consent, stopSummary] of [['python', undefined, undefined], ['powershell', undefined, undefined],
  ['python', true, undefined], ['powershell', false, undefined], ['python', undefined, false], ['powershell', undefined, true]] as const) test(`desktop queue hands off one ${engine} script and keeps one result in the original work${
    consent !== undefined ? ` (approval ${consent ? 'granted' : 'denied'})` : stopSummary !== undefined ? ` (summary ${stopSummary ? 'stopped' : 'completed'})` : ''}`, {
  timeout: process.env.SEP_SCRIPT_JOB_SIMULATION_LONG === engine ? 385_000 : 20_000,
}, async t => {
  const long = consent === undefined && stopSummary === undefined && process.env.SEP_SCRIPT_JOB_SIMULATION_LONG === engine
  const root = await mkdtemp(join(await realpath(tmpdir()), 'conversation-job-runtime-'))
  const workspace = join(root, 'workspace'), data = join(root, 'data')
  await mkdir(workspace)
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  const manager = new TaskManager(data), runs = new TaskRunStore(data)
  await manager.initialize()
  await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
  const employee = { subscriptionId: 'employee', modelId: 'model', gatewayUrl: 'http://unused' }
  const task = await manager.createTask('test script work', 'initial request', workspace, employee.subscriptionId)
  const plan: WorkPlan = { id: task.id, owner, schemaVersion: 1, sourceDraftId: 'draft', sourceDraftRevision: 1,
    planHash: 'hash', createdAt: Date.now(), mode: 'conversation', title: task.title, goal: task.prompt, confirmedInputs: [], nodes: [],
    workspace: { mode: 'shared', path: null }, permissions: effectivePermissionPolicy({ preset: consent === undefined ? 'workspace-edit' : 'read-only' }),
    conversation: { participants: [{ subscriptionId: employee.subscriptionId, modelId: employee.modelId }], activeSubscriptionId: employee.subscriptionId },
  }
  const launched = scriptJobDeferred<void>(), release = scriptJobDeferred<void>(), nextTurn = scriptJobDeferred<void>()
  const summaryStarted = scriptJobDeferred<void>(), abortSummary = scriptJobDeferred<void>()
  const approval = scriptJobDeferred<import('../../src/shared/types').ToolAuthorizationRequest>()
  let executions = 0, summaries = 0
  let receipt: unknown
  const broker = bindConversationScriptBackend(manager, async (actual, _code, layout, assertActive, signal, access, deadline, lifecycle) => {
    executions++
    assert.equal(actual, engine)
    assert.equal(access, 'staged')
    assert.equal(deadline, 420_000)
    assert.ok(lifecycle)
    lifecycle.started()
    launched.resolve()
    if (long) await delay(365_000, undefined, { signal })
    else await release.promise
    assertActive()
    signal?.throwIfAborted()
    await writeFile(join(layout.outputs, 'result.txt'), 'one registered result')
    lifecycle.exited()
    return { state: 'reaped', execution: { status: 'finished', exitCode: 0, stdout: 'report ready', stderr: '', truncated: false } }
  }, engine, true)
  const runtime: TaskRuntime = new TaskRuntime({ taskManager: manager, taskRunStore: runs, userDataDir: data, enableScriptJobs: true,
    getTaskWorkspaceRoot: () => workspace, workPlanStore: { get: async () => plan, save: async () => {} },
    resolveEmployee: () => employee, authorizeEmployee: async () => employee, getRefreshToken: () => 'fixture',
    onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest(request) { approval.resolve(request) },
    onConversationSettled: (id, runId) => queue.settled(id, runId),
    admitScriptSummary: (id, start) => queue.admitScriptSummary(id, start),
    ...(engine === 'python' ? { conversationPythonBackend: broker } : { conversationPowerShellBackend: broker }),
    createWorker: options => ({ async run() {
      const ctx = options.context
      if (ctx.scriptSummary) {
        summaries++
        assert.equal(ctx.disableTools, true)
        assert.equal(ctx.disableSkills, true)
        summaryStarted.resolve()
        if (stopSummary) await abortSummary.promise
        return
      }
      if (ctx.runId === 'follow-up') { nextTurn.resolve(); return }
      await mkdir(ctx.sessionDir, { recursive: true })
      const file = join(ctx.sessionDir, 'session.jsonl')
      await writeFile(file, '{}\n')
      await options.onSessionCreated?.({ sessionId: 'shared', sessionFile: file })
      assert.ok(ctx.scriptJobs)
      const config = { ...ctx, getAccessToken: async () => 'fixture', authorizeTool: async () => true }
      const tool = engine === 'python' ? pythonTool(config, 'unused', ctx.executePython!) : powerShellTool(config, ctx.executePowerShell!)
      receipt = await tool.execute('one-call', { code: 'fixture', purpose: 'Test managed delivery', timeoutMs: 420_000,
        output: { name: 'result.txt', path: 'result.txt' }, summarize_after: true }, undefined, undefined, {} as never)
    }, async abort() { if (options.context.scriptSummary) abortSummary.resolve() }, async dispose() {} }),
  })
  const queue: ConversationQueueService = new ConversationQueueService({ scope: { currentScope: () => manager.getCurrentUserScope() },
    store: new ConversationQueueStore(data), getTask: id => manager.getTask(id), isBusy: id => runtime.hasConversationRun(id),
    start: (id, entry, signal) => runtime.continueConversation(id, entry.prompt, { runId: entry.runId, signal }),
    retry: (id, signal) => runtime.retryTask(id, { conversation: true, signal }),
  })
  t.after(async () => {
    release.resolve()
    abortSummary.resolve()
    await runtime.stopAll()
    const checked = await realpath(root)
    assert.equal(checked, root)
    await rm(checked, { recursive: true, force: true })
  })
  await runtime.executeTask(task.id, { conversation: true })
  await Promise.race([launched.promise, delay(5000, undefined, { ref: false }).then(() => assert.fail('synthetic interpreter did not start'))])
  const [initial] = await runtime.scriptJobView()
  assert.equal(initial.state, 'running')
  if (!long) assert.equal(await runtime.controlScriptJob(task.id, initial.jobId, 'promote'), true)
  await waitFor(() => !runtime.hasConversationRun(task.id), long ? 135_000 : undefined)
  assert.match(JSON.stringify(receipt), new RegExp(initial.jobId, 'u'))
  const [handedOff] = await runtime.scriptJobView()
  assert.equal(handedOff.background, true)
  if (long) assert.ok(handedOff.handedOffAt! - handedOff.startedAt! >= 120_000)
  const pendingApproval = consent === undefined ? undefined : await (async () => {
    release.resolve()
    const request = await approval.promise
    assert.equal(request.toolName, 'file_edit_once')
    assert.equal(request.runId, initial.runId)
    assert.deepEqual((await manager.getTask(task.id))?.files, [])
    return request
  })()
  if (stopSummary === undefined) {
    await queue.enqueue(task.id, { id: 'follow-up', prompt: 'new goal' }, async () => ({}))
    await nextTurn.promise
    await waitFor(() => !runtime.hasConversationRun(task.id))
  }
  assert.equal(executions, 1)
  assert.equal((await runtime.scriptJobView())[0]?.endedAt, undefined)
  if (pendingApproval) assert.equal(runtime.respondToApproval({ requestId: pendingApproval.requestId, approved: consent! }), true)
  release.resolve()
  if (stopSummary) {
    await summaryStarted.promise
    assert.equal(await runtime.controlScriptJob(task.id, initial.jobId, 'stop'), true)
    await abortSummary.promise
    await waitFor(() => !runtime.hasConversationRun(task.id))
  }
  if (consent === false) {
    await waitFor(async () => (await runtime.scriptJobView())[0]?.endedAt !== undefined)
    assert.equal((await runtime.scriptJobView())[0]?.delivery, 'failed')
    assert.deepEqual((await manager.getTask(task.id))?.files, [])
    assert.equal(summaries, 0)
    assert.equal(executions, 1)
    return
  }
  const expectedSummary = stopSummary === undefined ? 'needs-review' : stopSummary ? 'cancelled' : 'done'
  await waitFor(async () => (await runtime.scriptJobView())[0]?.continuation === expectedSummary, long ? 260_000 : undefined)
  assert.equal(summaries, stopSummary === undefined ? 0 : 1)
  assert.equal(executions, 1)
  const final = (await runtime.scriptJobView())[0]
  assert.equal(final.state, 'finished')
  assert.equal(final.delivery, 'saved')
  const stored = await manager.getTask(task.id)
  assert.equal(stored?.status, 'completed')
  assert.equal(stored?.files.length, 1)
  const file = stored!.files[0]
  const rel = relative(workspace, file)
  assert.ok(rel && !isAbsolute(rel) && rel.split(sep)[0] !== '..')
  assert.equal(basename(file), 'result.txt')
  assert.equal(await readFile(file, 'utf8'), 'one registered result')
  assert.deepEqual(stored?.conversationFileDeliveries, [{ runId: initial.runId, fileIndexes: [0] }])
})

for (const [engine, scenario] of [['python', 'combine'], ['powershell', 'combine'], ['python', 'cancel-pending'],
  ['python', 'cancel-active'], ['python', 'cancel-all'], ['python', 'target-changed']] as const) test(`desktop queue combines ${engine} results (${scenario})`, { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'conversation-results-'))
  const workspace = join(root, 'workspace'), data = join(root, 'data')
  await mkdir(workspace)
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  const manager = new TaskManager(data), runs = new TaskRunStore(data)
  await manager.initialize()
  await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
  const employee = { subscriptionId: 'employee', modelId: 'model', gatewayUrl: 'http://unused' }
  const task = await manager.createTask('combine ready results', 'source goal', workspace, employee.subscriptionId)
  const plan: WorkPlan = { id: task.id, owner, schemaVersion: 1, sourceDraftId: 'draft', sourceDraftRevision: 1,
    planHash: 'hash', createdAt: Date.now(), mode: 'conversation', title: task.title, goal: task.prompt, confirmedInputs: [], nodes: [],
    workspace: { mode: 'shared', path: null }, permissions: effectivePermissionPolicy({ preset: 'workspace-edit' }),
    conversation: { participants: [{ subscriptionId: employee.subscriptionId, modelId: employee.modelId }], activeSubscriptionId: employee.subscriptionId },
  }
  const scriptGates = [scriptJobDeferred<void>(), scriptJobDeferred<void>()]
  const workerReady = scriptJobDeferred<void>(), sourceFinish = scriptJobDeferred<void>(), summaryFinish = scriptJobDeferred<void>()
  let executions = 0, summaries = 0, summaryAborts = 0
  const prompts: string[] = []
  const monitorQueued: Parameters<typeof silentTaskMonitor.taskQueued>[0][] = []
  const monitorInput: Parameters<typeof silentTaskMonitor.taskInput>[0][] = []
  const broker = bindConversationScriptBackend(manager, async (_engine, _code, _layout, assertActive, signal, _access, _deadline, lifecycle) => {
    const index = executions++
    lifecycle!.started()
    await scriptGates[index]!.promise
    assertActive()
    signal?.throwIfAborted()
    lifecycle!.exited()
    return { state: 'reaped', execution: { status: 'finished', exitCode: 0, stdout: `result-${index}`, stderr: '', truncated: false } }
  }, engine, true)
  const runtime: TaskRuntime = new TaskRuntime({ taskManager: manager, taskRunStore: runs, userDataDir: data, enableScriptJobs: true,
    getTaskWorkspaceRoot: () => workspace, workPlanStore: { get: async () => plan, save: async () => {} },
    resolveEmployee: () => employee, authorizeEmployee: async () => employee, getRefreshToken: () => 'fixture',
    onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() {},
    onConversationSettled: (id, runId) => queue.settled(id, runId),
    admitScriptSummary: (id, start) => queue.admitScriptSummary(id, start),
    monitor: { ...silentTaskMonitor, async taskQueued(input) { monitorQueued.push(input) }, async taskInput(input) { monitorInput.push(input) } },
    ...(engine === 'python' ? { conversationPythonBackend: broker } : { conversationPowerShellBackend: broker }),
    createWorker: options => ({ async run(prompt) {
      const ctx = options.context
      if (ctx.scriptSummary) {
        summaries++
        prompts.push(prompt)
        assert.equal(ctx.disableTools, true)
        assert.equal(ctx.disableSkills, true)
        if (scenario === 'cancel-active' || scenario === 'cancel-all') await summaryFinish.promise
        else await options.onEvent({ taskId: task.id, runId: ctx.runId, subscriptionId: ctx.subscriptionId,
          type: 'text_delta', sequence: 1, occurredAt: Date.now(), data: { text: 'Script results summarized.' } })
        return
      }
      if (ctx.runId === 'changed-goal') return
      await mkdir(ctx.sessionDir, { recursive: true })
      const file = join(ctx.sessionDir, 'session.jsonl')
      await writeFile(file, '{}\n')
      await options.onSessionCreated?.({ sessionId: 'shared', sessionFile: file })
      const config = { ...ctx, getAccessToken: async () => 'fixture', authorizeTool: async () => true }
      const tool = engine === 'python' ? pythonTool(config, 'unused', ctx.executePython!) : powerShellTool(config, ctx.executePowerShell!)
      for (let index = 0; index < 2; index++) await tool.execute(`call-${index}`, {
        code: 'fixture', purpose: `result-${index}`, run_in_background: true, summarize_after: true,
      }, undefined, undefined, {} as never)
      workerReady.resolve()
      await sourceFinish.promise
    }, async abort() { if (options.context.scriptSummary) { summaryAborts++; summaryFinish.resolve() } }, async dispose() {} }),
  })
  const queue = new ConversationQueueService({ scope: { currentScope: () => manager.getCurrentUserScope() },
    store: new ConversationQueueStore(data), getTask: id => manager.getTask(id), isBusy: id => runtime.hasConversationRun(id),
    start: (id, entry, signal) => runtime.continueConversation(id, entry.prompt, { runId: entry.runId, signal }),
    retry: (id, signal) => runtime.retryTask(id, { conversation: true, signal }),
  })
  t.after(async () => {
    for (const gate of scriptGates) gate.resolve()
    sourceFinish.resolve()
    summaryFinish.resolve()
    await runtime.stopAll()
    assert.equal(await realpath(root), root)
    await rm(root, { recursive: true, force: true })
  })
  await runtime.executeTask(task.id, { conversation: true })
  await workerReady.promise
  await waitFor(() => executions === 2)
  const initial = await runtime.scriptJobView()
  assert.equal(initial.length, 2)
  const first = initial.find(job => job.purpose === 'result-0')!
  if (scenario === 'target-changed') {
    sourceFinish.resolve()
    await waitFor(() => !runtime.hasConversationRun(task.id))
    await queue.enqueue(task.id, { id: 'changed-goal', prompt: 'replace source goal' }, async () => ({}))
    await waitFor(() => !runtime.hasConversationRun(task.id))
  }
  for (const gate of scriptGates) gate.resolve()
  await waitFor(async () => (await runtime.scriptJobView()).every(job => job.continuation === 'processing' || job.continuation === 'needs-review'))
  assert.equal(summaries, 0)
  if (scenario === 'cancel-pending') assert.equal(await runtime.controlScriptJob(task.id, first.jobId, 'stop'), true)
  sourceFinish.resolve()
  if (scenario === 'target-changed') {
    await waitFor(async () => (await runtime.scriptJobView()).every(job => job.continuation === 'needs-review'))
    assert.equal(summaries, 0)
    return
  }
  if (scenario === 'cancel-active' || scenario === 'cancel-all') {
    await waitFor(() => summaries === 1)
    assert.equal(await runtime.controlScriptJob(task.id, first.jobId, 'stop'), true)
    await waitFor(() => summaryAborts === 1)
    if (scenario === 'cancel-all') {
      assert.equal(await runtime.controlScriptJob(task.id, initial.find(job => job.jobId !== first.jobId)!.jobId, 'stop'), true)
    }
    summaryFinish.resolve()
  }
  await waitFor(async () => (await runtime.scriptJobView()).every(job => ['done', 'cancelled', ...(scenario === 'cancel-active' ? ['needs-review'] : [])].includes(job.continuation ?? '')))
  assert.equal(summaries, 1)
  assert.equal(executions, 2)
  const results = JSON.parse(prompts[0]!.slice(prompts[0]!.indexOf('{'))).results as { jobId: string; result: string }[]
  assert.equal(results.length, scenario === 'cancel-pending' ? 1 : 2)
  const final = await runtime.scriptJobView()
  assert.ok(final.every(job => job.state === 'finished'))
  assert.equal(final.find(job => job.jobId === first.jobId)?.continuation, scenario.startsWith('cancel') ? 'cancelled' : 'done')
  assert.equal(final.find(job => job.jobId !== first.jobId)?.continuation,
    scenario === 'cancel-all' ? 'cancelled' : scenario === 'cancel-active' ? 'needs-review' : 'done')
  if (scenario === 'combine') {
    assert.deepEqual(results.map(({ result }) => result).sort(), ['result-0', 'result-1'])
    const reopened = new TaskRunStore(data)
    const summary = (await reopened.list(owner, task.id)).find(run => run.inputKind === 'script-summary')!
    assert.ok(summary)
    assert.equal(summary.prompt, undefined)
    const messages = await projectTaskMessages({ listRuns: id => reopened.list(owner, id),
      getTimeline: (id, runId) => reopened.events.getTimeline(owner, id, runId) }, task.id, task.prompt)
    assert.deepEqual(messages.map(message => [message.role, message.content]), [['user', task.prompt], ['assistant', 'Script results summarized.']])
    const summaryMonitor = monitorQueued.find(input => input.runId === summary.id)
    assert.ok(summaryMonitor)
    assert.equal(summaryMonitor.prompt, '')
    assert.ok(!monitorInput.some(input => input.runId === summary.id))
  }
})

test('WeChat uses its own queue, persists only settled text, and cannot become a normal task', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-runtime-'))
  const manager = new TaskManager(root), runs = new TaskRunStore(root), queueStore = new ConversationQueueStore(root)
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }, taskId = 'wechat-task', bindingId = 'binding-a'
  await manager.initialize(); await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
  const scope = { currentScope: () => manager.getCurrentUserScope() }
  let handle: Awaited<ReturnType<typeof openWechatConversation>> | undefined
  let channelHandle: Awaited<ReturnType<typeof createWechatChannel>> | undefined
  const workerCalls: string[] = []
  const workerModels: string[] = []
  const images: unknown[] = []
  const grant = { subscriptionId: 'grant', modelId: 'model', gatewayUrl: 'http://unused', systemPrompt: 'do not inherit', vision: true }
  const authorizeModel = async (modelId: string) => modelId === grant.modelId ? grant
    : modelId === 'new-model' ? { ...grant, subscriptionId: 'new-grant', modelId } : null
  const runtime = new TaskRuntime({ taskManager: manager, taskRunStore: runs,
    resolveEmployee: () => null, authorizeModel,
    getRefreshToken: () => 'fixture', onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() {},
    onConversationSettled: async (_id, runId) => (channelHandle ?? handle)?.settled(runId),
    createWorker: options => ({ async run(text) {
      workerCalls.push(text)
      workerModels.push(options.context.modelId)
      images.push(options.context.inputImages)
      assert.equal(options.context.isolatedTextOnly, true)
      assert.equal(options.context.disableTools, true)
      assert.equal(options.context.disableSkills, true)
      assert.equal(options.context.resolveConnectorBinding, undefined)
      assert.equal(options.context.resumeSessionFile, undefined)
      assert.equal(options.sessionAdapter, undefined)
      assert.notEqual(options.context.systemPrompt, grant.systemPrompt)
      await options.onEvent({ taskId, runId: options.context.runId, subscriptionId: options.context.subscriptionId, type: 'text_delta', sequence: 1, occurredAt: 1, data: { text: 'not settled' } })
      await options.onResponseSettled?.({ text: `reply: ${text}`, stopReason: text === 'truncated' ? 'length' : 'stop' })
    }, async abort() {}, async dispose() {} }),
  })
  let bound = true
  const signal = new AbortController().signal
  const key = (id: string) => ({ owner, taskId, bindingId, runId: `wechat-${id.repeat(64)}` })
  try {
    const media = new WechatMediaStore(root)
    handle = await openWechatConversation({ owner, scope, taskId, bindingId, modelId: 'model', subscriptionId: 'grant',
      isCurrent: () => bound, tasks: manager, runs, queueStore, media, execution: async () => runtime, isBusy: id => runtime.hasConversationRun(id) })
    const task = await manager.getTask(taskId)
    assert.equal(task?.workDir, null)
    assert.deepEqual(task?.wechatOrigin, { bindingId, modelId: 'model' })
    await assert.rejects(runtime.executeTask(taskId, { conversation: true }))
    await assert.rejects(runtime.retryTask(taskId, { conversation: true }))
    await assert.rejects(runtime.continueConversation(taskId, 'ordinary follow-up'))
    await assert.rejects(runtime.switchConversationEmployee(taskId, 'grant'))
    await assert.rejects(manager.admitTask(taskId, key('e').runId))
    await assert.rejects(runtime.startWechatConversation({ ...key('e'), bindingId: 'stale', text: 'stale', receivedAt: 1, signal, assertBindingCurrent() {} }))
    for (const [id, text, outcome] of [['a', 'first', 'completed'], ['b', 'truncated', 'failed'], ['c', 'next', 'completed']] as const) {
      const run = key(id)
      await handle.enqueueTextOnly(run, text, signal)
      await waitFor(async () => (await runs.get(owner, taskId, run.runId))?.outcome === outcome &&
        (await queueStore.get(owner, taskId))?.entries.some(entry => entry.id === run.runId && entry.status === outcome) === true)
      assert.deepEqual(await handle.readResult(run, signal), outcome === 'completed' ? { state: outcome, text: `reply: ${text}` } : { state: outcome })
    }
    await handle.enqueueTextOnly(key('a'), 'first', signal)
    const context = new ConversationContextStore(runs.getTaskDir(owner, taskId))
    assert.deepEqual((await context.listMessages()).map(message => [message.role, message.content]), [
      ['user', 'first'], ['assistant', 'reply: first'], ['user', 'truncated'], ['user', 'next'], ['assistant', 'reply: next'],
    ])
    assert.equal(await context.getSharedSession(), null)
    const image = key('f')
    const bytes = Buffer.from('fixture image bytes')
    await media.put(owner, taskId, { id: image.runId, kind: 'image', name: 'fixture.png', mimeType: 'image/png', byteLength: bytes.length, receivedAt: 1 }, bytes, signal)
    await handle.enqueueTextOnly(image, 'recognize image', signal, true)
    await waitFor(async () => (await runs.get(owner, taskId, image.runId))?.outcome === 'completed' && !runtime.hasConversationRun(taskId))
    assert.deepEqual(images, [undefined, undefined, undefined, [{ data: bytes.toString('base64'), mimeType: 'image/png' }]])
    assert.doesNotMatch(JSON.stringify(await context.listMessages()), new RegExp(bytes.toString('base64')))
    await waitFor(async () => (await queueStore.get(owner, taskId))?.entries.find(entry => entry.runId === image.runId)?.status === 'completed')
    const tasks = new TaskService({ scope, taskManager: manager, taskRunStore: runs, taskMetadataStore: new TaskMetadataStore(root),
      employees: {} as EmployeeAuthorizer, execution: async () => runtime })
    const conversations = new ConversationService({ scope, taskManager: manager, taskMetadataStore: new TaskMetadataStore(root), tasks,
      employees: { authorizeModel } as EmployeeAuthorizer, execution: async () => runtime,
      wechat: { whenLegacyConversationIdle: (id, binding, operation) => {
        assert.equal(id, taskId); assert.equal(binding, bindingId)
        return handle!.whenIdle(() => operation(() => assert.ok(bound)))
      } } })
    await assert.rejects(conversations.switchModel(taskId, 'unavailable'), { code: 'MODEL_NOT_ALLOWED' })
    assert.equal((await manager.getTask(taskId))?.wechatOrigin?.modelId, 'model')
    await conversations.switchModel(taskId, 'new-model')
    assert.equal((await manager.getTask(taskId))?.subscriptionId, 'new-grant')
    bound = false
    await assert.rejects(handle.enqueueTextOnly(key('d'), 'blocked', signal))
    assert.deepEqual(workerCalls, ['first', 'truncated', 'next', 'recognize image'])
    await handle.stop()
    await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
    bound = true
    let journal: WechatJournal | undefined
    let needsRebind = false
    const sends: unknown[] = []
    channelHandle = await createWechatChannel({ owner, scope, taskId, bindingId, modelId: 'model', subscriptionId: 'grant',
      isCurrent: () => bound, tasks: manager, runs, queueStore, execution: async () => runtime, isBusy: id => runtime.hasConversationRun(id),
      credentials: { botId: 'bot-fixture', senderId: 'allowed-fixture', botToken: 'mock-only-token', channelVersion: '3.0.1' },
      journal: { async read() { return journal }, async write(_owner, value) { journal = value } }, media,
      fetch: async (url, init) => {
        if (String(url).endsWith('/sendmessage')) {
          sends.push(JSON.parse(String(init?.body)))
          return Response.json({ ret: 0 })
        }
        assert.ok(String(url).endsWith('/getupdates'))
        if (sends.length) return Response.json({ ret: -14 })
        return Response.json({ ret: 0, get_updates_buf: 'cursor', msgs: [{ message_id: '42', message_type: 1,
          from_user_id: 'allowed-fixture', to_user_id: 'bot-fixture', context_token: 'mock-context',
          item_list: [{ type: 1, text_item: { text: 'via WeChat' } }],
        }] })
      },
      onStatus(status) { if (status === 'rebind') needsRebind = true },
    })
    channelHandle.channel.start()
    await waitFor(() => needsRebind)
    assert.equal(sends.length, 1)
    assert.match(JSON.stringify(sends[0]), /reply: via WeChat/)
    assert.match(JSON.stringify(sends[0]), /mock-context/)
    assert.equal((await context.listMessages()).at(-1)?.content, 'reply: via WeChat')
    assert.deepEqual(workerModels, ['model', 'model', 'model', 'model', 'new-model'])
    assert.equal((await manager.getTask(taskId))?.wechatOrigin?.modelId, 'new-model')
    assert.deepEqual((await tasks.get(taskId)).workType, { state: 'resolved', kind: 'conversation' })
    assert.equal((await tasks.messages(taskId)).at(-1)?.content, 'reply: via WeChat')
    assert.equal(journal?.status, 'rebind')
  } finally { handle?.stop(); await channelHandle?.channel.stop(); await runtime.stopAll(); await rm(root, { recursive: true, force: true }) }
})

test('shared WeChat turns use the desktop queue, Pi history, and native scheduling continuation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-shared-runtime-'))
  const files = join(root, 'workspace'), data = join(root, 'app-data')
  await mkdir(files); await mkdir(data)
  const controller = new AbortController()
  const workspace = { ...await captureWechatWorkspace(files, data), revision: 'ca46da10-bf02-47ad-a8f4-feca146e101e', signal: controller.signal }
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  const manager = new TaskManager(data), runs = new TaskRunStore(data), queueStore = new ConversationQueueStore(data)
  await manager.initialize(); await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
  const task = await manager.createTask('shared', 'desktop first', workspace.path, 'employee')
  const scope = { currentScope: () => manager.getCurrentUserScope() }
  const grant = { subscriptionId: 'employee', modelId: 'model', gatewayUrl: 'http://unused' }
  const submitted: string[] = [], approvals: string[] = [], workers: string[] = []
  const nextRunAt = Date.now() + 3600_000
  const definition: ScheduledDefinition = { id: randomUUID(), revision: 1, input: { mode: 'general', modelId: 'model', name: '国际金价日报', goal: '整理日报',
    scheduledAt: nextRunAt, timezone: 'Asia/Shanghai', workDir: workspace.path, permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } },
    plan: null, planInputKey: null, enabled: true, deleted: false, nextRunAt, createdAt: Date.now(), updatedAt: Date.now() }
  let disabled: ScheduledDefinition = { ...definition, id: randomUUID(), enabled: false, nextRunAt: null,
    input: { ...definition.input, name: '生成并发送测试文档' } }
  const newTime = `${new Date(Date.now() + 32 * 3600_000).toISOString().slice(0, 10)}T10:46`
  const newInstant = Date.parse(`${newTime}+08:00`)
  let edits = 0
  const sendPrompt = '把「国际金价日报」定时任务上次成功运行的成果发给我'
  const scheduledWorkspace = join(root, 'scheduled-output')
  const reportPath = join(scheduledWorkspace, 'report.md')
  const report = Buffer.from('historical report')
  await mkdir(scheduledWorkspace)
  await writeFile(reportPath, report)
  const successful: ScheduledOccurrence = { id: randomUUID(), revision: 1, definitionId: definition.id, taskId: randomUUID(),
    input: definition.input, plan: { status: 'ready', objective: '日报', instruction: '整理', expectedOutput: '日报', deliverables: [] },
    status: 'completed', scheduledAt: 1, firstEligibleAt: 1, startDeadline: 5,
    startedAt: 2, finishedAt: 3, nextRetryAt: null, error: null, attempts: [], stopReason: null }
  const failed: ScheduledOccurrence = { ...successful, id: randomUUID(), taskId: randomUUID(), status: 'failed', scheduledAt: 4 }
  const uploads: Buffer[] = []
  let oldResultId: string | undefined
  let pauses = 0
  const unexpected = async (): Promise<never> => assert.fail('unexpected schedule service call')
  let desktopApprovals = 0
  const desktopToolApprovals: string[] = []
  const settledRuns = new Set<string>()
  const browserMode = 'mcp__playwright__browser_set_mode'
  const browserSnapshot = 'mcp__playwright__browser_snapshot'
  let media: Parameters<NonNullable<TaskRuntimeOptions['media']>['prepareRun']>[0]
  let video: Parameters<NonNullable<TaskRuntimeOptions['video']>['prepareRun']>[0]
  let firstAdapter: unknown
  let sessionFile: string | undefined
  const draft = { id: '6195056f-d8c0-4668-888c-5bdcc90ddbaa', revision: 1 }
  const runtime: TaskRuntime = new TaskRuntime({ taskManager: manager, taskRunStore: runs, resolveEmployee: () => grant,
    getRefreshToken: () => 'fixture', onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest(request) {
      desktopApprovals++
      desktopToolApprovals.push(request.toolName)
      runtime.respondToApproval({ requestId: request.requestId!, approved: true })
    },
    media: { async prepareRun(input) { media = input; return undefined }, async waitForRun() {}, async stopTask() {} },
    video: { async prepareRun(input) { video = input; return undefined }, async waitForRun() {}, async stopTask() {} },
    onConversationSettled: async (taskId, runId, owner) => {
      await queue.settled(taskId, runId, owner)
      settledRuns.add(runId)
    },
    scheduledTaskManagement: {
      list: async () => ({ definitions: [definition, disabled], occurrences: [successful, failed], schedulerState: 'running' }),
      pause: async () => { pauses++; return { ...definition, enabled: false, nextRunAt: null } },
      updateConversationSchedule: async (id, revision, changes, guard) => {
        guard()
        edits++
        assert.equal(id, disabled.id)
        assert.equal(revision, disabled.revision)
        assert.deepEqual(changes.timing, { scheduledAt: newInstant, recurrence: { frequency: 'once', interval: 1 } })
        disabled = { ...disabled, revision: revision + 1, input: { ...disabled.input, ...changes.timing } }
        return disabled
      },
      plan: unexpected, confirm: unexpected, interpretTime: unexpected, workSource: unexpected,
      create: unexpected, createAndEnable: unexpected, edit: unexpected, createFromWork: unexpected, editFromWork: unexpected, check: unexpected, cancel: unexpected, resume: unexpected,
      runScheduledTaskNow: unexpected, rerunScheduledRun: unexpected,
    },
    hasConversationScheduleDrafts: async () => true,
    submitConversationSchedule: async (request, review) => {
      assert.equal(review.workspaceIdentity, workspace.identity)
      assert.equal(review.localWorkspaceIdentity, undefined)
      submitted.push(request.message)
      if (submitted.length === 1) return { status: 'needs_input', message: '每天几点执行？', draft, timeOnly: true }
      assert.equal(review.continuation, 'clock')
      const approved = await review.approve({ mode: 'general', modelId: 'model', name: '本地检查', goal: '生成检查清单',
        scheduledAt: Date.now() + 3600_000, timezone: 'Asia/Shanghai', workDir: workspace.path, workspaceIdentity: workspace.identity,
        permissions: defaultScheduledPermissions })
      assert.equal(approved, true)
      return { status: 'created', id: 'schedule-id', title: '本地检查', nextRunAt: Date.now() + 3600_000, timezone: 'Asia/Shanghai' }
    },
    wechatScheduledResults: {
      async scheduledDeliveries(scope, run) {
        assert.deepEqual(scope, owner)
        assert.equal(run.id, successful.id)
        return [{ nodeId: 'node', workspace: scheduledWorkspace, file: { id: 'report', path: 'report.md', format: 'md',
          size: report.length, sha256: 'a'.repeat(64), nodeRunId: 'historical-run', validatedAt: 3 } }]
      },
      async readScheduledDelivery(_scope, taskId) {
        assert.equal(taskId, successful.taskId)
        return { bytes: await readFile(reportPath), source: 'verified-original' }
      },
    },
    wechatFiles: (_taskId, _workspace, signal) => ({ async send(load) {
      const file = await load(signal)
      uploads.push(file.bytes)
      return true
    } }),
    createWorker: options => ({ async run(prompt) {
      workers.push(prompt)
      assert.equal(options.context.browserProfileScopeDir, runs.getBrowserProfileScopeDir(owner))
      assert.equal(options.context.workspaceDir, workspace.path)
      assert.equal(options.context.browserArtifactTaskId, task.id, 'browser owner key must not change across inputs')
      if (!firstAdapter) {
        firstAdapter = options.sessionAdapter
        const { sessionDir } = options.context
        await mkdir(sessionDir, { recursive: true })
        sessionFile = join(sessionDir, 'shared.jsonl')
        await writeFile(sessionFile, '{}\n')
      }
      await options.onSessionCreated?.({ sessionId: 'shared', sessionFile: sessionFile! })
      if (prompt.startsWith(sendPrompt)) {
        const schedule = options.context.conversationScheduleManagement!
        const send = options.context.sendWechatFile!
        assert.equal(managedFilePath(reportPath, options.context.toolPolicy!), null)
        const history = await schedule({ tool: 'query_scheduled_tasks', input: { view: 'runs', target: { title: '国际金价日报' } } })
        assert.match(JSON.stringify(history), /"status":"failed".*"status":"completed"/)
        const unsuccessful = await schedule({ tool: 'query_scheduled_tasks', input: { view: 'run', runId: failed.id } })
        assert.equal(unsuccessful.status, 'ok')
        assert.ok(!JSON.stringify(unsuccessful).includes('scheduledResultId'))
        await assert.rejects(send({ scheduledResultId: oldResultId ?? 'a'.repeat(64) }), /请先查询/)
        const getResults = async () => {
          const details = await schedule({ tool: 'query_scheduled_tasks', input: { view: 'run', runId: successful.id } })
          assert.equal(details.status, 'ok')
          assert.ok(!JSON.stringify(details).includes('scheduled-output'))
          const results = (details.data as { results: { scheduledResultId: string; name: string; size: number }[] }).results
          assert.deepEqual(results.map(({ name, size }) => ({ name, size })), [{ name: 'report.md', size: report.length }])
          return results[0]!.scheduledResultId
        }
        const scheduledResultId = await getResults()
        assert.deepEqual(await send({ scheduledResultId }), { sent: true, name: 'report.md' })
        await assert.rejects(send({ scheduledResultId: await getResults() }), /本轮已经尝试/)
        oldResultId = scheduledResultId
        await options.onEvent({ taskId: task.id, runId: options.context.runId, subscriptionId: 'employee', type: 'text_delta',
          sequence: 1, occurredAt: 1, data: { text: '已发送 report.md' } })
      } else if (prompt.startsWith('exercise tool approvals')) {
        const request = { taskId: task.id, runId: options.context.runId, subscriptionId: 'employee' }
        const signal = new AbortController().signal
        video.assertConversationSubmission!(signal)
        assert.equal(await media.requestApproval({ ...request, toolName: 'media_cancel_job', input: { jobId: 'image-job', cancelUpstream: true } }), true)
        assert.equal(options.sessionAdapter, firstAdapter)
        assert.equal(await options.onApprovalRequest({ ...request, toolName: browserSnapshot, input: {}, registeredTool: true,
          summary: { kind: 'browser-snapshot', savesFile: true } }), true)
        assert.equal(await options.onApprovalRequest({ ...request, toolName: browserMode, input: { operation: 'manual-handoff' } }), true)
      } else if (options.context.runId.startsWith('wechat-')) {
        options.context.assertToolCurrent!()
        assert.equal(options.sessionAdapter, firstAdapter)
        assert.equal(options.context.resumeSessionFile, sessionFile)
        assert.equal(options.context.mcpServers, undefined)
        assert.equal(options.context.disablePython, undefined)
        assert.ok(options.context.toolPolicy?.allowedTools.includes('media_generate_image'))
        const schedule = options.context.conversationScheduleManagement!
        const query = await schedule({ tool: 'query_scheduled_tasks', input: { view: 'tasks', search: '国际金价日报' } })
        assert.equal(query.status, 'ok')
        assert.match(JSON.stringify(query), /国际金价日报.*"enabled":true/)
        const currentRun = options.context.runId
        if (currentRun === key('2').runId || currentRun === key('3').runId) {
          const result = await schedule({ tool: 'update_scheduled_task', input: { target: { id: disabled.id }, time: { kind: 'once', localDateTime: newTime } } })
          assert.equal(result.status, currentRun === key('2').runId ? 'cancelled' : 'updated')
        } else if (currentRun === key('4').runId) {
          assert.equal((await schedule({ tool: 'delete_scheduled_task', input: { target: { id: disabled.id } } })).status, 'cancelled')
        } else if (currentRun === key('5').runId) {
          const request = { taskId: task.id, runId: options.context.runId, subscriptionId: 'employee' }
          assert.equal(await options.onApprovalRequest({ ...request, toolName: 'file_edit_once', input: { path: 'notes.md', before: 'local-only', after: '第一行\r\n第二行' } }), true)
          assert.equal(await options.onApprovalRequest({ ...request, toolName: 'opaque_operation', input: { id: 'internal-id', token: 'must-not-send' } }), false)
        } else if (prompt.includes('暂停国际金价日报')) {
          assert.equal((await schedule({ tool: 'pause_scheduled_task', input: { target: { title: '国际金价日报' } } })).status,
            prompt.startsWith('请') ? 'applied' : 'cancelled')
        } else {
          await options.context.conversationSchedule?.()
        }
      } else {
        options.context.assertToolCurrent!()
        await options.onEvent({ taskId: task.id, runId: options.context.runId, subscriptionId: 'employee', type: 'text_delta', sequence: 1, occurredAt: 1, data: { text: `desktop reply: ${prompt}` } })
      }
    }, async abort() {}, async dispose() {} }),
  })
  const queue: ConversationQueueService = new ConversationQueueService({ scope, store: queueStore, getTask: id => manager.getTask(id), isBusy: id => runtime.hasConversationRun(id),
    start: (id, entry, signal) => runtime.continueConversation(id, entry.prompt, { runId: entry.runId, messageId: entry.id, signal,
      wechatTurn: entry.wechat ? { workspace, assertCurrent: () => controller.signal.throwIfAborted(), async approve(summary) {
        approvals.push(summary)
        if (entry.prompt.includes('改期测试文档')) assert.equal(edits, 0, 'a change must not be applied before confirmation')
        if (entry.prompt === '不确认改期测试文档' || entry.prompt === '删除测试文档') return false
        return entry.prompt.startsWith('请') || !summary.includes('暂停定时任务')
      } } : undefined }),
    retry: (id, signal) => runtime.retryTask(id, { conversation: true, signal }) })
  const key = (letter: string) => ({ owner, bindingId: 'binding-a', taskId: 'private-transport-journal', runId: `wechat-${letter.repeat(64)}` })
  const conversation = openSharedWechatConversation({ ...key('a'), scope, isCurrent: () => !controller.signal.aborted, runs, queueStore,
    shared: { taskId: task.id, revision: workspace.revision, queue } })
  const read = (id: ReturnType<typeof key>) => conversation.readResult(id, controller.signal)
  try {
    await runtime.executeTask(task.id, { conversation: true })
    await waitFor(async () => (await manager.getTask(task.id))?.status === 'completed' && !runtime.hasConversationRun(task.id))
    const initial = (await manager.getTask(task.id))!.lastRunId!
    assert.deepEqual(await read({ ...key('a'), runId: initial }), { state: 'pending' })
    const text = '从明天起每天上午帮我整理一份本地检查清单'
    await assert.rejects(conversation.enqueueTextOnly(key('a'), text, controller.signal, undefined, draft.id))
    await conversation.enqueueTextOnly(key('a'), text, controller.signal, undefined, workspace.revision)
    await waitFor(async () => (await read(key('a'))).state === 'completed' && !runtime.hasConversationRun(task.id))
    assert.deepEqual(await read(key('a')), { state: 'completed', text: '每天几点执行？' })
    await conversation.enqueueTextOnly(key('b'), '北京时间九点', controller.signal, undefined, workspace.revision)
    await waitFor(async () => (await read(key('b'))).state === 'completed' && !runtime.hasConversationRun(task.id))
    assert.match((await read(key('b')) as { text: string }).text, /已启用定时任务「本地检查」/)
    assert.match(approvals[0]!, /文件权限：完全访问（每次运行均可读写工作区外受支持的本机文件）/u)
    assert.deepEqual(submitted, [text, '北京时间九点'])
    assert.equal(approvals.length, 1)
    assert.match(approvals[0]!, /生成检查清单/)
    assert.match(approvals[0]!, /可使用 CSEP 已授权的浏览器和连接器/)
    assert.equal(desktopApprovals, 0)
    assert.equal(workers.length, 2, 'a time-only reply should use the native draft continuation without a model turn')
    const messages = await new ConversationContextStore(runs.getTaskDir(owner, task.id)).listMessages()
    assert.deepEqual(messages.filter(message => message.role === 'user').map(message => message.content), ['desktop first', text, '北京时间九点'])
    await conversation.enqueueTextOnly(key('c'), '暂停国际金价日报', controller.signal, undefined, workspace.revision)
    await waitFor(async () => (await runs.get(owner, task.id, key('c').runId))?.outcome === 'completed')
    assert.equal(pauses, 0)
    assert.match(approvals[1]!, /暂停定时任务「国际金价日报」/)
    await conversation.enqueueTextOnly(key('d'), '请暂停国际金价日报', controller.signal, undefined, workspace.revision)
    await waitFor(async () => (await runs.get(owner, task.id, key('d').runId))?.outcome === 'completed')
    assert.equal(pauses, 1)
    assert.match(approvals[2]!, /暂停定时任务「国际金价日报」/)
    assert.equal(desktopApprovals, 0)
    await queue.enqueue(task.id, { id: 'desktop-next', prompt: 'desktop next' }, async () => ({}))
    await waitFor(async () => (await runs.get(owner, task.id, 'desktop-next'))?.outcome === 'completed')
    assert.deepEqual(await read({ ...key('a'), runId: 'desktop-next' }), { state: 'pending' })
    await conversation.enqueueTextOnly(key('e'), 'exercise tool approvals', controller.signal, undefined, workspace.revision)
    await waitFor(async () => (await runs.get(owner, task.id, key('e').runId))?.outcome === 'completed')
    assert.equal(approvals.length, 3)
    assert.deepEqual(desktopToolApprovals, [browserMode], 'browser handoff still goes to the desktop')
    desktopToolApprovals.length = 0
    await queue.enqueue(task.id, { id: 'desktop-approvals', prompt: 'exercise tool approvals' }, async () => ({}))
    await waitFor(async () => (await runs.get(owner, task.id, 'desktop-approvals'))?.outcome === 'completed')
    assert.deepEqual(desktopToolApprovals, ['media_cancel_job', browserSnapshot, browserMode])
    assert.equal(approvals.length, 3)
    for (const letter of ['f', '1']) {
      await conversation.enqueueTextOnly(key(letter), sendPrompt, controller.signal, undefined, workspace.revision)
      await waitFor(async () => (await read(key(letter))).state !== 'pending' && !runtime.hasConversationRun(task.id))
      assert.deepEqual(await read(key(letter)), { state: 'completed', text: '已发送 report.md' })
    }
    assert.deepEqual(uploads, [report, report])
    assert.equal(approvals.length, 3, 'fetching and sending registered outputs asks for no extra approval')
    for (const [letter, prompt, expectedEdits] of [['2', '不确认改期测试文档', 0], ['3', '改期测试文档', 1], ['4', '删除测试文档', 1], ['5', '检查文件和未知确认', 1]] as const) {
      const run = key(letter)
      await conversation.enqueueTextOnly(run, prompt, controller.signal, undefined, workspace.revision)
      await waitFor(() => settledRuns.has(run.runId) && !runtime.hasConversationRun(task.id))
      assert.equal((await runs.get(owner, task.id, run.runId))?.outcome, 'completed', prompt)
      assert.equal(edits, expectedEdits)
    }
    assert.equal(approvals.length, 7, 'unreviewable operations must not produce a confirmation prompt')
    assert.equal(approvals[3], approvals[4])
    assert.match(approvals[4]!, /修改定时任务「生成并发送测试文档」？\n新的计划时间：.*10:46（北京时间）。\n重复规则：仅执行一次。\n此任务当前未启用，修改不会启用它。/u)
    assert.doesNotMatch(approvals[4]!, /update_scheduled_task|firstRunAt|nextRunAt|enabled/)
    assert.ok(!approvals[4]!.includes(disabled.id) && !approvals[4]!.includes(String(newInstant)))
    assert.match(approvals[5]!, /删除定时任务「生成并发送测试文档」.*\n\n删除后不再触发，保留历史执行记录和产出文件。/u)
    assert.equal(approvals[6], '修改文件：notes.md\n新内容：\n第一行\n第二行')
    assert.equal(disabled.enabled, false)
    assert.equal(disabled.nextRunAt, null)
  } finally { controller.abort(); queue.stop(); await runtime.stopAll(); await rm(root, { recursive: true, force: true }) }
})

for (const [first, permissionPreset, fullFileAccess] of [
  ['wechat', 'workspace-edit', undefined], ['desktop', 'workspace-edit', undefined], ['wechat', 'read-only', undefined],
  ['desktop', 'full-local', true], ['wechat', 'full-local', true], ['wechat', 'full-local', undefined],
] as const) {
  test(`a newly bound ${permissionPreset} conversation (full access: ${!!fullFileAccess}) starts from ${first} and serializes the other input`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'wechat-empty-conversation-'))
    const data = join(root, 'app-data')
    const owner = { memberId: 'member', enterpriseId: 'enterprise' }
    const manager = new TaskManager(data), runs = new TaskRunStore(data), queueStore = new ConversationQueueStore(data)
    const plans = new WorkPlanStore(data), metadata = new TaskMetadataStore(data)
    await manager.initialize(); await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
    const id = randomUUID(), revision = randomUUID(), controller = new AbortController()
    const scope = { currentScope: () => manager.getCurrentUserScope() }
    const model = { modelId: 'model', subscriptionId: 'employee', gatewayUrl: 'http://unused' }
    const incoming = { desktop: '把 existing.md 发到微信', wechat: '把 existing.md 发给我，再在工作区创建 wechat-check.md，写入「微信联调成功」' }
    const seen: string[] = []
    const usedModels: string[] = []
    const sent: { from: string; bytes: string }[] = []
    let sessionFile: string | undefined
    let active = 0
    let release!: () => void
    const firstInput = new Promise<void>(resolve => { release = resolve })
    const external = join(await realpath(root), 'outside.md')
    await writeFile(external, 'initial')
    let inheritedGrant = fullFileAccess === true
    const authorizeModel = async (modelId: string) => ['model', 'next-model'].includes(modelId) ? { ...model, modelId } : null
    const runtime = new TaskRuntime({ taskManager: manager, taskRunStore: runs, workPlanStore: plans,
      resolveEmployee: () => model, authorizeModel,
      wechatFullFileAccess: (scope, taskId, path): boolean => inheritedGrant && scope.enterpriseId === owner.enterpriseId &&
        scope.memberId === owner.memberId && taskId === id && path === workspace.path,
      wechatFiles: (taskId, workspace, signal, wechatRunId) => {
        assert.equal(taskId, id)
        return { fullFileAccess, async send(load) {
          assert.equal(workspace, (await manager.getTask(id))?.workDir)
          sent.push({ from: wechatRunId ?? 'desktop', bytes: (await load(signal)).bytes.toString() })
          return true
        } }
      },
      wechatOutbound: (current, signal) => ({
        async sendText() { assert.fail('expected attachment only') },
        async send(load) {
          assert.deepEqual(current, owner)
          sent.push({ from: 'desktop', bytes: (await load(signal ?? controller.signal)).bytes.toString() })
          return true
        },
      }),
      getRefreshToken: () => 'fixture', onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() {},
      onConversationSettled: (taskId, runId, owner) => queue.settled(taskId, runId, owner),
      createWorker: options => ({ async run(prompt) {
        assert.equal(++active, 1)
        try {
          const input = prompt.split('\n', 1)[0]!
          seen.push(input)
          usedModels.push(options.context.modelId)
          if (input === 'after disconnect') {
            assert.equal(options.context.toolPolicy?.fileAccess, 'workspace')
            assert.equal(managedFilePath(external, options.context.toolPolicy!), null)
            return
          }
          if (input === 'after model switch') {
            assert.equal(options.context.resumeSessionFile, sessionFile)
            await options.onEvent({ taskId: id, runId: options.context.runId, subscriptionId: model.subscriptionId, type: 'text_delta',
              sequence: 1, occurredAt: 1, data: { text: 'switched reply' } })
            return
          }
          const send = input === incoming.wechat ? options.context.sendWechatFile : options.context.sendWechat
          assert.deepEqual(await send?.({ path: 'existing.md' }), { sent: true, name: 'existing.md' })
          const policy = options.context.toolPolicy!
          const local = fullFileAccess === true
          assert.equal(policy.preset, permissionPreset === 'read-only' ? 'read-only' : 'workspace-edit')
          assert.equal(policy.fileAccess, local ? 'local' : 'workspace')
          assert.equal(policy.approvalMode, 'confirm-each')
          assert.equal(managedFilePath(external, policy), local ? external : null)
          const target = managedFilePath(external, policy, true)
          assert.equal(target, local ? external : null)
          assert.equal(evaluateToolCall('bash', { command: 'echo test' }, policy).allowed, false)
          if (target) {
            assert.equal(await readFile(target, 'utf8'), seen.length === 1 ? 'initial' : `updated by ${first}`)
            await writeFile(target, `updated by ${input === incoming.wechat ? 'wechat' : 'desktop'}`)
          }
          if (input === incoming.wechat) {
            options.context.assertToolCurrent!()
            assert.equal(options.context.isolatedWorkspace, undefined)
            assert.equal(options.context.enableCommonTools, true)
            assert.match(options.context.fixedSystemPrompt ?? '', /按正常会话权限使用工具/)
            const readOnly = permissionPreset === 'read-only'
            assert.equal(evaluateToolCall('read', { path: 'existing.md' }, policy).allowed, true)
            assert.equal(evaluateToolCall('write', { path: 'wechat-check.md' }, policy).allowed, !readOnly)
            assert.equal(evaluateToolCall('edit', { path: 'existing.md' }, policy).allowed, !readOnly)
            assert.equal(policy.confirmFileWrites, undefined)
            assert.equal(policy.allowExternalSaveAs, readOnly ? undefined : true)
            if (!readOnly) assert.equal(await options.onApprovalRequest({ taskId: id, runId: options.context.runId, subscriptionId: model.subscriptionId,
              toolName: 'write', input: { path: 'wechat-check.md' } }), true)
            assert.equal(await options.onApprovalRequest({ taskId: id, runId: options.context.runId, subscriptionId: model.subscriptionId,
              toolName: 'file_edit_once', input: { path: '../outside.md', before: 'x', after: 'y' } }), false)
          }
          assert.equal(options.context.resumeSessionFile, sessionFile)
          if (!sessionFile) {
            await mkdir(options.context.sessionDir, { recursive: true })
            sessionFile = join(options.context.sessionDir, 'shared.jsonl')
            await writeFile(sessionFile, '{}\n')
          }
          await options.onSessionCreated?.({ sessionId: 'shared', sessionFile })
          if (seen.length === 1) await firstInput
          await options.onEvent({ taskId: id, runId: options.context.runId, subscriptionId: model.subscriptionId, type: 'text_delta', sequence: 1,
            occurredAt: 1, data: { text: `reply: ${input}` } })
        } finally { active-- }
      }, async abort() { release() }, async dispose() {} }),
    })
    const tasks = new TaskService({ scope, taskManager: manager, taskRunStore: runs, workPlans: plans, taskMetadataStore: metadata,
      execution: async () => runtime, employees: {} as EmployeeAuthorizer })
    const provision = () => tasks.createEmptyConversation(owner, id, model, path => captureWechatWorkspace(path, data, id), () => {}, permissionPreset)
    const workspace = { ...await provision(), revision, signal: controller.signal }
    await writeFile(join(workspace.path, 'existing.md'), 'existing workspace content')
    const queue: ConversationQueueService = new ConversationQueueService({ scope, store: queueStore, getTask: taskId => manager.getTask(taskId),
      isBusy: taskId => runtime.hasConversationRun(taskId), retry: async () => {},
      start: (taskId, entry, signal) => runtime.continueConversation(taskId, entry.prompt, { runId: entry.runId, messageId: entry.id, signal,
        wechatTurn: entry.wechat ? { workspace, fullFileAccess, assertCurrent: () => controller.signal.throwIfAborted(), async approve() { return false } } : undefined }) })
    const key = { owner, bindingId: 'binding', taskId: 'transport', runId: `wechat-${'a'.repeat(64)}` }
    const conversation = openSharedWechatConversation({ ...key, scope, isCurrent: () => !controller.signal.aborted, runs, queueStore, shared: { taskId: id, revision, queue } })
    const conversations = new ConversationService({ scope, taskManager: manager, taskMetadataStore: metadata, tasks, workPlans: plans, queue,
      employees: { authorizeModel } as EmployeeAuthorizer, execution: async () => runtime })
    const send = { desktop: () => queue.enqueue(id, { id: 'desktop-first', prompt: incoming.desktop }, async () => ({})),
      wechat: () => conversation.enqueueTextOnly(key, incoming.wechat, controller.signal, undefined, revision) }
    try {
      assert.deepEqual(await provision(), { path: workspace.path, identity: workspace.identity })
      assert.equal((await manager.getAllTasks()).length, 1)
      const task = await tasks.get(id)
      assert.equal(task.wechatOrigin, undefined)
      assert.equal(task.prompt, '')
      assert.equal(task.lastRunId, undefined)
      assert.deepEqual(task.workType, { state: 'resolved', kind: 'conversation' })
      assert.equal((await plans.get(owner, id))?.conversation?.modelId, model.modelId)
      assert.equal((await plans.get(owner, id))?.permissions.preset, permissionPreset)
      assert.deepEqual(await tasks.messages(id), [])
      const second = first === 'wechat' ? 'desktop' : 'wechat'
      await Promise.all([send[first](), send[second]()])
      await waitFor(() => seen.length === 1)
      assert.deepEqual(seen, [incoming[first]])
      await assert.rejects(conversations.switchModel(id, 'next-model'), { code: 'INVALID_STATE' })
      release()
      await waitFor(async () => (await runs.get(owner, id, 'desktop-first'))?.outcome === 'completed' &&
        (await conversation.readResult(key, controller.signal)).state === 'completed' && !runtime.hasConversationRun(id))
      assert.deepEqual(seen, [incoming[first], incoming[second]])
      assert.deepEqual(sent, [first, second].map(input => ({ from: input === 'wechat' ? key.runId : 'desktop', bytes: 'existing workspace content' })))
      assert.equal(await readFile(external, 'utf8'), fullFileAccess ? `updated by ${second}` : 'initial')
      assert.deepEqual((await tasks.messages(id)).filter(message => message.role === 'user').map(message => message.content), seen)
      assert.deepEqual(await conversation.readResult({ ...key, runId: 'desktop-first' }, controller.signal), { state: 'pending' })
      await conversations.switchModel(id, 'next-model')
      const followup = { ...key, runId: `wechat-${'b'.repeat(64)}` }
      await conversation.enqueueTextOnly(followup, 'after model switch', controller.signal, undefined, revision)
      await waitFor(async () => (await conversation.readResult(followup, controller.signal)).state === 'completed')
      assert.deepEqual(usedModels, ['model', 'model', 'next-model'])
      assert.equal((await plans.get(owner, id))?.conversation?.modelId, 'next-model')
      if (fullFileAccess) {
        assert.equal((await plans.get(owner, id))?.conversationFullFileAccess, undefined)
        inheritedGrant = false
        await conversations.continue({ taskId: id, messageId: 'after-disconnect', prompt: 'after disconnect' })
        await waitFor(async () => (await runs.get(owner, id, 'after-disconnect'))?.outcome === 'completed')
      }
    } finally { release(); controller.abort(); queue.stop(); await runtime.stopAll(); await rm(root, { recursive: true, force: true }) }
  })
}

test('desktop file consent survives follow-ups and runtime restart without crossing conversations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-desktop-full-access-'))
  const data = join(root, 'app-data')
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  const manager = new TaskManager(data), runs = new TaskRunStore(data), plans = new WorkPlanStore(data), metadata = new TaskMetadataStore(data)
  const scope = { currentScope: () => manager.getCurrentUserScope() }
  const model = { modelId: 'model', subscriptionId: 'employee', gatewayUrl: 'http://unused' }
  const taskId = randomUUID(), otherTaskId = randomUUID(), restrictedTaskId = randomUUID()
  const external = join(await realpath(root), 'test.md')
  const protectedFile = join(await realpath(root), 'app-data', 'private.md')
  const submitted: string[] = [], fileScopes: (string | undefined)[] = [], settled: string[] = []
  const createRuntime = () => new TaskRuntime({ taskManager: manager, taskRunStore: runs, workPlanStore: new WorkPlanStore(data),
    resolveEmployee: () => model, authorizeModel: async () => model,
    getRefreshToken: () => 'fixture', onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() {},
    onConversationSettled: async (id, runId) => { await queue.settled(id, runId); settled.push(runId) },
    wechatOutbound: () => ({ async sendText() { assert.fail('expected a file') }, async send(load) {
      submitted.push((await load(new AbortController().signal)).bytes.toString())
      return true
    } }),
    createWorker: options => ({ async run() {
      const context = options.context
      fileScopes.push(context.toolPolicy?.fileAccess)
      const send = context.sendWechat!
      if (context.runId === 'no-send-intent') {
        assert.equal(managedFilePath(external, context.toolPolicy!), external)
        await assert.rejects(send({ path: external }), /本轮用户没有要求立即发送到绑定微信/)
      } else if (['allowed', 'next', 'restored'].includes(context.runId)) {
        assert.equal(managedFilePath(external, context.toolPolicy!), external)
        assert.deepEqual(await send({ path: external }), { sent: true, name: 'test.md' })
        await assert.rejects(send({ path: protectedFile }), /不在本轮微信发送权限内/)
      } else {
        assert.equal(managedFilePath(external, context.toolPolicy!), null)
        await assert.rejects(send({ path: external }), /不在本轮微信发送权限内/)
      }
      await mkdir(context.sessionDir, { recursive: true })
      const sessionFile = join(context.sessionDir, 'shared.jsonl')
      await writeFile(sessionFile, '{}\n')
      await options.onSessionCreated?.({ sessionId: 'shared', sessionFile })
      await options.onResponseSettled?.({ text: 'done', stopReason: 'stop' })
    }, async abort() {}, async dispose() {} }),
  })
  const createQueue = (): ConversationQueueService => new ConversationQueueService({ scope, store: new ConversationQueueStore(data),
    getTask: id => manager.getTask(id), isBusy: id => runtime.hasConversationRun(id), retry: async () => {},
    start: (id, entry, signal) => runtime.continueConversation(id, entry.prompt, { runId: entry.runId, signal }),
  })
  let runtime = createRuntime(), queue = createQueue()
  const deps = { scope, taskManager: manager, taskRunStore: runs, workPlans: plans, taskMetadataStore: metadata,
    execution: async () => runtime, employees: {} as EmployeeAuthorizer }
  const tasks = new TaskService(deps)
  const conversations = () => new ConversationService({ ...deps, tasks, queue })
  try {
    await manager.initialize(); await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
    await writeFile(external, 'sample')
    await writeFile(protectedFile, 'private')
    for (const [id, preset] of [[taskId, 'full-local'], [otherTaskId, 'full-local'], [restrictedTaskId, 'workspace-edit']] as const) {
      await tasks.createEmptyConversation(owner, id, model, path => captureWechatWorkspace(path, data, id), () => {}, preset)
    }
    const prompt = `把这个文件发送给微信：${external}`
    await assert.rejects(conversations().continue({ taskId: restrictedTaskId, messageId: 'forged', prompt, approveConversationFullFileAccess: true }), { code: 'INVALID_STATE' })
    const send = async (id: string, messageId: string, approveConversationFullFileAccess?: true, text = prompt) => {
      await conversations().continue({ taskId: id, messageId, prompt: text, approveConversationFullFileAccess })
      await waitFor(() => settled.includes(messageId) && !runtime.hasConversationRun(id))
      assert.equal((await manager.getTask(id))?.status, 'completed')
    }
    await send(taskId, 'first')
    await send(taskId, 'allowed', true)
    await send(taskId, 'next')
    await send(taskId, 'no-send-intent', undefined, 'Read the file again.')
    queue.stop()
    await runtime.stopAll()
    runtime = createRuntime()
    queue = createQueue()
    await send(taskId, 'restored')
    await send(otherTaskId, 'other')
    assert.equal((await plans.get(owner, taskId))?.conversationFullFileAccess, true)
    assert.equal((await plans.get(owner, otherTaskId))?.conversationFullFileAccess, undefined)
    assert.equal(await plans.get({ ...owner, memberId: 'other-member' }, taskId), null)
    const granted = (await plans.get(owner, taskId))!
    const scheduledId = randomUUID()
    await plans.save(owner, { ...granted, id: scheduledId, scheduledOrigin: { definitionId: 'schedule', occurrenceId: 'occurrence' } })
    assert.equal((await plans.get(owner, scheduledId))?.conversationFullFileAccess, undefined)
    assert.deepEqual(fileScopes, ['workspace', 'local', 'local', 'local', 'local', 'workspace'])
    assert.deepEqual(submitted, ['sample', 'sample', 'sample'])
  } finally { queue.stop(); await runtime.stopAll(); await rm(root, { recursive: true, force: true }) }
})

test('task retry with an empty paused queue drains follow-ups only after the recovered worker is disposed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-empty-retry-'))
  const manager = new TaskManager(root), runs = new TaskRunStore(root), metadata = new TaskMetadataStore(root)
  await manager.initialize(); await manager.setCurrentUser('member', 'enterprise')
  const scope = { currentScope: () => manager.getCurrentUserScope() }
  const diagnosticStore = new ArrangementDiagnosticStore(root)
  const task = await manager.createTask('retry', 'initial', join(root, 'workspace'), 'employee')
  await metadata.save(scope.currentScope()!, { version: 1, taskId: task.id, kind: 'conversation', participantSubscriptionIds: ['employee'], currentSubscriptionId: 'employee', createdAt: 1 })
  const started: string[] = [], disposed: string[] = []
  const gates = new Map<string, () => void>()
  const runtime: TaskRuntime = new TaskRuntime({ taskManager: manager, taskRunStore: runs,
    arrangementDiagnostics: new ArrangementDiagnosticService({ scope, store: diagnosticStore, authorizationRevision: () => 0, clientVersion: '0.5.6' }),
    resolveEmployee: () => ({ subscriptionId: 'employee', modelId: 'model', gatewayUrl: 'http://unused' }),
    getRefreshToken: () => 'fixture', onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() {},
    onConversationSettled: (id, runId, owner) => queue.settled(id, runId, owner),
    createWorker: options => {
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      gates.set(options.context.runId, release)
      return { async run(prompt) {
        assert.equal(disposed.length, started.length, 'dispose the previous worker before executing a follow-up')
        started.push(prompt.split('\n\n【', 1)[0]!)
        await mkdir(options.context.sessionDir, { recursive: true })
        const file = join(options.context.sessionDir, 'session.jsonl')
        await writeFile(file, '{}\n')
        await options.onSessionCreated?.({ sessionId: 'shared', sessionFile: file })
        if (started.length === 1) {
          await options.context.modelTrace?.({ phase: '', kind: 'status', requestNumber: 1, text: 'PRIVATE_TRACE',
            metrics: { 诊断: '{"httpStatus":504,"code":"gateway_timeout","sepRequestId":"test-request","body":"PRIVATE_BODY"}' } })
          throw new Error('Request timed out.')
        }
        await gate
      }, async abort() { release() }, async dispose() { disposed.push(options.context.runId) } }
    },
  })
  const queue: ConversationQueueService = new ConversationQueueService({ scope, store: new ConversationQueueStore(root),
    getTask: id => manager.getTask(id), isBusy: id => runtime.hasConversationRun(id),
    start: (id, entry, signal) => runtime.continueConversation(id, entry.prompt, { runId: entry.runId, signal }),
    retry: (id, signal) => runtime.retryTask(id, { conversation: true, signal }),
  })
  const employees = { async authorize() { return true } } as unknown as EmployeeAuthorizer
  const tasks = new TaskService({ scope, taskManager: manager, taskRunStore: runs, taskMetadataStore: metadata, employees, execution: async () => runtime, conversationQueue: queue })
  const conversations = new ConversationService({ scope, taskManager: manager, taskMetadataStore: metadata, employees, tasks, execution: async () => runtime, queue })
  try {
    await runtime.executeTask(task.id, { conversation: true })
    await waitFor(async () => (await queue.view(task.id)).paused && !runtime.hasConversationRun(task.id))
    assert.equal((await queue.view(task.id)).items.length, 0)
    const owner = scope.currentScope()!
    const failedRunId = disposed[0]!
    const saved = await diagnosticStore.get(owner, { taskId: task.id, runId: failedRunId })
    assert.equal(saved?.phase, 'model-execution')
    assert.equal(saved?.modelRequest?.requestId, 'test-request')
    assert.equal(saved?.modelHistory?.entries[0]?.diagnostic?.body, 'PRIVATE_BODY')
    assert.equal(saved?.exception?.entries[0]?.message, 'Request timed out.')
    assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_TRACE|initial/)
    const persisted = await runs.events.getTimeline(owner, task.id, failedRunId)
    assert.deepEqual(persisted.find(event => event.type === 'run_failed')?.data,
      { error: '模型请求超时，请稍后重试', diagnosticAvailable: true })
    await tasks.retry(task.id)
    await waitFor(() => started.length === 2)
    const retryRunId = (await manager.getTask(task.id))!.activeRunId!
    assert.notEqual(retryRunId, failedRunId)
    assert.equal(await diagnosticStore.get(owner, { taskId: task.id, runId: retryRunId }), null)
    assert.equal((await queue.view(task.id)).paused, false)
    assert.deepEqual(await conversations.continue({ taskId: task.id, messageId: 'later', prompt: 'follow-up' }), { queued: true })
    gates.get((await manager.getTask(task.id))!.activeRunId!)!()
    await waitFor(() => started.length === 3)
    assert.deepEqual(started, ['initial', 'initial', 'follow-up'])
    gates.get('later')!()
    await waitFor(async () => !runtime.hasConversationRun(task.id) && (await queue.view(task.id)).items.length === 0)
    assert.deepEqual(await conversations.continue({ taskId: task.id, messageId: 'idle', prompt: 'run immediately' }), { queued: false })
    await waitFor(() => started.length === 4)
  } finally { queue.stop(); for (const release of gates.values()) release(); await runtime.stopAll(); await rm(root, { recursive: true, force: true }) }
})

test('a failed conversation setup persists the original turn and a diagnostic without starting a worker', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-setup-diagnostic-'))
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  const manager = new TaskManager(root), runs = new TaskRunStore(root), store = new ArrangementDiagnosticStore(root)
  await manager.initialize(); await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
  const task = await manager.createTask('setup', 'initial', join(root, 'workspace'), 'employee')
  let workersCreated = 0
  const runtime = new TaskRuntime({ taskManager: manager, taskRunStore: runs,
    resolveEmployee: () => ({ subscriptionId: 'employee', modelId: 'model', gatewayUrl: 'http://unused' }),
    getRefreshToken: () => 'fixture', onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() {},
    arrangementDiagnostics: new ArrangementDiagnosticService({ scope: { currentScope: () => manager.getCurrentUserScope() },
      store, authorizationRevision: () => 0, clientVersion: '0.5.6' }),
    attachmentInputs: {
      async describeTaskInputs() { return [] },
      async resolveTaskInputs() { throw new Error('ATTACHMENT_INTEGRITY_MISMATCH') },
      async resolvePlannerMaterials() { return [] },
    },
    createWorker: () => { workersCreated++; throw new Error('Unexpected worker creation') },
  })
  try {
    const sessionFile = join(root, 'previous-session.jsonl')
    await writeFile(sessionFile, '{}\n')
    const context = new ConversationContextStore(runs.getTaskDir(owner, task.id))
    await context.setSharedSession({ sessionId: 'shared', sessionFile, lastRunId: 'previous', updatedAt: 1 })
    await runtime.continueConversation(task.id, 'Check attachment', { attachmentRefs: [{ attachmentId: 'missing', sha256: 'a'.repeat(64) }] })
    await waitFor(async () => (await manager.getTask(task.id))?.status === 'failed' && !runtime.hasConversationRun(task.id))
    assert.equal(workersCreated, 0)
    const [run] = await runs.list(owner, task.id)
    assert.equal(run?.outcome, 'failed')
    const diagnostic = await store.get(owner, { taskId: task.id, runId: run!.id })
    assert.equal(diagnostic?.phase, 'input-read')
    assert.equal(diagnostic?.reason, 'ATTACHMENT_INTEGRITY_MISMATCH')
    const messages = await context.listMessages()
    assert.ok(messages.some(message => message.role === 'user' && message.runId === run?.id))
    const timeline = await runs.events.getTimeline(owner, task.id, run!.id)
    assert.equal((timeline.find(event => event.type === 'run_failed')?.data as { diagnosticAvailable?: boolean })?.diagnosticAvailable, true)
  } finally { await runtime.stopAll(); await rm(root, { recursive: true, force: true }) }
})

test('real conversation runs drain FIFO only after disposal, pause on failure and resume the failed prompt with its knowledge', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-queue-runtime-'))
  const scope = { memberId: 'member', enterpriseId: 'enterprise' }
  const manager = new TaskManager(root), runs = new TaskRunStore(root)
  await manager.initialize(); await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
  const task = await manager.createTask('queue', 'initial', join(root, 'workspace'), 'employee')
  const started: string[] = [], disposed: string[] = []
  const attachmentOnlyRef = { attachmentId: 'attachment-two', sha256: 'b'.repeat(64) }
  const attachmentOnly = { ...attachmentOnlyRef, displayName: 'clip.mp4', mediaType: 'video/mp4', byteLength: 16, extractionStatus: 'not-required' }
  const inputRefs: unknown[] = []
  const gates = new Map<string, () => void>()
  let failOne = true
  const runtime: TaskRuntime = new TaskRuntime({ taskManager: manager, taskRunStore: runs,
    resolveEmployee: () => ({ subscriptionId: 'employee', modelId: 'model', gatewayUrl: 'http://unused' }),
    getRefreshToken: () => 'fixture', onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() {},
    attachmentInputs: {
      async describeTaskInputs() { return [] },
      async resolveTaskInputs(_scope, _taskId, refs) {
        inputRefs.push(structuredClone(refs))
        return { attachments: refs.some(ref => 'attachmentId' in ref && ref.attachmentId === attachmentOnlyRef.attachmentId) ? [attachmentOnly] : [], images: [], digest: '' }
      },
      async resolvePlannerMaterials() { return [] },
    },
    onConversationSettled: (id, runId) => queue.settled(id, runId),
    createWorker: options => {
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const id = options.context.runId
      gates.set(id, release)
      return { async run(prompt) {
        if (started.length) assert.equal(disposed.length, started.length, 'previous worker must be disposed before next starts')
        const userPrompt = prompt.split('\n\n【', 1)[0]!
        if (id === 'message-two') assert.match(prompt, /【本轮输入】用户只发送了附件/)
        started.push(userPrompt)
        await mkdir(options.context.sessionDir, { recursive: true })
        const file = join(options.context.sessionDir, 'session.jsonl')
        await writeFile(file, '{}\n')
        await options.onSessionCreated?.({ sessionId: 'shared', sessionFile: file })
        await gate
        if (userPrompt === 'one' && failOne) { failOne = false; throw new Error('Request timed out.') }
      }, async abort() { release() }, async dispose() { disposed.push(id) } }
    },
  })
  const queue: ConversationQueueService = new ConversationQueueService({ scope: { currentScope: () => manager.getCurrentUserScope() },
    store: new ConversationQueueStore(root), getTask: id => manager.getTask(id),
    isBusy: id => runtime.hasConversationRun(id),
    start: (id, entry, signal) => runtime.continueConversation(id, entry.prompt, { runId: entry.runId, signal, knowledge: entry.knowledge, attachmentRefs: entry.attachmentRefs }),
    retry: (id, signal) => runtime.retryTask(id, { conversation: true, signal }),
  })
  try {
    await runtime.executeTask(task.id, { conversation: true })
    await waitFor(() => started.length === 1)
    const firstRefs = [{ attachmentId: 'attachment-one', sha256: 'a'.repeat(64) }]
    const secondRefs = [attachmentOnlyRef]
    await queue.enqueue(task.id, { id: 'message-one', prompt: 'one' }, async () => ({ knowledge: { mode: 'none', knowledgeBaseIds: [] }, attachmentRefs: firstRefs }))
    await queue.enqueue(task.id, { id: 'message-two', prompt: '' }, async () => ({ attachmentRefs: secondRefs, attachmentNames: [attachmentOnly.displayName] }))
    assert.deepEqual(started, ['initial'])
    assert.equal((await manager.getTask(task.id))?.status, 'running', 'enqueue must never reset the current run state')
    gates.get((await manager.getTask(task.id))!.activeRunId!)!()
    await waitFor(() => started.length === 2)
    gates.get('message-one')!()
    await waitFor(async () => (await queue.view(task.id)).paused)
    assert.deepEqual(started, ['initial', 'one'])
    await queue.resume(task.id)
    await waitFor(() => started.length === 3)
    const retryRun = (await manager.getTask(task.id))!.activeRunId!
    assert.notEqual(retryRun, 'message-one')
    assert.deepEqual((await runs.get(scope, task.id, retryRun))?.knowledge, { mode: 'none', knowledgeBaseIds: [] })
    gates.get(retryRun)!()
    await waitFor(() => started.length === 4)
    assert.deepEqual(started, ['initial', 'one', 'one', ''])
    assert.deepEqual(inputRefs, [firstRefs, firstRefs, secondRefs], 'each turn and retry must use its own immutable attachment references')
    const persisted = await new ConversationContextStore(runs.getTaskDir(scope, task.id)).listMessages()
    const uploaded = persisted.find(message => message.role === 'user' && message.runId === 'message-two')
    assert.equal(uploaded?.content, '')
    assert.deepEqual(uploaded?.attachmentRefs, secondRefs)
    const stop = () => runtime.cancelTask(task.id)
    await queue.enqueue(task.id, { id: 'message-three', prompt: 'three' }, async () => ({}))
    const confirmation = await queue.cancel(task.id, stop, null)
    assert.equal(confirmation?.count, 1)
    assert.equal((await manager.getTask(task.id))?.status, 'running')
    await queue.enqueue(task.id, { id: 'message-four', prompt: 'four' }, async () => ({}))
    const changed = await queue.cancel(task.id, stop, confirmation!.token)
    assert.equal(changed?.count, 2)
    assert.equal((await queue.view(task.id)).items.length, 2)
    assert.equal(await queue.cancel(task.id, stop, changed!.token), undefined)
    assert.equal((await queue.view(task.id)).items.length, 0)
    await assert.rejects(queue.cancel(task.id, async () => assert.fail('Stale confirmation must not stop the task'), changed!.token), error => {
      const result = toEnvelope(error, { feedbackOperation: 'workStop' })
      assert.equal(result.code, 'CONFLICT')
      assert.match(result.message, /消息已变化.*确认最新范围/)
      return true
    })
    let directStops = 0
    assert.equal(await queue.cancel(task.id, async () => { directStops++ }, null), undefined)
    assert.equal(directStops, 1)
  } finally { queue.stop(); for (const release of gates.values()) release(); await runtime.stopAll(); await rm(root, { recursive: true, force: true }) }
})

test('logout during initial-turn retry authorization cannot admit a late run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-queue-retry-'))
  const manager = new TaskManager(root)
  await manager.initialize(); await manager.setCurrentUser('member', 'enterprise')
  const task = await manager.createTask('retry', 'initial', join(root, 'workspace'), 'employee')
  await manager.updateTaskStatus(task.id, 'failed')
  let authorize!: () => void
  const gate = new Promise<void>(resolve => { authorize = resolve })
  let entered = false, started = false
  const runtime = new TaskRuntime({ taskManager: manager,
    resolveEmployee: () => ({ subscriptionId: 'employee', modelId: 'model', gatewayUrl: 'http://unused' }),
    authorizeEmployee: async () => { entered = true; await gate; return { subscriptionId: 'employee', modelId: 'model', gatewayUrl: 'http://unused' } },
    getRefreshToken: () => 'fixture', onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() {},
    createWorker: () => { started = true; return { async run() {}, async abort() {}, async dispose() {} } },
  })
  const controller = new AbortController()
  try {
    const retry = runtime.retryTask(task.id, { conversation: true, signal: controller.signal })
    const rejected = assert.rejects(retry)
    await waitFor(() => entered)
    controller.abort(); authorize()
    await rejected
    assert.equal((await manager.getTask(task.id))?.activeRunId, null)
    assert.equal(started, false)
  } finally { authorize(); await runtime.stopAll(); await rm(root, { recursive: true, force: true }) }
})

test('deleting a queued message right as it starts interrupts the run and rolls back context cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-queue-delete-race-'))
  const workspace = join(root, 'workspace'), data = join(root, 'data')
  await mkdir(workspace)
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  const manager = new TaskManager(data), runs = new TaskRunStore(data)
  await manager.initialize()
  await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
  const employee = { subscriptionId: 'employee', modelId: 'model', gatewayUrl: 'http://unused' }
  const task = await manager.createTask('delete race', 'initial prompt', workspace, employee.subscriptionId)
  const firstDone = scriptJobDeferred<void>()
  const secondStarted = scriptJobDeferred<void>()
  const secondRelease = scriptJobDeferred<void>()
  let secondAborted = false
  let secondRolledBack = false
  let secondCompleted = false
  const runtime: TaskRuntime = new TaskRuntime({
    taskManager: manager,
    taskRunStore: runs,
    userDataDir: data,
    getTaskWorkspaceRoot: () => workspace,
    resolveEmployee: () => employee,
    authorizeEmployee: async () => employee,
    getRefreshToken: () => 'fixture',
    onAuthenticationRequired() {},
    onEvent() {},
    onApprovalRequest() {},
    onConversationSettled: (id, runId) => queue.settled(id, runId),
    createWorker: options => ({
      async run() {
        const ctx = options.context
        if (ctx.runId === 'to-delete') {
          secondStarted.resolve()
          await secondRelease.promise
          if (!secondAborted) secondCompleted = true
          return
        }
        await mkdir(ctx.sessionDir, { recursive: true })
        const file = join(ctx.sessionDir, 'session.jsonl')
        await writeFile(file, '{}\n')
        await options.onSessionCreated?.({ sessionId: 'shared', sessionFile: file })
        await firstDone.promise
      },
      async abort() {
        if (options.context.runId === 'to-delete') {
          secondAborted = true
          secondRelease.resolve()
        }
      },
      async discardCurrentTurnFromContext() {
        if (options.context.runId === 'to-delete') secondRolledBack = true
      },
      async dispose() {},
    }),
  })
  const queue: ConversationQueueService = new ConversationQueueService({
    scope: { currentScope: () => manager.getCurrentUserScope() },
    store: new ConversationQueueStore(data),
    getTask: id => manager.getTask(id),
    isBusy: id => runtime.hasConversationRun(id),
    interruptCurrent: (id, runId, mode) => runtime.interruptConversation(id, runId, mode),
    start: (id, entry, signal) => runtime.continueConversation(id, entry.prompt, { runId: entry.runId, signal }),
    retry: (id, signal) => runtime.retryTask(id, { conversation: true, signal }),
  })
  try {
    await runtime.executeTask(task.id, { conversation: true })
    await queue.enqueue(task.id, { id: 'to-delete', prompt: '不要执行这条' }, async () => ({}))
    firstDone.resolve()
    await secondStarted.promise

    // User clicks delete just after the backend transitioned the queued item to active.
    const view = await queue.remove(task.id, 'to-delete')
    assert.equal(secondAborted, true)
    assert.equal(secondRolledBack, true)
    assert.equal(secondCompleted, false)
    assert.equal(view.failed, null)
    assert.equal(view.paused, false)
    assert.deepEqual(view.items, [])
    assert.equal((await manager.getTask(task.id))?.activeRunId, null)
  } finally {
    firstDone.resolve()
    secondRelease.resolve()
    queue.stop()
    await runtime.stopAll()
    await rm(root, { recursive: true, force: true })
  }
})

test('priority send-now preserves partial reply context instead of discarding the interrupted turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-queue-steer-'))
  const workspace = join(root, 'workspace'), data = join(root, 'data')
  await mkdir(workspace)
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  const manager = new TaskManager(data), runs = new TaskRunStore(data)
  await manager.initialize()
  await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
  const employee = { subscriptionId: 'employee', modelId: 'model', gatewayUrl: 'http://unused' }
  const task = await manager.createTask('steer context', '请列三点方案', workspace, employee.subscriptionId)
  const firstStreaming = scriptJobDeferred<void>()
  const firstRelease = scriptJobDeferred<void>()
  const steerDone = scriptJobDeferred<void>()
  let preservedPartial: string | undefined
  let discarded = false
  const runtime: TaskRuntime = new TaskRuntime({
    taskManager: manager,
    taskRunStore: runs,
    userDataDir: data,
    getTaskWorkspaceRoot: () => workspace,
    resolveEmployee: () => employee,
    authorizeEmployee: async () => employee,
    getRefreshToken: () => 'fixture',
    onAuthenticationRequired() {},
    onEvent() {},
    onApprovalRequest() {},
    onConversationSettled: (id, runId) => queue.settled(id, runId),
    createWorker: options => ({
      async run() {
        const ctx = options.context
        if (ctx.runId === 'steer-msg') {
          await options.onEvent({ taskId: task.id, runId: ctx.runId, subscriptionId: ctx.subscriptionId,
            type: 'text_delta', sequence: 1, occurredAt: Date.now(), data: { text: '好的，已改为先做原型。' } })
          steerDone.resolve()
          return
        }
        await mkdir(ctx.sessionDir, { recursive: true })
        const file = join(ctx.sessionDir, 'session.jsonl')
        await writeFile(file, '{"type":"session","version":3,"id":"shared","timestamp":"2026-01-01T00:00:00.000Z","cwd":"."}\n')
        await options.onSessionCreated?.({ sessionId: 'shared', sessionFile: file })
        await options.onEvent({ taskId: task.id, runId: ctx.runId, subscriptionId: ctx.subscriptionId,
          type: 'text_delta', sequence: 1, occurredAt: Date.now(), data: { text: '第一点：先做需求评审' } })
        firstStreaming.resolve()
        await firstRelease.promise
      },
      async abort() { firstRelease.resolve() },
      async discardCurrentTurnFromContext() { discarded = true },
      async preserveInterruptedTurnInContext(partialText) { preservedPartial = partialText },
      async dispose() {},
    }),
  })
  const queue: ConversationQueueService = new ConversationQueueService({
    scope: { currentScope: () => manager.getCurrentUserScope() },
    store: new ConversationQueueStore(data),
    getTask: id => manager.getTask(id),
    isBusy: id => runtime.hasConversationRun(id),
    interruptCurrent: (id, runId, mode) => runtime.interruptConversation(id, runId, mode),
    start: (id, entry, signal) => runtime.continueConversation(id, entry.prompt, { runId: entry.runId, signal }),
    retry: (id, signal) => runtime.retryTask(id, { conversation: true, signal }),
  })
  try {
    await runtime.executeTask(task.id, { conversation: true })
    await firstStreaming.promise
    await queue.enqueue(task.id, { id: 'steer-msg', prompt: '停，第一点改成先做原型' }, async () => ({}))
    await queue.prioritize(task.id, 'steer-msg')
    await steerDone.promise
    await waitFor(async () => (await manager.getTask(task.id))?.status === 'completed' && !runtime.hasConversationRun(task.id))

    assert.equal(preservedPartial, '第一点：先做需求评审')
    assert.equal(discarded, false)
    const view = await queue.view(task.id)
    assert.equal(view.failed, null)
    assert.equal(view.paused, false)
    assert.deepEqual(view.items, [])
  } finally {
    firstRelease.resolve()
    queue.stop()
    await runtime.stopAll()
    await rm(root, { recursive: true, force: true })
  }
})

test('priority send-now clears startingRuns immediately and records no failure error when worker.run rejects on abort', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-queue-steer-abort-'))
  const workspace = join(root, 'workspace'), data = join(root, 'data')
  await mkdir(workspace)
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  const observedErrors: Array<string | null> = []
  let watchedTaskId = ''
  const manager = new TaskManager(data, {
    taskUpdated(updated) { if (updated.id === watchedTaskId) observedErrors.push(updated.error) },
    taskListUpdated() {},
  }), runs = new TaskRunStore(data)
  await manager.initialize()
  await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
  const employee = { subscriptionId: 'employee', modelId: 'model', gatewayUrl: 'http://unused' }
  const task = await manager.createTask('steer abort error', '先做一份详细分析', workspace, employee.subscriptionId)
  watchedTaskId = task.id
  const firstStarted = scriptJobDeferred<void>()
  const firstAborted = scriptJobDeferred<void>()
  const secondStarted = scriptJobDeferred<void>()
  const secondRelease = scriptJobDeferred<void>()
  const observedEvents: Array<{ type: string; data: unknown }> = []
  const runtime: TaskRuntime = new TaskRuntime({
    taskManager: manager,
    taskRunStore: runs,
    userDataDir: data,
    getTaskWorkspaceRoot: () => workspace,
    resolveEmployee: () => employee,
    authorizeEmployee: async () => employee,
    getRefreshToken: () => 'fixture',
    onAuthenticationRequired() {},
    onEvent(event) { observedEvents.push({ type: event.type, data: event.data }) },
    onApprovalRequest() {},
    onConversationSettled: (id, runId) => queue.settled(id, runId),
    createWorker: options => ({
      async run() {
        const ctx = options.context
        if (ctx.runId === 'steer-now') {
          secondStarted.resolve()
          await secondRelease.promise
          return
        }
        await mkdir(ctx.sessionDir, { recursive: true })
        const file = join(ctx.sessionDir, 'session.jsonl')
        await writeFile(file, '{"type":"session","version":3,"id":"shared","timestamp":"2026-01-01T00:00:00.000Z","cwd":"."}\n')
        await options.onSessionCreated?.({ sessionId: 'shared', sessionFile: file })
        firstStarted.resolve()
        await firstAborted.promise
        throw new Error('Agent run was aborted.')
      },
      async abort() {
        if (options.context.runId !== 'steer-now') firstAborted.resolve()
        else secondRelease.resolve()
      },
      async preserveInterruptedTurnInContext() {},
      async dispose() {},
    }),
  })
  const queue: ConversationQueueService = new ConversationQueueService({
    scope: { currentScope: () => manager.getCurrentUserScope() },
    store: new ConversationQueueStore(data),
    getTask: id => manager.getTask(id),
    isBusy: id => runtime.hasConversationRun(id),
    interruptCurrent: (id, runId, mode) => runtime.interruptConversation(id, runId, mode),
    start: (id, entry, signal) => runtime.continueConversation(id, entry.prompt, { runId: entry.runId, signal }),
    retry: (id, signal) => runtime.retryTask(id, { conversation: true, signal }),
  })
  try {
    await runtime.executeTask(task.id, { conversation: true })
    await firstStarted.promise
    await queue.enqueue(task.id, { id: 'steer-now', prompt: '你是谁' }, async () => ({}))

    await queue.prioritize(task.id, 'steer-now')

    // Turn 2 must already be admitted and dequeued before prioritize() resolves (no startingRuns stall).
    const rightAfterPrioritize = await manager.getTask(task.id)
    assert.equal(rightAfterPrioritize?.activeRunId, 'steer-now')
    assert.equal(rightAfterPrioritize?.error, null)
    const viewRightAfter = await queue.view(task.id)
    assert.deepEqual(viewRightAfter.items, [])
    assert.equal(viewRightAfter.switching, undefined)

    await secondStarted.promise
    secondRelease.resolve()
    await waitFor(async () => (await manager.getTask(task.id))?.status === 'completed' && !runtime.hasConversationRun(task.id))

    const runRecords = await runs.list(owner, task.id)
    const firstRun = runRecords.find(run => run.id !== 'steer-now')
    assert.ok(firstRun)
    assert.equal(firstRun.outcome, 'interrupted')
    assert.equal(firstRun.error, null)
    const timeline = await runs.events.getTimeline(owner, task.id, firstRun.id)
    const interruptedEvents = timeline.filter(event => event.type === 'run_interrupted')
    assert.equal(interruptedEvents.length, 1)
    assert.equal(interruptedEvents[0]?.data, null)
    assert.equal(observedEvents.some(event => event.type === 'run_failure_notice'), false)
    assert.ok(observedErrors.every(error => error === null), `unexpected transient task errors: ${JSON.stringify(observedErrors)}`)
  } finally {
    firstAborted.resolve()
    secondRelease.resolve()
    queue.stop()
    await runtime.stopAll()
    await rm(root, { recursive: true, force: true })
  }
})

test('sending a new message after Turn 1 fails before creating a session starts cleanly without retrying Turn 1', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-queue-after-turn1-fail-'))
  const workspace = join(root, 'workspace'), data = join(root, 'data')
  await mkdir(workspace)
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  const manager = new TaskManager(data), runs = new TaskRunStore(data)
  await manager.initialize()
  await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
  const employee = { subscriptionId: 'employee', modelId: 'model', gatewayUrl: 'http://unused' }
  const task = await manager.createTask('turn1 fail bypass', '旧的报错请求', workspace, employee.subscriptionId)
  const executedPrompts: string[] = []
  let retryCalls = 0
  const runtime: TaskRuntime = new TaskRuntime({
    taskManager: manager,
    taskRunStore: runs,
    userDataDir: data,
    getTaskWorkspaceRoot: () => workspace,
    resolveEmployee: () => employee,
    authorizeEmployee: async () => employee,
    getRefreshToken: () => 'fixture',
    onAuthenticationRequired() {},
    onEvent() {},
    onApprovalRequest() {},
    onConversationSettled: (id, runId) => queue.settled(id, runId),
    createWorker: options => ({
      async run(prompt) {
        const clean = prompt.split('\n\n【', 1)[0]!
        executedPrompts.push(clean)
        if (options.context.runId !== 'fresh-after-fail') {
          throw new Error('Request timed out.')
        }
        await mkdir(options.context.sessionDir, { recursive: true })
        const file = join(options.context.sessionDir, 'session.jsonl')
        await writeFile(file, '{"type":"session","version":3,"id":"fresh","timestamp":"2026-01-01T00:00:00.000Z","cwd":"."}\n')
        await options.onSessionCreated?.({ sessionId: 'fresh', sessionFile: file })
        await options.onEvent({
          taskId: task.id,
          runId: options.context.runId,
          subscriptionId: options.context.subscriptionId,
          type: 'text_delta',
          sequence: 1,
          occurredAt: Date.now(),
          data: { text: '新消息已直接回复' },
        })
      },
      async abort() {},
      async dispose() {},
    }),
  })
  const queue: ConversationQueueService = new ConversationQueueService({
    scope: { currentScope: () => manager.getCurrentUserScope() },
    store: new ConversationQueueStore(data),
    getTask: id => manager.getTask(id),
    isBusy: id => runtime.hasConversationRun(id),
    interruptCurrent: (id, runId, mode) => runtime.interruptConversation(id, runId, mode),
    start: (id, entry, signal) => runtime.continueConversation(id, entry.prompt, { runId: entry.runId, signal }),
    retry: async (id, signal) => {
      retryCalls++
      await runtime.retryTask(id, { conversation: true, signal })
    },
  })
  try {
    await runtime.executeTask(task.id, { conversation: true })
    await waitFor(async () => (await manager.getTask(task.id))?.status === 'failed' && !runtime.hasConversationRun(task.id))

    const sent = await queue.enqueue(task.id, { id: 'fresh-after-fail', prompt: '新的正常问题' }, async () => ({}))
    assert.equal(sent.queued, false)
    await waitFor(async () => (await manager.getTask(task.id))?.status === 'completed' && !runtime.hasConversationRun(task.id))

    assert.equal(retryCalls, 0)
    assert.deepEqual(executedPrompts, ['旧的报错请求', '新的正常问题'])
    const view = await queue.view(task.id)
    assert.equal(view.paused, false)
    assert.equal(view.failed, null)
    assert.deepEqual(view.items, [])
  } finally {
    queue.stop()
    await runtime.stopAll()
    await rm(root, { recursive: true, force: true })
  }
})
