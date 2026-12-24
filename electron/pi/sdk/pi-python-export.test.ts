import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { unzipSync, strFromU8 } from 'fflate'
import { validateDeliveryFiles } from '../../data/arrangement-delivery-files'
import { selectedAttachmentOriginal } from '../../data/attachment-original'
import type { PythonExportResult } from '../../data/python-export-store'
import { effectivePermissionPolicy, type ArrangementNode } from '../../domain/arrangement-plan'
import { runtimeFileToolPolicy } from '../../runtime/file-tool-policy'
import { bundledPythonExecutable, type runPython } from '../../runtime/python-runtime'
import { powerShellToolAllowed } from './pi-python-tool'
import { powerShellTool, pythonTool } from './pi-coding-agent-adapter'
import { collectTable } from './browser-table-collection'
import type { PiAgentSessionConfig } from './pi-agent-runtime'
import { ScopedScriptJobs } from '../../runtime/scoped-script-jobs'
import { scriptJobDeferred } from '../../runtime/script-job-manager'
import type { ConversationScriptExecution } from '../../runtime/conversation-script-runtime'

async function fixture(t: TestContext, unattended = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'csep-python-export-test-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspaceDir = join(root, 'work'), guest = join(root, 'guest'), pythonExportStateDir = join(root, 'state')
  await Promise.all([mkdir(workspaceDir), mkdir(guest)])
  const config: PiAgentSessionConfig = {
    runId: 'run', modelId: 'model', gatewayUrl: '', agentDir: root, sessionDir: root, workspaceDir, pythonExportStateDir,
    getAccessToken: async () => '', authorizeTool: async () => !unattended,
    toolPolicy: { ...runtimeFileToolPolicy(undefined, workspaceDir, { unattended }), allowedTools: ['read'] },
  }
  const fake: typeof runPython = async (_executable, _code, _signal, options) => {
    await options?.visitOutputs?.(guest)
    return { files: new Map(), status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false }
  }
  return { config, workspaceDir, root, guest, fake }
}

const request = { purpose: 'Save outputs', code: 'pass', outputDir: '.' }
async function invoke(tool: ReturnType<typeof pythonTool>, input: unknown, id = 'call', signal?: AbortSignal) {
  const { content } = await tool.execute(id, input as never, signal, undefined, {} as never)
  const item = content[0]
  assert.ok(item?.type === 'text')
  return JSON.parse(item.text) as { export: PythonExportResult; exportReceipt?: string; jobId?: string; mode?: string }
}

test('both script tools use scratch for edits and hide background controls without a job service', async t => {
  const { config, fake, workspaceDir } = await fixture(t, false)
  config.toolPolicy = runtimeFileToolPolicy(undefined, workspaceDir, { desktopConversation: true })
  const execute: ConversationScriptExecution = Object.assign(fake, { prepareJob: async () => assert.fail('unexpected job') })
  for (const tool of [pythonTool(config, '', execute), powerShellTool(config, execute)]) {
    assert.match(tool.description, /Treat inputs as read-only.*scratch\//)
    assert.doesNotMatch(tool.description, /as editable|run_in_background/)
    assert.equal('run_in_background' in tool.parameters.properties, false)
    assert.equal('summarize_after' in tool.parameters.properties, false)
  }
})

test('attached script timeouts match authorization, obey the scheduled budget and never submit a background job', async t => {
  const { config } = await fixture(t, false)
  let remaining = 4 * 60 * 60_000
  const executed: (number | undefined)[] = [], approved: number[] = []
  config.scriptTimeout = { remainingScheduledTime: () => remaining }
  config.authorizeTool = async ({ input }) => { approved.push((input as { timeoutSeconds: number }).timeoutSeconds); return true }
  const execute: ConversationScriptExecution = async (_executable, _code, _signal, options) => {
    executed.push(options?.timeoutMs)
    return { files: new Map(), status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false }
  }
  const tool = pythonTool(config, '', execute)
  const script = { purpose: 'Return a value', code: 'print(5)' }
  assert.equal('run_in_background' in tool.parameters.properties, false)
  assert.equal('timeoutMs' in tool.parameters.properties, true)
  await invoke(tool, script)
  await invoke(tool, { ...script, timeoutMs: 7_200_000 })
  remaining = 31_000
  await invoke(tool, { ...script, timeoutMs: 6_000 })
  remaining = 30_000
  await assert.rejects(invoke(tool, script), /剩余时间不足/)
  await assert.rejects(invoke(tool, { ...script, timeoutMs: 7_200_001 }), /执行时限/)
  await assert.rejects(invoke(tool, { ...script, run_in_background: true }), /cannot be handed/)
  assert.deepEqual(executed, [1_800_000, 7_200_000, 1_000])
  assert.deepEqual(approved, [1800, 7200, 1])
})

test('authorized managed script exports after its original turn closes and does not overwrite', async t => {
  const { config, fake, guest, root, workspaceDir } = await fixture(t, false)
  config.toolPolicy = runtimeFileToolPolicy(undefined, workspaceDir, { desktopConversation: true })
  const scope = { memberId: 'member', enterpriseId: 'enterprise' }
  const committed = scriptJobDeferred<void>()
  const jobs = new ScopedScriptJobs(root, { getCurrentUserScope: () => scope, captureCurrentScopeAssertion: () => () => {} }, row => {
    if (row.endedAt !== undefined) committed.resolve()
  })
  jobs.enable()
  t.after(() => jobs.stopAll())
  config.scriptJobs = await jobs.forWork('work')
  const continueRun = scriptJobDeferred<void>(), collected = scriptJobDeferred<void>()
  const turn = new AbortController()
  config.scriptLifetime = { signal: turn.signal, assertCurrent: () => turn.signal.throwIfAborted() }
  let starts = 0
  const executions: string[] = [], approvals: unknown[] = []
  config.authorizeTool = async ({ input }) => { approvals.push(input); return true }
  config.scriptPublication = { publish: async (_signal, background, operation) => {
    assert.equal(background, true)
    return operation(async () => false)
  }, register: async path => { executions.push(path) } }
  const execute: ConversationScriptExecution = Object.assign(fake, { prepareJob: async ({ visitOutputs }: Parameters<NonNullable<ConversationScriptExecution['prepareJob']>>[0]) => ({
    discard: async () => {}, run: async (context: import('../../runtime/script-job-manager').ScriptJobExecutionContext) => {
      starts++
      context.started()
      await continueRun.promise
      context.signal.throwIfAborted()
      const result = { status: 'finished', exitCode: 0, stdout: 'done', stderr: '', truncated: false } as const
      context.exited()
      context.reaped(result)
      try { await visitOutputs?.(guest, context) } finally { collected.resolve() }
      return result
    },
  }) })
  await writeFile(join(guest, 'report.txt'), 'one result')
  const result = await invoke(pythonTool(config, '', execute), { ...request, run_in_background: true,
    timeoutMs: 180_000, outputDir: 'reports' }, 'report')
  assert.equal(result.mode, 'background')
  assert.ok(result.jobId)
  assert.deepEqual(approvals, [{ purpose: 'Save outputs', timeoutSeconds: 180, outputScope: join(workspaceDir, 'reports') }])
  turn.abort()
  continueRun.resolve()
  await collected.promise
  await committed.promise
  assert.equal(starts, 1)
  const report = join(workspaceDir, 'reports', 'report.txt')
  assert.equal(await readFile(report, 'utf8'), 'one result')
  assert.deepEqual(executions, [report])
  assert.ok(config.scriptJobs.get(result.jobId)?.delivery?.receipt)
  const next = { ...config, runId: 'next', scriptLifetime: undefined }
  await assert.rejects(invoke(pythonTool(next, '', execute), { code: 'pass', purpose: 'Overwrite', run_in_background: true,
    output: { name: 'report.txt', path: 'reports/report.txt' } }, 'overwrite'), /cannot be handed/)
  assert.equal(starts, 1)
})

test('both script tools opt into SDK serial execution and keep the shared workspace lock', async t => {
  const { config, fake } = await fixture(t, false)
  let markEntered!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { markEntered = resolve })
  const released = new Promise<void>(resolve => { release = resolve })
  config.executePowerShell = fake
  const python = pythonTool(config, '', async (...args) => {
    markEntered()
    await released
    return fake(...args)
  })
  const powershell = powerShellTool(config, fake)
  assert.equal(python.executionMode, 'sequential')
  assert.equal(powershell.executionMode, 'sequential')
  const code = { purpose: 'Exercise script scheduling', code: 'fixture' }
  const first = invoke(python, code)
  try {
    await Promise.race([entered, first.then(() => assert.fail('Python returned before acquiring the workspace lock'))])
    await assert.rejects(invoke(powershell, code), /already pending or running/)
  } finally {
    release()
    await first
  }
  assert.equal((await invoke(powershell, code)).export.status, 'not_requested')
})

test('both script tools explain a missing guest filename without publishing the wrong file', async t => {
  const { config, workspaceDir, guest, fake } = await fixture(t, false)
  config.executePowerShell = fake
  await writeFile(join(guest, 'report.txt'), 'result')
  for (const [language, tool] of [['Python', pythonTool(config, '', fake)], ['PowerShell', powerShellTool(config, fake)]] as const) {
    const path = `outputs/${language}.txt`
    const result = await invoke(tool, { purpose: 'Save a report', code: 'fixture', output: { name: 'report', path } }, 'missing')
    assert.equal(result.export.error?.code, 'NO_OUTPUT')
    assert.match(result.export.error?.message ?? '', new RegExp(`^${language} did not produce outputs/report\\.`))
    assert.match(result.export.error?.message ?? '', /including its extension/)
    assert.equal(result.exportReceipt, undefined)
    await assert.rejects(readFile(join(workspaceDir, path)), { code: 'ENOENT' })
    const saved = await invoke(tool, { purpose: 'Save a report', code: 'fixture', output: { name: 'report.txt', path } }, 'correct')
    assert.equal(saved.export.status, 'saved')
    assert.equal(await readFile(join(workspaceDir, path), 'utf8'), 'result')
  }
})

test('PowerShell exports raw bytes with the same read-only and workspace write approvals as Python', async t => {
  const { config, workspaceDir, root, guest, fake } = await fixture(t, false)
  config.executePowerShell = fake
  const binary = Buffer.from([0x74, 0, 0xff])
  await writeFile(join(guest, 'result.bin'), binary)
  const requests: string[] = []
  const registered: string[] = []
  config.registerWrittenFile = async path => { registered.push(path) }
  let allow = false
  config.authorizeTool = async ({ toolName }) => {
    requests.push(toolName)
    return allow || toolName === 'run_powershell'
  }
  config.toolPolicy = runtimeFileToolPolicy(effectivePermissionPolicy({ preset: 'read-only' }), workspaceDir, { desktopConversation: true })
  const run = (path: string, id: string) => invoke(powerShellTool(config, fake),
    { purpose: 'Save result bytes', code: 'Write-Output fixture', output: { name: 'result.bin', path } }, id)
  const path = join(workspaceDir, 'denied.bin')
  assert.equal((await run(path, 'denied')).export.error?.code, 'PATH_DENIED')
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  assert.deepEqual(requests.splice(0), ['run_powershell', 'file_edit_once'])

  allow = true
  const approved = join(workspaceDir, 'approved.bin')
  assert.equal((await run(approved, 'approved')).export.status, 'saved')
  assert.deepEqual(await readFile(approved), binary)
  assert.deepEqual(requests.splice(0), ['run_powershell', 'file_edit_once'])

  config.toolPolicy = { ...runtimeFileToolPolicy(undefined, workspaceDir), allowExternalSaveAs: true }
  const inside = join(workspaceDir, 'inside.bin'), outside = join(root, 'outside.bin')
  assert.equal((await run(inside, 'inside')).export.status, 'saved')
  assert.deepEqual(requests.splice(0), ['run_powershell'])
  assert.equal((await run(outside, 'outside')).export.status, 'saved')
  assert.deepEqual(requests, ['run_powershell', 'file_save_as'])
  assert.deepEqual(registered, [approved, inside, outside])
})

test('PowerShell cannot use Python original replacement, Office input modes or Python export receipts', async t => {
  const { config, guest, fake } = await fixture(t, false)
  const unavailable = async (): Promise<never> => assert.fail('PowerShell unexpectedly launched')
  config.executePowerShell = unavailable
  const tool = powerShellTool(config, unavailable)
  for (const declaration of [
    { inputs: [{ path: 'input.docx', name: 'input.docx', mode: 'office-compat' }] },
    { replaceOriginal: { path: '@original/id', name: 'input.docx' } },
    { output: { path: '@original/id', name: 'input.docx' } },
    { access: 'full-local' },
  ]) await assert.rejects(invoke(tool, { ...request, ...declaration }))
  await writeFile(join(guest, 'result.bin'), 'data')
  const python = await invoke(pythonTool(config, '', fake), request)
  assert.ok(python.exportReceipt)
  const ps = await invoke(tool, { purpose: 'Resume', outputDir: '.', resumeExport: python.exportReceipt })
  assert.equal(ps.export.error?.code, 'OUTPUT_SAVE_FAILED')
  assert.match(ps.export.error?.message ?? '', /PowerShell was not rerun/)
})

test('Python publishes and resumes an export with a long state path', async t => {
  const { config, workspaceDir, root, guest, fake } = await fixture(t)
  config.pythonExportStateDir = join(root, 'scope'.repeat(18), 'task'.repeat(22), 'python-exports')
  await writeFile(join(guest, 'report.bin'), Buffer.alloc(192 * 1024).fill(Buffer.from([0, 12, 240])))
  config.registerWrittenFile = async () => { throw new Error('Registration temporarily unavailable') }
  const first = await invoke(pythonTool(config, '', fake), request)
  assert.equal(first.export.error?.code, 'OUTPUT_REGISTRATION_FAILED', JSON.stringify(first.export))
  assert.ok(first.exportReceipt)
  assert.equal((await readFile(join(workspaceDir, 'report.bin'))).length, 192 * 1024)
  config.registerWrittenFile = async () => {}
  const resumed = await invoke(pythonTool(config, '', async () => assert.fail('recovery reran Python')),
    { purpose: 'Resume', outputDir: '.', resumeExport: first.exportReceipt })
  assert.equal(resumed.export.status, 'saved', JSON.stringify(resumed.export))
  assert.equal(resumed.export.files[0]?.registration, 'registered')
})

test('scheduled script exports cannot commit or resume for a cancelled node or stale owner', async t => {
  const { config, workspaceDir, root, guest, fake } = await fixture(t)
  const node = new AbortController()
  let active = true, launches = 0, registrations = 0
  config.toolPolicy = runtimeFileToolPolicy(effectivePermissionPolicy({ preset: 'workspace-edit' }), workspaceDir, { unattended: true })
  config.executePowerShell = async (...args) => { launches++; return fake(...args) }
  assert.equal(powerShellToolAllowed(config), false)
  config.scriptLifetime = { signal: node.signal, assertCurrent() { if (!active) throw new Error('Stale owner') } }
  assert.equal(powerShellToolAllowed(config), true)
  assert.equal(powerShellToolAllowed({ ...config, toolPolicy: { ...config.toolPolicy, deniedPaths: ['private'] } }), false)
  config.authorizeTool = async () => assert.fail('Scheduled scripts should not ask for execution approval')
  config.registerWrittenFile = async () => { registrations++; throw new Error('Temporary registration failure') }
  await writeFile(join(guest, 'new.bin'), 'synthetic')
  const tool = powerShellTool(config, config.executePowerShell)
  const external = join(root, 'outside.bin')
  assert.equal((await invoke(tool, { purpose: 'Outside', code: 'noop', output: { name: 'new.bin', path: external } })).export.error?.code, 'PATH_DENIED')
  await assert.rejects(readFile(external), { code: 'ENOENT' })
  assert.equal(launches, 0)
  const first = await invoke(tool, request)
  assert.equal(first.export.error?.code, 'OUTPUT_REGISTRATION_FAILED')
  assert.ok(first.exportReceipt)
  assert.equal(await readFile(join(workspaceDir, 'new.bin'), 'utf8'), 'synthetic')
  const resume = { purpose: 'Resume', outputDir: '.', resumeExport: first.exportReceipt }
  config.registerWrittenFile = async () => { registrations++ }
  active = false
  await assert.rejects(invoke(powerShellTool(config, config.executePowerShell), resume), /Stale owner/)
  active = true
  assert.equal((await invoke(powerShellTool(config, config.executePowerShell), resume)).export.status, 'saved')
  assert.equal(registrations, 2)

  const cancelled = powerShellTool(config, async (_exe, _code, _signal, options) => {
    launches++
    await writeFile(join(guest, 'late.bin'), 'do not deliver')
    node.abort(new Error('Node ended'))
    await options?.visitOutputs?.(guest)
    return { files: new Map(), status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false }
  })
  await assert.rejects(invoke(cancelled, { purpose: 'Cancelled', code: 'noop', output: { name: 'late.bin', path: 'late.bin' } }, 'cancelled'), /Node ended/)
  await assert.rejects(readFile(join(workspaceDir, 'late.bin')), { code: 'ENOENT' })
  await assert.rejects(invoke(tool, resume), /Node ended/)
  assert.equal(launches, 2)
  assert.equal(registrations, 2)
})

test('directory export rejects a static conflict before saving any file and never follows a linked target', async t => {
  const { config, workspaceDir, root, guest, fake } = await fixture(t)
  await writeFile(join(guest, 'a.bin'), 'new')
  await writeFile(join(guest, 'z.bin'), 'new')
  await writeFile(join(workspaceDir, 'z.bin'), 'old')
  const tool = pythonTool(config, '', fake)
  assert.equal((await invoke(tool, request)).export.error?.code, 'OUTPUT_CONFLICT')
  assert.deepEqual(await readdir(workspaceDir), ['z.bin'])
  assert.equal(await readFile(join(workspaceDir, 'z.bin'), 'utf8'), 'old')
  const external = join(root, 'external')
  await mkdir(external)
  await symlink(external, join(workspaceDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal((await invoke(tool, { ...request, outputDir: 'linked' }, 'link')).export.error?.code, 'PATH_DENIED')
  assert.deepEqual(await readdir(external), [])
})

test('a late competing file is preserved; a fresh tool resumes the same batch without running Python', async t => {
  const { config, workspaceDir, guest, fake } = await fixture(t)
  for (const name of ['a.bin', 'z.bin']) await writeFile(join(guest, name), `new ${name}`)
  const registrations: string[] = []
  config.registerWrittenFile = async path => {
    registrations.push(path)
    if (path.endsWith('a.bin')) await writeFile(join(workspaceDir, 'z.bin'), 'competing')
  }
  const first = await invoke(pythonTool(config, '', fake), request)
  assert.equal(first.export.status, 'partial')
  assert.equal(first.export.error?.code, 'OUTPUT_CONFLICT')
  assert.deepEqual(first.export.files.map(file => file.saved), [true, false])
  assert.ok(first.exportReceipt)
  assert.equal(await readFile(join(workspaceDir, 'z.bin'), 'utf8'), 'competing')
  await rm(join(workspaceDir, 'z.bin'))
  const tool = pythonTool(config, '', async () => assert.fail('recovery reran Python'))
  const resume = { purpose: 'Resume export', outputDir: '.', resumeExport: first.exportReceipt }
  assert.equal((await invoke(tool, { ...resume, outputDir: 'another' })).export.error?.code, 'PATH_DENIED')
  assert.equal((await invoke(tool, resume)).export.status, 'saved')
  assert.equal((await invoke(tool, resume)).export.status, 'saved')
  assert.deepEqual(registrations, ['a.bin', 'z.bin'].map(name => join(workspaceDir, name)))
  assert.equal(await readFile(join(workspaceDir, 'z.bin'), 'utf8'), 'new z.bin')
})

test('registration failure is reported after save and can be retried without rewriting', async t => {
  const { config, workspaceDir, guest, fake } = await fixture(t)
  await writeFile(join(guest, 'result.bin'), 'bytes')
  config.registerWrittenFile = async () => { throw new Error('registration unavailable') }
  const first = await invoke(pythonTool(config, '', fake), request)
  assert.equal(first.export.error?.code, 'OUTPUT_REGISTRATION_FAILED')
  assert.deepEqual(first.export.files.map(item => [item.saved, item.registration]), [[true, 'pending']])
  assert.equal(await readFile(join(workspaceDir, 'result.bin'), 'utf8'), 'bytes')
  config.registerWrittenFile = async path => { assert.equal(path, join(workspaceDir, 'result.bin')) }
  const restored = await invoke(pythonTool(config, '', async () => assert.fail('recovery reran Python')),
    { purpose: 'Register result', outputDir: '.', resumeExport: first.exportReceipt })
  assert.equal(restored.export.status, 'saved')
  assert.equal(restored.export.files[0]?.registration, 'registered')
})

test('cancellation after one commit leaves the saved file and can resume without Python', async t => {
  const { config, workspaceDir, guest, fake } = await fixture(t)
  for (const name of ['a.bin', 'z.bin']) await writeFile(join(guest, name), name)
  const controller = new AbortController()
  config.registerWrittenFile = async () => { controller.abort() }
  const first = await invoke(pythonTool(config, '', fake), request, 'cancel', controller.signal)
  assert.equal(first.export.status, 'partial')
  assert.deepEqual(await readdir(workspaceDir), ['a.bin'])
  config.registerWrittenFile = async path => { assert.equal(path, join(workspaceDir, 'z.bin')) }
  assert.equal((await invoke(pythonTool(config, '', async () => assert.fail('recovery reran Python')),
    { purpose: 'Resume', outputDir: '.', resumeExport: first.exportReceipt })).export.status, 'saved')
})

test('read-only Python directory export asks for each new file, including unfinished files on resume', async t => {
  const { config, workspaceDir, guest, fake } = await fixture(t, false)
  config.toolPolicy = runtimeFileToolPolicy(effectivePermissionPolicy({ preset: 'read-only' }), workspaceDir, { desktopConversation: true })
  const paths = ['a.bin', 'z.bin'].map(name => join(workspaceDir, name))
  for (const name of ['a.bin', 'z.bin']) await writeFile(join(guest, name), Buffer.from([0, 1]))
  const approvals: unknown[] = []
  config.authorizeTool = async approval => {
    if (approval.toolName !== 'file_edit_once') return true
    approvals.push(approval.input)
    await assert.rejects(readFile((approval.input as { path: string }).path), { code: 'ENOENT' })
    return approvals.length !== 2
  }
  const first = await invoke(pythonTool(config, '', fake), request)
  assert.equal(first.export.status, 'partial')
  assert.deepEqual(await readdir(workspaceDir), ['a.bin'])
  assert.ok(first.exportReceipt)
  const resumed = await invoke(pythonTool(config, '', async () => assert.fail('recovery reran Python')),
    { purpose: 'Resume', outputDir: '.', resumeExport: first.exportReceipt })
  assert.equal(resumed.export.status, 'saved')
  assert.deepEqual(approvals, [paths[0], paths[1], paths[1]].map(path => ({ path, before: null, newFileBytes: 2 })))
  assert.deepEqual(await readFile(paths[1]!), Buffer.from([0, 1]))
})

test('read-only Python saves an external new file only after Save As approves the exact path', async t => {
  const { config, workspaceDir, root, guest, fake } = await fixture(t, false)
  config.toolPolicy = { ...runtimeFileToolPolicy(effectivePermissionPolicy({ preset: 'read-only' }), workspaceDir, { desktopConversation: true }), allowExternalSaveAs: true }
  const path = join(root, 'external.bin')
  await writeFile(join(guest, 'new.bin'), 'test')
  const input = { purpose: 'Save external data', code: 'pass', output: { path, name: 'new.bin' } }
  const approvals: unknown[] = []
  config.authorizeTool = async request => {
    if (request.toolName === 'run_python') return true
    assert.equal(request.toolName, 'file_save_as')
    approvals.push(request.input)
    await assert.rejects(readFile(path), { code: 'ENOENT' })
    return approvals.length === 2
  }
  const tool = pythonTool(config, '', fake)
  assert.equal((await invoke(tool, input, 'refused')).export.status, 'failed')
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  assert.equal((await invoke(tool, input, 'approved')).export.status, 'saved')
  assert.equal(await readFile(path, 'utf8'), 'test')
  assert.deepEqual(approvals, [{ path, before: null, newFileBytes: 4 }, { path, before: null, newFileBytes: 4 }])
})

test('read-only Python asks again if the Save As directory changed while awaiting approval', async t => {
  const { config, workspaceDir, root, guest, fake } = await fixture(t, false)
  config.toolPolicy = { ...runtimeFileToolPolicy(effectivePermissionPolicy({ preset: 'read-only' }), workspaceDir, { desktopConversation: true }), allowExternalSaveAs: true }
  const parent = join(root, 'external'), moved = join(root, 'moved')
  const path = join(parent, 'output.bin'), bytes = Buffer.from([42, 0, 7])
  await mkdir(parent)
  await writeFile(join(guest, 'output.bin'), bytes)
  const output = { path, name: 'output.bin' }
  const approvals: unknown[] = []
  config.authorizeTool = async approval => {
    if (approval.toolName === 'run_python') return true
    assert.equal(approval.toolName, 'file_save_as')
    approvals.push(approval.input)
    if (approvals.length === 1) {
      await rename(parent, moved)
      await mkdir(parent)
    }
    return true
  }
  const first = await invoke(pythonTool(config, '', fake), { purpose: 'Save output', code: 'pass', output })
  assert.equal(first.export.error?.code, 'PATH_DENIED')
  assert.ok(first.exportReceipt)
  assert.deepEqual(await readdir(moved), [])
  assert.deepEqual(await readdir(parent), [])
  const resumed = await invoke(pythonTool(config, '', async () => assert.fail('recovery reran Python')),
    { purpose: 'Resume output', output, resumeExport: first.exportReceipt })
  assert.equal(resumed.export.status, 'saved')
  assert.deepEqual(await readFile(path), bytes)
  const expected = { path, before: null, newFileBytes: bytes.length }
  assert.deepEqual(approvals, [expected, expected])
})

test('read-only Python leaves missing nested directories untouched until approval', async t => {
  const { config, workspaceDir, guest, fake } = await fixture(t, false)
  config.toolPolicy = runtimeFileToolPolicy(effectivePermissionPolicy({ preset: 'read-only' }), workspaceDir, { desktopConversation: true })
  await mkdir(join(guest, 'nested'))
  await writeFile(join(guest, 'nested', 'output.bin'), 'output')
  let approvals = 0
  config.authorizeTool = async approval => {
    if (approval.toolName === 'run_python') return true
    assert.equal(approval.toolName, 'file_edit_once')
    assert.deepEqual(await readdir(workspaceDir), [])
    return ++approvals === 2
  }
  const tool = pythonTool(config, '', fake)
  const first = await invoke(tool, request)
  assert.equal(first.export.error?.code, 'PATH_DENIED')
  assert.deepEqual(await readdir(workspaceDir), [])
  assert.ok(first.exportReceipt)
  const resumed = await invoke(pythonTool(config, '', async () => assert.fail('recovery reran Python')),
    { purpose: 'Resume output', outputDir: '.', resumeExport: first.exportReceipt })
  assert.equal(resumed.export.status, 'saved')
  assert.equal(approvals, 2)
  assert.equal(await readFile(join(workspaceDir, 'nested', 'output.bin'), 'utf8'), 'output')
})

test('read-only Python never overwrites a file created while its approval is pending', async t => {
  const { config, workspaceDir, guest, fake } = await fixture(t, false)
  config.toolPolicy = runtimeFileToolPolicy(effectivePermissionPolicy({ preset: 'read-only' }), workspaceDir, { desktopConversation: true })
  const path = join(workspaceDir, 'output.bin')
  await writeFile(join(guest, 'output.bin'), 'generated content')
  config.authorizeTool = async approval => {
    if (approval.toolName === 'run_python') return true
    assert.equal(approval.toolName, 'file_edit_once')
    await writeFile(path, 'competing content', { flag: 'wx' })
    return true
  }
  const first = await invoke(pythonTool(config, '', fake), request)
  assert.equal(first.export.error?.code, 'OUTPUT_CONFLICT')
  assert.equal(await readFile(path, 'utf8'), 'competing content')
})

test('legacy single text overwrite keeps approval and refuses a file changed during review', async t => {
  const { config, workspaceDir, guest, fake } = await fixture(t, false)
  const path = join(workspaceDir, 'report.txt')
  await writeFile(path, 'before')
  await writeFile(join(guest, 'result.txt'), 'after\0')
  const input = { purpose: 'Revise report', code: 'pass', output: { name: 'result.txt', path: './report.txt' } }
  const approvals: Parameters<PiAgentSessionConfig['authorizeTool']>[0][] = []
  config.authorizeTool = async approval => {
    approvals.push(approval)
    if (approval.toolName === 'file_edit_once') await writeFile(path, 'manual change')
    return true
  }
  assert.equal((await invoke(pythonTool(config, '', fake), input)).export.error?.code, 'OUTPUT_CONFLICT')
  assert.equal(await readFile(path, 'utf8'), 'manual change')
  assert.deepEqual(approvals[1]?.input, { path, before: 'before', after: 'after\0' })
  config.authorizeTool = async () => true
  assert.equal((await invoke(pythonTool(config, '', fake), input, 'approved')).export.status, 'saved')
  assert.equal(await readFile(path, 'utf8'), 'after\0')
})

test('fixed external script results ask only for the exact write, including same-byte replacement', async t => {
  for (const shell of ['python', 'powershell'] as const) {
    for (const preset of ['read-only', 'workspace-edit', 'full-local'] as const) {
      await t.test(`${shell}: ${preset}`, async t => {
        const { config, root, workspaceDir, guest, fake } = await fixture(t, false)
        const full = preset === 'full-local'
        const path = join(root, 'original.txt')
        await writeFile(path, 'before')
        config.executePowerShell = fake
        config.toolPolicy = {
          ...runtimeFileToolPolicy(effectivePermissionPolicy({ preset }), workspaceDir, { desktopConversation: true, fullFileAccess: full }),
          allowExternalSaveAs: true, allowFixedTargetScriptReplacement: true,
        }
        const tool = shell === 'python' ? pythonTool(config, '', fake) : powerShellTool(config, fake)
        const registered: string[] = []
        config.registerWrittenFile = async path => { registered.push(path) }
        const input = { purpose: 'Save fixed text output', code: 'fixture', output: { name: 'result.txt', path } }
        const runTool = shell === 'python' ? 'run_python' : 'run_powershell'
        for (const [id, output, decision] of [
          ['identical-denied', 'before', 'deny'], ['denied', 'after', 'deny'],
          ['approved', 'after', 'allow'], ['raced', 'next', 'race'],
        ] as const) {
          if (full && decision !== 'allow') continue
          await writeFile(join(guest, 'result.txt'), output)
          const before = await readFile(path, 'utf8')
          const requests: string[] = []
          config.authorizeTool = async approval => {
            requests.push(approval.toolName)
            if (approval.toolName === runTool) return true
            assert.equal(approval.toolName, 'file_edit_once')
            assert.deepEqual(approval.input, { path, before, after: output })
            assert.equal(approval.registeredTool, undefined)
            assert.equal(await readFile(path, 'utf8'), before)
            if (decision === 'race') await writeFile(path, 'manual change')
            return decision !== 'deny'
          }
          const result = await invoke(tool, input, id)
          assert.deepEqual(requests, full ? [runTool] : [runTool, 'file_edit_once'])
          assert.equal(result.export.error?.code, decision === 'deny' ? 'PATH_DENIED' : decision === 'race' ? 'OUTPUT_CONFLICT' : undefined)
          if (decision === 'allow') assert.equal(result.export.status, 'saved')
          assert.equal(await readFile(path, 'utf8'), decision === 'allow' ? output : decision === 'race' ? 'manual change' : before)
          assert.deepEqual(registered.splice(0), decision === 'allow' ? [path] : [])
        }
      })
    }
  }
})

test('non-desktop exports and external script inputs keep the original selection requirement', async t => {
  const { config, root, guest, fake } = await fixture(t, false)
  const path = join(root, 'original.txt')
  await writeFile(path, 'before')
  await writeFile(join(guest, 'result.txt'), 'after')
  const requests: string[] = []
  config.authorizeTool = async approval => {
    requests.push(approval.toolName)
    return approval.toolName === 'run_python'
  }
  const tool = pythonTool(config, '', fake)
  const input = { purpose: 'Save fixed text output', code: 'pass', output: { name: 'result.txt', path } }
  assert.equal((await invoke(tool, input)).export.error?.code, 'PATH_DENIED')
  assert.deepEqual(requests.splice(0), ['run_python', 'file_select_original'])
  assert.equal(await readFile(path, 'utf8'), 'before')
  config.toolPolicy!.allowFixedTargetScriptReplacement = true
  await assert.rejects(invoke(tool, { purpose: 'Read external file', code: 'pass', inputs: [{ name: 'original.txt', path }] }, 'read'), /input was denied/)
  assert.deepEqual(requests, ['run_python', 'file_select_original'])
})

test('legacy single output keeps the selected text original route without allowing a stale binding', async t => {
  const { config, root, guest, fake } = await fixture(t, false)
  const path = join(root, 'original.txt'), alias = '@original/attachment'
  await writeFile(path, 'before')
  await writeFile(join(guest, 'result.txt'), 'after')
  config.toolPolicy!.originalFiles = new Map([[alias, (await selectedAttachmentOriginal(path))!]])
  const approvals: string[] = []
  config.authorizeTool = async approval => { approvals.push(approval.toolName); return true }
  const tool = pythonTool(config, '', fake)
  const input = { purpose: 'Revise original', code: 'pass', output: { name: 'result.txt', path: alias } }
  assert.equal((await invoke(tool, input)).export.status, 'saved')
  assert.deepEqual(approvals, ['run_python', 'file_edit_once'])
  assert.equal(await readFile(path, 'utf8'), 'after')
  assert.equal((await invoke(tool, input, 'stale')).export.error?.code, 'OUTPUT_CONFLICT')
})

test('collected table inputs are isolated and round-trip through WASI', { skip: !process.env.SEP_PYTHON_DEV_RESOURCES }, async t => {
  const executable = bundledPythonExecutable()
  assert.ok(executable)
  const { config, workspaceDir } = await fixture(t)
  const tables = new Map<string, Buffer>()
  const rows = Array.from({ length: 220 }, (_, i) => [String(i + 1), '测试数据'])
  const result = await collectTable({ expectedRows: 220, keyColumn: 1 }, tables,
    async () => ({ rows, headers: ['编号', '名称'] }), async () => assert.fail(), async () => {}, new AbortController().signal)
  const input = { ...request, inputs: result.inputs, code: `import json
data = json.load(open('inputs/table.json', encoding='utf8'))
assert len(data['rows']) == 220
with open('outputs/rows.json','w',encoding='utf8') as f:
    json.dump(data['rows'], f, ensure_ascii=False)` }
  assert.equal((await invoke(pythonTool(config, executable), input)).export.error?.code, 'PATH_DENIED')
  const saved = await invoke(pythonTool(config, executable, undefined, undefined, tables), input)
  assert.equal(saved.export.status, 'saved', JSON.stringify(saved))
  assert.deepEqual(JSON.parse(await readFile(join(workspaceDir,'rows.json'),'utf8')), rows)
})

test('WASI saves a complete UTF-8 text file above the write limit with NUL intact',
  { skip: !process.env.SEP_PYTHON_DEV_RESOURCES }, async t => {
    const native = bundledPythonExecutable()
    assert.ok(native)
    const { config, workspaceDir } = await fixture(t)
    const bytes = Buffer.from('\u754c'.repeat(43691) + '\0', 'utf8')
    assert.ok(bytes.length > 128 * 1024)
    const saved = await invoke(pythonTool(config, native), {
      ...request, code: "from pathlib import Path\nPath('outputs/report.txt').write_text('\\u754c' * 43691 + '\\x00', encoding='utf-8')",
    })
    assert.equal(saved.export.status, 'saved', JSON.stringify(saved))
    assert.deepEqual(await readFile(join(workspaceDir, 'report.txt')), bytes)
  })

test('WASI returns a recovery hint for missing ZIP compression and leaves declared outputs unpublished',
  { skip: !process.env.SEP_PYTHON_DEV_RESOURCES }, async t => {
    const executable = bundledPythonExecutable()
    assert.ok(executable)
    const { config, workspaceDir } = await fixture(t)
    const tool = pythonTool(config, executable)
    assert.match(tool.description, /zlib.*openpyxl.*ZIP_STORED/)
    const input = {
      purpose: 'Save archive',
      output: { name: 'report.zip', path: 'report.zip' },
      code: `from zipfile import ZipFile, ZIP_DEFLATED
with ZipFile('outputs/report.zip', 'w', ZIP_DEFLATED) as archive:
    archive.writestr('report.txt', 'ready')
`,
    }
    const failure = await tool.execute('compression-failure', input, undefined, undefined, {} as never)
    assert.equal(failure.details.isError, true)
    const content = failure.content[0]
    assert.equal(content.type, 'text')
    const result = JSON.parse(content.text)
    assert.equal(result.execution.wasiFailure, 'ZIP_COMPRESSION_UNAVAILABLE')
    assert.match(result.recovery, /ZIP_STORED/)
    assert.deepEqual({ status: result.export.status, files: result.export.files }, { status: 'not_attempted', files: [] })
    assert.equal(result.exportReceipt, undefined)
    await assert.rejects(readFile(join(workspaceDir, 'report.zip')), { code: 'ENOENT' })

    const retry = await invoke(tool, { ...input, code: input.code.replaceAll('ZIP_DEFLATED', 'ZIP_STORED') }, 'stored')
    assert.equal(retry.export.status, 'saved')
    const archive = unzipSync(await readFile(join(workspaceDir, 'report.zip')))
    assert.equal(strFromU8(archive['report.txt']!), 'ready')
  })

test('WASI exports an XLSX and nested binary bytes without write permission in the tool list',
  { skip: !process.env.SEP_PYTHON_DEV_RESOURCES }, async t => {
    const native = bundledPythonExecutable()
    assert.ok(native)
    const { workspaceDir, config, root } = await fixture(t)
    const source = join(workspaceDir, 'source', 'deep')
    await mkdir(source, { recursive: true })
    const bytes = Buffer.from(Array.from({ length: 144 * 1024 }, (_, i) => i % 256))
    await writeFile(join(source, 'data.bin'), bytes)
    const filename = '\u6267\u884c\u7ed3\u679c\u6c47\u603b.xlsx'
    const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
    const sheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
    const rels = 'http://schemas.openxmlformats.org/package/2006/relationships'
    const members = {
      '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
      '_rels/.rels': `<Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
      'xl/workbook.xml': `<workbook xmlns="${sheet}" xmlns:r="${office}"><sheets><sheet name="Report" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      'xl/worksheets/sheet1.xml': `<worksheet xmlns="${sheet}"><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>`,
    }
    const result = await invoke(pythonTool(config, native), { ...request, inputDirs: [{ path: 'source', name: 'copy' }], code: `
from pathlib import Path
from zipfile import ZipFile, ZIP_STORED
src = Path('inputs/copy/deep/data.bin')
work = src.rename('scratch/interim')
out = Path('outputs/nested/deep')
out.mkdir(parents=True)
(out / 'arbitrary.blob').write_bytes(work.read_bytes())
work.unlink()
Path('scratch/internal.txt').write_text('not a deliverable')
with ZipFile('outputs/' + ${JSON.stringify(filename)}, 'w', ZIP_STORED) as f:
    for name, data in ${JSON.stringify(members)}.items(): f.writestr(name, data)
` })
    assert.equal(result.export.status, 'saved', JSON.stringify(result))
    assert.deepEqual(new Set(result.export.files.map(item => item.path)), new Set([filename, 'nested/deep/arbitrary.blob']))
    assert.deepEqual(await readFile(join(source, 'data.bin')), bytes)
    assert.deepEqual(await readFile(join(workspaceDir, 'nested', 'deep', 'arbitrary.blob')), bytes)
    const node: ArrangementNode = { id: 'a', subscriptionId: 'sub', modelId: 'model', title: 'Report', instruction: 'Generate report', expectedOutput: 'File',
      dependsOn: [], skillIds: [], requiresUserConfirmation: false, deliverables: [{ id: 'report', name: 'Report', path: filename, format: 'xlsx', contentOutline: [], acceptanceCriteria: [] }] }
    const delivery = await validateDeliveryFiles(workspaceDir, node, { nodeId: 'a', summary: 'Done', finalDeliverables: [{ id: 'report', path: filename }] }, 'run', undefined, { taskDirectory: root })
    assert.ok(delivery.ok, JSON.stringify(delivery))
    const workbook = unzipSync(await readFile(join(workspaceDir, filename)))
    assert.match(strFromU8(workbook['xl/worksheets/sheet1.xml']!), /<v>42<\/v>/)
  })
