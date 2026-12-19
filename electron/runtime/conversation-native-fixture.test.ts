import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { it, type TestContext } from 'node:test'
import type { ExtensionFactory, ToolCallEventResult, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { TObject } from 'typebox'
import { strToU8, zipSync } from 'fflate'
import { ORIGINAL_DOCUMENT_REPLACE_TOOL, RUN_POWERSHELL_TOOL, RUN_PYTHON_TOOL } from '../../src/shared/python-tool'
import { NATIVE_FIXTURE_EXTERNAL_WRITE } from '../../src/shared/tool-approval'
import { TaskStatus, type ToolAuthorizationRequest } from '../../src/shared/types'
import { selectedAttachmentOriginal } from '../data/attachment-original'
import { effectivePermissionPolicy, type RequestedTaskPermissionPolicy, type WorkPlan } from '../domain/arrangement-plan'
import type { ResolvedAttachmentInput } from '../domain/attachment-input'
import { evaluateToolCall } from '../../pi-extension/guard'
import type { NativeExecutionFixtureRunner } from '../domain/native-execution-fixture'
import type { PiAgentSessionConfig } from '../pi/sdk/pi-agent-runtime'
import { buildExtensions, managedFileTools, pythonTool, sessionToolOptions } from '../pi/sdk/pi-coding-agent-adapter'
import { SharedPiSession } from '../pi/sdk/pi-shared-session'
import { PiTaskWorker } from '../pi/sdk/pi-task-worker'
import { TaskManager } from './task-manager'
import { TaskRuntime } from './task-runtime'
import { bindConversationPythonBackend, bindConversationScriptBackend } from './conversation-script-runtime'
import type { StagedScriptBroker } from './windows-script-broker'

type Invoke = (input: unknown, signal?: AbortSignal) => Promise<unknown>
type ToolContext = { invoke: Invoke; execute: Invoke; config: PiAgentSessionConfig; definition?: ToolDefinition }
const externalTarget = 'C:\\fixture\\outside\\sample.bin'

function syntheticDocx(value: string): Buffer {
  return Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${value}</w:t></w:r></w:p></w:body></w:document>`),
  }))
}

async function fixture(t: TestContext, prompt: (tools: ToolContext) => Promise<void>, options: {
  enabled?: boolean
  permission?: RequestedTaskPermissionPolicy
  confirmed?: boolean
  kind?: 'legacy-task' | 'scheduled'
  runnerError?: boolean
  candidate?: StagedScriptBroker
  powerShell?: boolean
  inputBytes?: Buffer
  target?: string
  documentLocation?: 'workspace' | 'outside'
  approve?: (request: ToolAuthorizationRequest, runtime: TaskRuntime, manager: TaskManager) => void
} = {}) {
  const base = await realpath(tmpdir())
  const root = await mkdtemp(join(base, 'csep-chat-execution-fixture-'))
  const manager = new TaskManager(root)
  const workspace = join(root, 'workspace')
  const owner = { memberId: 'member-fixture', enterpriseId: 'enterprise-fixture' }
  const employee = { subscriptionId: 'employee-fixture', modelId: 'model-fixture', gatewayUrl: 'http://fixture.invalid' }
  await mkdir(workspace)
  if (options.inputBytes) await writeFile(join(workspace, 'test-input.bin'), options.inputBytes)
  const originalSource = syntheticDocx('original')
  const originalPath = join(options.documentLocation === 'workspace' ? workspace : root, 'sample.docx')
  const attachment: ResolvedAttachmentInput | undefined = options.documentLocation ? await (async () => {
    await writeFile(originalPath, originalSource)
    const originalFile = await selectedAttachmentOriginal(originalPath)
    assert.ok(originalFile)
    return { attachmentId: 'sample', sha256: 'a'.repeat(64), displayName: 'sample.docx',
      mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      byteLength: originalSource.length, extractionStatus: 'complete', originalFile }
  })() : undefined
  await manager.initialize()
  await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
  const task = await manager.createTask('Synthetic chat', 'Execute a fixed test', workspace, employee.subscriptionId,
    options.kind === 'scheduled' ? { id: 'task-fixture', origin: { definitionId: 'schedule-fixture', occurrenceId: 'occurrence-fixture' } } : undefined)
  const plan: WorkPlan = {
    id: task.id, owner, schemaVersion: 1, sourceDraftId: 'draft', sourceDraftRevision: 1, planHash: 'hash', createdAt: Date.now(),
    mode: 'conversation', title: task.title, goal: task.prompt, confirmedInputs: [], nodes: [], workspace: { mode: 'shared', path: null },
    conversation: { participants: [{ subscriptionId: employee.subscriptionId, modelId: employee.modelId }], activeSubscriptionId: employee.subscriptionId },
    permissions: effectivePermissionPolicy(options.permission ?? { preset: 'workspace-edit' }),
    ...(attachment ? { inputSnapshot: { snapshotId: 'snapshot', inputDigest: '', attachments: [
      { attachmentId: attachment.attachmentId, sha256: attachment.sha256 },
    ] } } : {}),
  }
  const requests: ToolAuthorizationRequest[] = []
  const executions: Array<Parameters<NativeExecutionFixtureRunner>[0]> = []
  let promptError: unknown
  let promptCalls = 0
  const adapter = new SharedPiSession({ async createSession(config) {
    const definitions = new Map<string, ToolDefinition>()
    const hooks: Array<(event: { toolName: string }) => Promise<ToolCallEventResult | undefined>> = []
    const available = sessionToolOptions(config.toolPolicy, config.disableTools, [], [], [], false, false, false, true).tools ?? []
    if (config.executePowerShell) available.push(RUN_POWERSHELL_TOOL)
    const api = {
      on(event: string, handler: typeof hooks[number]) { if (event === 'tool_call') hooks.push(handler) },
      registerTool(tool: ToolDefinition) { definitions.set(tool.name, tool) },
      getActiveTools() { return available },
    } as unknown as Parameters<ExtensionFactory>[0]
    // Always offer a dummy WASI executable here so an incorrect fallback would register the old schema.
    for (const factory of buildExtensions(config, { tools: [], permissions: new Map(), dispose: async () => {} }, 'wasi-not-executed')) await factory(api)
    const toolName = options.powerShell ? RUN_POWERSHELL_TOOL : RUN_PYTHON_TOOL
    const definition = definitions.get(toolName)
    const execute: Invoke = async (input, signal) => {
      assert.ok(definition)
      return definition.execute('fixture', input, signal, undefined, {} as never)
    }
    const invoke: Invoke = async (input, signal) => {
      for (const hook of hooks) {
        const result = await hook({ toolName })
        if (result?.block) throw new Error(result.reason ?? 'Tool call blocked by extension.')
      }
      return execute(input, signal)
    }
    return { sessionId: 'synthetic', sessionFile: null, subscribe: () => () => {}, async abort() {}, async dispose() {}, async prompt() {
      promptCalls++
      try { await prompt({ invoke, execute, config, definition }) }
      catch (error) { promptError = error; throw error }
    } }
  } })
  const runtime = new TaskRuntime({
    taskManager: manager, getTaskWorkspaceRoot: () => workspace,
    workPlanStore: options.kind ? undefined : { get: async () => plan, save: async () => {} },
    attachmentInputs: attachment ? {
      describeTaskInputs: async () => [attachment],
      resolveTaskInputs: async () => ({ attachments: [attachment], images: [], digest: '' }),
      resolvePlannerMaterials: async () => [],
    } : undefined,
    getRefreshToken: () => 'fixture', onAuthenticationRequired() {}, onEvent() {}, resolveEmployee: () => employee,
    onApprovalRequest(request) { requests.push(request); options.approve?.(request, runtime, manager) },
    conversationPythonBackend: options.candidate && bindConversationPythonBackend(manager, options.candidate),
    conversationPowerShellBackend: options.powerShell && options.candidate ? bindConversationScriptBackend(manager, options.candidate, 'powershell') : undefined,
    nativeExecutionFixture: options.enabled === false ? undefined : {
      externalTarget: options.target ?? externalTarget,
      workspaceTarget: join(workspace, 'sample.bin'),
      async run(input) {
        input.signal.throwIfAborted()
        executions.push(input)
        if (options.runnerError) throw new Error('Fixture executor unavailable.')
      },
    },
    createWorker: worker => new PiTaskWorker({ ...worker, sessionAdapter: adapter,
      createTokenManager: () => ({ async initialize() {}, async getValidToken() { return 'fixture' }, stop() {} }),
    }),
  })
  t.after(async () => {
    try { await runtime.stopAll(); await adapter.dispose() }
    finally {
      const checkedRoot = await realpath(root)
      assert.equal(dirname(checkedRoot), base)
      assert.equal(checkedRoot, root)
      await rm(checkedRoot, { recursive: true, force: true })
    }
  })
  await runtime.executeTask(task.id, { conversation: options.kind !== 'legacy-task', fullFileAccess: options.confirmed })
  return { requests, executions, manager, task, runtime, workspace, originalPath, originalSource, async settled() {
    const until = Date.now() + 5_000
    while (runtime.hasConversationRun(task.id)) {
      assert.ok(Date.now() < until, 'Synthetic chat did not settle.')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    if (promptError) throw promptError
    assert.equal(promptCalls, 1)
  } }
}

const read = { operation: 'read' }
const writeWorkspace = { operation: 'write-workspace' }
const writeExternal = { operation: 'write-external' }

it('preserves the WASI schema by default and for excluded task routes', async t => {
  for (const options of [{ enabled: false }, { kind: 'legacy-task' }, { kind: 'scheduled' }] as const) {
    const chat = await fixture(t, async ({ config, definition }) => {
      assert.equal(config.nativeExecutionFixture, undefined)
      assert.ok(definition && 'code' in (definition.parameters as TObject).properties)
    }, options)
    await chat.settled()
    assert.deepEqual(chat.requests, [])
    assert.deepEqual(chat.executions, [])
  }
})

it('routes a real Python tool request to the candidate and publishes only after a successful terminal result', async t => {
  const bytes = Buffer.from([13, 0, 27])
  let stage: string | undefined
  const chat = await fixture(t, async ({ config, invoke }) => {
    assert.ok(config.executePython)
    await assert.rejects(invoke({ purpose: 'Invalid request', code: '' }))
    assert.equal(stage, undefined)
    const response = await invoke({ purpose: 'Copy test bytes', code: 'arbitrary Python source', inputs: [{ path: 'test-input.bin', name: 'seed.bin', mode: 'raw' }], outputDir: '.' })
    assert.equal((response as { details: { isError: boolean } }).details.isError, false)
  }, { enabled: false, permission: { preset: 'workspace-edit' }, async candidate(engine, code, layout, assertActive, signal) {
    assertActive()
    signal?.throwIfAborted()
    stage = layout.root
    assert.equal(engine, 'python')
    assert.equal(code, 'arbitrary Python source')
    assert.deepEqual(await readFile(join(layout.inputs, 'seed.bin')), bytes)
    await writeFile(join(layout.outputs, 'test-output.bin'), bytes)
    return { state: 'reaped', execution: { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false } }
  }, inputBytes: bytes })
  await chat.settled()
  assert.deepEqual(await readFile(join(chat.workspace, 'test-output.bin')), bytes)
  assert.ok(stage)
  await assert.rejects(readdir(stage), { code: 'ENOENT' })
})

it('routes desktop PowerShell through the effective grant and normal task file approval', async t => {
  for (const { preset, confirmed, saved, mode, asks } of [
    { preset: 'read-only', confirmed: false, saved: false, mode: 'staged', asks: true },
    { preset: 'read-only', confirmed: false, saved: true, mode: 'staged', asks: true },
    { preset: 'workspace-edit', confirmed: false, saved: true, mode: 'staged', asks: false },
    { preset: 'full-local', confirmed: false, saved: true, mode: 'staged', asks: false },
    { preset: 'full-local', confirmed: true, saved: true, mode: 'full-local', asks: false },
  ] as const) {
    const bytes = Buffer.from([8, 0, 90])
    const chat = await fixture(t, async ({ config, invoke }) => {
      assert.ok(config.executePowerShell)
      const result = await invoke({ purpose: 'Publish synthetic bytes', code: 'Write-Output ready', outputDir: '.' })
      assert.equal((result as { details: { isError: boolean } }).details.isError, !saved)
    }, { enabled: false, powerShell: true, permission: { preset }, confirmed,
      async candidate(engine, _code, layout, assertActive, signal, access) {
        assertActive()
        signal?.throwIfAborted()
        assert.equal(engine, 'powershell')
        assert.equal(access, mode)
        await writeFile(join(layout.outputs, 'result.bin'), bytes)
        return { state: 'reaped', execution: { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false } }
      }, approve(request, runtime) {
        assert.equal(request.toolName, 'file_edit_once')
        assert.equal(runtime.respondToApproval({ requestId: request.requestId, approved: saved }), true)
      } })
    await chat.settled()
    assert.deepEqual(chat.requests.map(request => request.toolName), asks ? ['file_edit_once'] : [])
    const path = join(chat.workspace, 'result.bin')
    if (saved) assert.deepEqual(await readFile(path), bytes)
    else await assert.rejects(readFile(path), { code: 'ENOENT' })
  }
})

it('blocks publication on an unknown candidate terminal and retains its stage without using WASI', async t => {
  let stage: string | undefined
  const chat = await fixture(t, async ({ invoke }) => {
    await assert.rejects(invoke({ purpose: 'Try to publish', code: 'pass', outputDir: '.' }), /termination could not be verified/)
  }, { enabled: false, async candidate(_engine, _code, layout) {
    stage = layout.root
    await writeFile(join(layout.outputs, 'unfinished.bin'), 'unfinished')
    return { state: 'reap-unknown', error: new Error('Native script termination could not be verified.') }
  } })
  await chat.settled()
  await assert.rejects(readFile(join(chat.workspace, 'unfinished.bin')), { code: 'ENOENT' })
  assert.ok(stage)
  assert.equal(await readFile(join(stage, 'execution-copy', 'outputs', 'unfinished.bin'), 'utf8'), 'unfinished')
})

it('propagates tool cancellation to the candidate and never publishes its output', async t => {
  const stop = new AbortController()
  let stage: string | undefined
  const chat = await fixture(t, async ({ invoke }) => {
    const response = await invoke({ purpose: 'Cancel test execution', code: 'pass', outputDir: '.' }, stop.signal)
    assert.equal((response as { details: { isError: boolean } }).details.isError, true)
  }, { enabled: false, async candidate(_engine, _code, layout, assertActive, signal) {
    assertActive()
    stage = layout.root
    await writeFile(join(layout.outputs, 'cancelled.bin'), 'unfinished')
    stop.abort()
    assert.equal(signal?.aborted, true)
    return { state: 'reaped', execution: { status: 'cancelled', exitCode: 122, stdout: '', stderr: '', truncated: false } }
  } })
  await chat.settled()
  await assert.rejects(readFile(join(chat.workspace, 'cancelled.bin')), { code: 'ENOENT' })
  assert.ok(stage)
  await assert.rejects(readdir(stage), { code: 'ENOENT' })
})

it('uses staged Python for ordinary legacy tasks without granting direct host access', async t => {
  const bytes = Buffer.from([1, 0, 255])
  let calls = 0
  const chat = await fixture(t, async ({ config, invoke }) => {
    assert.ok(config.executePython && config.scriptLifetime)
    assert.equal(config.toolPolicy?.fileAccess, 'workspace')
    assert.equal(config.executePowerShell, undefined)
    const outside = await invoke({ purpose: 'Try outside save', code: 'pass', output: { name: 'test-output.bin', path: '../outside.bin' } })
    assert.equal((outside as { details: { isError: boolean } }).details.isError, true)
    assert.equal(calls, 0)
    const response = await invoke({ purpose: 'Copy workspace bytes', code: 'pass',
      inputs: [{ path: 'test-input.bin', name: 'seed.bin', mode: 'raw' }], outputDir: '.' })
    assert.equal((response as { details: { isError: boolean } }).details.isError, false)
  }, { kind: 'legacy-task', enabled: false, inputBytes: bytes,
    async candidate(engine, _code, layout, assertActive, _signal, access) {
      assertActive()
      calls++
      assert.equal(engine, 'python')
      assert.equal(access, 'staged')
      assert.deepEqual(await readFile(join(layout.inputs, 'seed.bin')), bytes)
      await writeFile(join(layout.outputs, 'test-output.bin'), bytes)
      return { state: 'reaped', execution: { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false } }
    } })
  await chat.settled()
  assert.equal(calls, 1)
  assert.deepEqual(chat.requests, [])
  assert.deepEqual(await readFile(join(chat.workspace, 'test-output.bin')), bytes)
  await assert.rejects(readFile(join(chat.workspace, '../outside.bin')), { code: 'ENOENT' })
})

it('keeps WASI for legacy tasks without native admission and for old scheduled tasks', async t => {
  for (const options of [{ kind: 'legacy-task' }, { kind: 'scheduled', async candidate() { assert.fail('Unexpected candidate execution') } }] as const) {
    const chat = await fixture(t, async ({ config, definition }) => {
      assert.equal(config.executePython, undefined)
      assert.ok(definition && 'code' in (definition.parameters as TObject).properties)
    }, { ...options, enabled: false })
    await chat.settled()
  }
})

it('keeps WASI available when managed path rules exclude the native backends', async t => {
  for (const paths of [{ allowedPaths: ['input'] }, { deniedPaths: ['private'] }]) {
    const chat = await fixture(t, async ({ config, definition }) => {
      assert.equal(config.executePython, undefined)
      assert.equal(config.executePowerShell, undefined)
      assert.ok(definition && 'code' in (definition.parameters as TObject).properties)
    }, { enabled: false, permission: { preset: 'workspace-edit', ...paths },
      async candidate() { assert.fail('Unexpected candidate execution') } })
    await chat.settled()
    assert.deepEqual(chat.requests, [])
    assert.deepEqual(chat.executions, [])
  }
})

it('binds the native candidate to a desktop turn with a confirmed full access grant', async t => {
  const chat = await fixture(t, async ({ config }) => {
    assert.equal(config.toolPolicy?.fileAccess, 'local')
    assert.ok(config.executePython)
  }, { enabled: false, permission: { preset: 'full-local' }, confirmed: true,
    async candidate() { assert.fail('Selecting the candidate must not start it') } })
  await chat.settled()
})

it('requires distinct approvals for read-only writes and rejects extra tool arguments', { skip: process.platform !== 'win32' }, async t => {
  const chat = await fixture(t, async ({ invoke }) => {
    assert.deepEqual((await invoke(read) as { details: unknown }).details, { status: 'completed' })
    await invoke(writeWorkspace)
    await assert.rejects(invoke(writeExternal), /not approved for this call/)
    await assert.rejects(invoke({ ...read, code: 'not accepted' }))
    await assert.rejects(invoke({ ...read, path: 'not accepted' }))
  }, { permission: { preset: 'read-only' }, confirmed: true, approve(request, runtime) {
    assert.equal(runtime.respondToApproval({ requestId: request.requestId,
      approved: (request.input as { location?: string }).location === 'workspace' }), true)
  } })
  await chat.settled()
  assert.equal((await chat.manager.getTask(chat.task.id))?.status, TaskStatus.COMPLETED)
  assert.deepEqual(chat.requests.map(request => request.input), [
    { operation: 'replace-existing', location: 'workspace', target: join(chat.workspace, 'sample.bin') },
    { operation: 'replace-existing', target: externalTarget },
  ])
  assert.equal(new Set(chat.requests.map(request => request.requestId)).size, 2)
  assert.deepEqual(chat.executions.map(x => [x.operation, x.access]), [['read', 'read-only'], ['write-workspace', 'approved-workspace']])
})

it('runs workspace writes directly, but requires a fresh approval for each outside write', async t => {
  const seen: string[] = []
  const chat = await fixture(t, async ({ invoke }) => {
    await invoke(writeWorkspace)
    await invoke(writeExternal)
    await assert.rejects(invoke(writeExternal), /not approved for this call/)
  }, { permission: { preset: 'full-local' }, approve(request, runtime) {
    const first = seen.at(0)
    if (first) assert.equal(runtime.respondToApproval({ requestId: first, approved: true }), false)
    seen.push(request.requestId)
    assert.equal(runtime.respondToApproval({ requestId: request.requestId, approved: !first }), true)
  } })
  await chat.settled()
  assert.deepEqual(chat.executions.map(x => [x.operation, x.access]), [['write-workspace', 'workspace'], ['write-external', 'approved-external']])
  assert.deepEqual(chat.executions.map(x => x.externalTarget), [undefined, externalTarget])
  assert.equal(new Set(seen).size, 2)
  for (const request of chat.requests) {
    assert.equal(request.taskId, chat.task.id)
    assert.equal(request.runId, chat.executions[0].runId)
    assert.equal(request.toolName, NATIVE_FIXTURE_EXTERNAL_WRITE)
    assert.deepEqual(request.input, { operation: 'replace-existing', target: externalTarget })
  }
})

it('does not ask again for an outside write under confirmed full access', async t => {
  const chat = await fixture(t, async ({ invoke }) => { await invoke(writeExternal) },
    { permission: { preset: 'full-local' }, confirmed: true })
  await chat.settled()
  assert.deepEqual(chat.requests, [])
  assert.deepEqual(chat.executions.map(x => x.access), ['full-local'])
})

for (const scenario of [
  { name: 'read-only workspace refused', preset: 'read-only', location: 'workspace', saved: false, requests: 1, confirmed: true },
  { name: 'read-only workspace approved', preset: 'read-only', location: 'workspace', saved: true, requests: 1 },
  { name: 'read-only outside approved', preset: 'read-only', location: 'outside', saved: true, requests: 1 },
  { name: 'workspace direct', preset: 'workspace-edit', location: 'workspace', saved: true, requests: 0 },
  { name: 'outside refused', preset: 'workspace-edit', location: 'outside', saved: false, requests: 1 },
  { name: 'outside approved', preset: 'workspace-edit', location: 'outside', saved: true, requests: 1 },
  { name: 'saved full access without a current grant', preset: 'full-local', location: 'outside', saved: false, requests: 1 },
  { name: 'full access confirmed for this turn', preset: 'full-local', location: 'outside', saved: true, requests: 0, confirmed: true },
] as const) {
  it(`applies desktop chat permissions to a bound document: ${scenario.name}`, async t => {
    const edited = syntheticDocx('edited')
    let interpreterCalled = false
    const chat = await fixture(t, async ({ config }) => {
      const tool = pythonTool(config, '', async () => {
        interpreterCalled = true
        return { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false, files: new Map(), binaryFile: edited }
      })
      const result = tool.execute('document-call', { purpose: 'Edit attached test document', code: 'pass',
        replaceOriginal: { path: '@original/sample', name: 'sample.docx' } }, undefined, undefined, {} as never)
      if (scenario.saved) assert.equal((await result).details.isError, false)
      else await assert.rejects(result, /not approved/)
    }, { enabled: false, documentLocation: scenario.location, permission: { preset: scenario.preset },
      confirmed: 'confirmed' in scenario && scenario.confirmed,
      approve(request, runtime) {
        assert.equal(request.toolName, ORIGINAL_DOCUMENT_REPLACE_TOOL)
        assert.equal(runtime.respondToApproval({ requestId: request.requestId, approved: scenario.saved }), true)
      } })
    await chat.settled()
    assert.equal(interpreterCalled, true)
    assert.equal(chat.requests.length, scenario.requests)
    if (scenario.requests) assert.equal((chat.requests[0]?.input as { path: string }).path, chat.originalPath)
    assert.deepEqual(await readFile(chat.originalPath), scenario.saved ? edited : chat.originalSource)
    const backupDir = join(chat.workspace, '原件备份')
    if (scenario.saved) {
      const backups = await readdir(backupDir)
      assert.equal(backups.length, 1)
      assert.deepEqual(await readFile(join(backupDir, backups[0]!)), chat.originalSource)
    } else {
      await assert.rejects(readdir(backupDir), { code: 'ENOENT' })
    }
  })
}

it('requests fresh read-only approval for workspace text creation and each edit', async t => {
  const approvals: ToolAuthorizationRequest[] = []
  const chat = await fixture(t, async ({ config }) => {
    const path = join(config.workspaceDir, 'test.txt')
    const [write, edit] = managedFileTools(config)
    assert.ok(write && edit && config.toolPolicy)
    const writeInput = { path, content: 'first' }
    assert.ok(evaluateToolCall('write', writeInput, config.toolPolicy).allowed)
    await assert.rejects(write.execute('create-refused', writeInput, undefined, undefined, {} as never), /not approved/)
    await assert.rejects(readFile(path), { code: 'ENOENT' })
    await write.execute('create-approved', writeInput, undefined, undefined, {} as never)
    const editInput = { path, edits: [{ oldText: 'first', newText: 'second' }] }
    assert.ok(evaluateToolCall('edit', editInput, config.toolPolicy).allowed)
    await assert.rejects(edit.execute('edit-refused', editInput, undefined, undefined, {} as never), /not approved/)
    assert.equal(await readFile(path, 'utf8'), 'first')
    await edit.execute('edit-approved', editInput, undefined, undefined, {} as never)
    assert.equal(await readFile(path, 'utf8'), 'second')
  }, { enabled: false, permission: { preset: 'read-only' }, approve(request, runtime) {
    assert.equal(request.toolName, 'file_edit_once')
    if (approvals.length) assert.equal(runtime.respondToApproval({ requestId: approvals.at(-1)!.requestId, approved: true }), false)
    approvals.push(request)
    assert.equal(runtime.respondToApproval({ requestId: request.requestId, approved: approvals.length % 2 === 0 }), true)
  } })
  await chat.settled()
  assert.equal(new Set(approvals.map(request => request.requestId)).size, 4)
})

it('cannot select an external target from the tool call or request approval without a fixed target', async t => {
  const chat = await fixture(t, async ({ invoke }) => {
    await assert.rejects(invoke({ ...writeExternal, target: externalTarget }))
    await assert.rejects(invoke(writeExternal), /No fixed target/)
  }, { target: 'relative.bin' })
  await chat.settled()
  assert.deepEqual(chat.requests, [])
  assert.deepEqual(chat.executions, [])
})

it('rejects a tool callback retained after its conversation turn has settled', async t => {
  let stale: ToolContext | undefined
  const chat = await fixture(t, async tools => { stale = tools })
  await chat.settled()
  assert.ok(stale)
  const entries = (await readdir(chat.workspace, { recursive: true })).sort()
  await assert.rejects(stale.invoke(writeExternal), { message: '当前会话授权已失效，工具未执行。' })
  await assert.rejects(stale.execute(writeExternal), { name: 'AbortError' })
  assert.deepEqual(chat.requests, [])
  assert.deepEqual(chat.executions, [])
  assert.deepEqual((await readdir(chat.workspace, { recursive: true })).sort(), entries)
})

it('denies a late approval and never invokes the runner', async t => {
  const chat = await fixture(t, async ({ invoke }) => { await assert.rejects(invoke(writeExternal), /not approved for this call/) }, {
    approve(request, runtime) {
      const date = t.mock.method(Date, 'now', () => request.expiresAt!)
      try { assert.equal(runtime.respondToApproval({ requestId: request.requestId, approved: true }), true) }
      finally { date.mock.restore() }
      assert.equal(runtime.respondToApproval({ requestId: request.requestId, approved: true }), false)
    },
  })
  await chat.settled()
  assert.equal(chat.requests.length, 1)
  assert.deepEqual(chat.executions, [])
})

it('cancels a pending approval and rejects its later response', async t => {
  let cancellation: Promise<void> | undefined
  const chat = await fixture(t, async ({ invoke }) => { await assert.rejects(invoke(writeExternal), { name: 'AbortError' }) }, {
    approve(request, runtime) { cancellation = runtime.cancelTask(request.taskId) },
  })
  await chat.settled()
  assert.ok(cancellation)
  await cancellation
  assert.equal(chat.runtime.respondToApproval({ requestId: chat.requests[0].requestId, approved: true }), false)
  assert.deepEqual(chat.executions, [])
})

it('rejects approval after an identity change even if the same identity returns', async t => {
  let changed: Promise<void> | undefined
  const chat = await fixture(t, async ({ invoke }) => { await assert.rejects(invoke(writeExternal), /scope changed/i) }, {
    approve(request, runtime, manager) {
      const original = manager.getCurrentUserScope()!
      changed = (async () => {
        try {
          await manager.setCurrentUser('other-member', original.enterpriseId)
          await manager.setCurrentUser(original.memberId, original.enterpriseId)
        } finally { runtime.respondToApproval({ requestId: request.requestId, approved: true }) }
      })()
    },
  })
  await chat.settled()
  await changed
  assert.equal(chat.requests.length, 1)
  assert.deepEqual(chat.executions, [])
})

it('fails closed on unsupported path rules or an executor error', async t => {
  const restricted = await fixture(t, async ({ invoke }) => { await assert.rejects(invoke(read), /denied by the current file policy/) },
    { permission: { preset: 'workspace-edit', deniedPaths: ['blocked'] } })
  await restricted.settled()
  assert.deepEqual(restricted.executions, [])
  const unavailable = await fixture(t, async ({ invoke }) => { await assert.rejects(invoke(writeWorkspace), /Fixture executor unavailable/) }, { runnerError: true })
  await unavailable.settled()
  assert.equal(unavailable.executions.length, 1)
  assert.deepEqual(unavailable.requests, [])
})
