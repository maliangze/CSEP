import * as assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { bindConversationScriptBackend, bindScheduledScriptBackends } from './conversation-script-runtime'
import { runtimeFileToolPolicy } from './file-tool-policy'
import { ScriptJobManager, scriptJobDeferred } from './script-job-manager'
import type { ScriptJobSnapshot } from './script-job-manager'
import { SCRIPT_FRONT_WAIT_MS } from './script-run-limits'
import { readDevelopmentWindowsScriptPins, supportsWindowsScriptLifecycle, windowsScriptBroker } from './windows-script-broker'
import type { ScriptEngine, StagedScriptBroker } from './windows-script-broker'

const owner = { taskId: 'work', scopeKey: 'owner' }
const mockLease = async () => async () => {}

for (const [engine, access, background] of [
  ['python', 'staged', false], ['powershell', 'staged', false],
  ['python', 'full-local', false], ['powershell', 'full-local', false],
  ['python', 'full-local', true], ['powershell', 'full-local', true],
] as const) it(`moves one ${access} ${engine} execution across turn cancellation (explicit=${background})`, async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'csep-job-execution-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, 'stage'), input = join(home, 'input')
  await mkdir(input)
  await writeFile(join(input, 'report.txt'), 'original')
  const turn = new AbortController()
  const launched = scriptJobDeferred<void>(), complete = scriptJobDeferred<void>(), delivered = scriptJobDeferred<string>()
  let startCount = 0, gaveOutput = 0, scopeCurrent = true
  const backend = bindConversationScriptBackend({ acquireDirectScriptLease: mockLease, async allocateActiveScriptStaging() { return { root, assertActive() {
    assert.ok(scopeCurrent, 'revoked owner')
  } } } }, async (actualEngine, _source, layout, assertActive, signal, mode, timeout, lifecycle) => {
    assert.equal(++startCount, 1)
    assert.equal(actualEngine, engine)
    assert.equal(mode, access)
    assert.equal(timeout, 180_000)
    assert.equal(await readFile(join(layout.inputs, 'bundle', 'report.txt'), 'utf8'), 'original')
    lifecycle!.started()
    launched.resolve()
    await complete.promise
    lifecycle!.exited()
    assertActive()
    assert.equal(signal?.aborted, false)
    await writeFile(join(layout.outputs, 'result.txt'), 'one result')
    return { state: 'reaped', execution: { status: 'finished', exitCode: 0, stdout: 'ok', stderr: '', truncated: false } }
  }, engine, true)
  const policy = runtimeFileToolPolicy(undefined, home, { desktopConversation: true })
  const script = backend({ policy: { ...policy, fileAccess: access === 'full-local' ? 'local' : 'workspace' },
    signal: turn.signal, assertCurrent: () => turn.signal.throwIfAborted() })!
  const prepared = await script.prepareJob!({ code: 'report', signal: turn.signal, assertJobCurrent: () => assert.ok(scopeCurrent),
    inputDirectories: new Map([['bundle', { path: input, authorize: () => !turn.signal.aborted }]]),
    visitOutputs: async dir => { gaveOutput++; delivered.resolve(await readFile(join(dir, 'result.txt'), 'utf8')) },
  })
  await writeFile(join(input, 'report.txt'), 'edited after preparation')
  const jobs = new ScriptJobManager({ frontWaitMs: 5 })
  const response = jobs.submit({ ...owner, runId: 'turn', callId: 'once', engine, purpose: 'report', timeoutMs: 180_000,
    turnSignal: turn.signal, background, assertEligible: () => assert.ok(scopeCurrent), ...prepared })
  await launched.promise
  const handoff = await response
  assert.equal(handoff.type, 'background')
  turn.abort()
  complete.resolve()
  assert.equal(await delivered.promise, 'one result')
  while (jobs.get(owner, handoff.job.jobId)?.endedAt === undefined) await setImmediate()
  assert.equal(gaveOutput, 1)
  assert.equal(jobs.get(owner, handoff.job.jobId)?.state, 'finished')
  await assert.rejects(lstat(root), { code: 'ENOENT' })
  scopeCurrent = false
})

it('keeps a successful exit but records failed delivery if output validation fails before collection', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'csep-job-invalid-output-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, 'stage')
  let starts = 0, summaries = 0, collected = 0
  const backend = bindConversationScriptBackend({ async allocateActiveScriptStaging() { return { root, assertActive() {} } } },
    async (_engine, _code, layout, _assert, _signal, _access, _timeout, lifecycle) => {
      starts++
      lifecycle!.started()
      await rm(layout.outputs, { recursive: true })
      lifecycle!.exited()
      return { state: 'reaped', execution: { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false } }
    }, 'python', true)
  const script = backend({ policy: runtimeFileToolPolicy(undefined, home), signal: new AbortController().signal, assertCurrent() {} })!
  const prepared = await script.prepareJob!({ code: 'report', assertJobCurrent() {}, async visitOutputs() { collected++ } })
  const finished = scriptJobDeferred<ScriptJobSnapshot>()
  const jobs = new ScriptJobManager({ onChange: job => { if (job.endedAt !== undefined) finished.resolve(job) } })
  const request = { ...owner, runId: 'turn', callId: 'once', engine: 'python', purpose: 'report', background: true,
    assertEligible() {}, async summarize() { summaries++; return true }, ...prepared }
  await jobs.submit(request)
  const job = await finished.promise
  await jobs.submit(request)
  assert.equal(job.execution?.exitCode, 0)
  assert.equal(job.delivery?.result.status, 'failed')
  assert.equal(job.continuation, undefined)
  assert.deepEqual([starts, collected, summaries], [1, 0, 0])
  await assert.rejects(lstat(root), { code: 'ENOENT' })
})

it('admits both native file modes without widening the underlying execution policy', () => {
  const cwd = tmpdir()
  const manager = { async allocateActiveScriptStaging(): Promise<never> { assert.fail('unexpected staging') } }
  const broker: StagedScriptBroker = async () => assert.fail('unexpected execution')
  const turn = { policy: runtimeFileToolPolicy(undefined, cwd, { desktopConversation: true }), signal: new AbortController().signal,
    assertCurrent() {}, onReapUnknown() {} }
  for (const engine of ['python', 'powershell'] as ScriptEngine[]) {
    const backend = bindConversationScriptBackend(manager, broker, engine, true)
    assert.equal(typeof backend(turn)?.prepareJob, 'function')
    const direct = backend({ ...turn, policy: { ...turn.policy!, fileAccess: 'local', confirmFileWrites: false } })
    assert.ok(direct)
    assert.equal(typeof direct.prepareJob, 'function')
    assert.equal(backend({ ...turn, policy: { ...turn.policy!, fileAccess: 'local', confirmFileWrites: true } }), undefined)
    assert.equal(backend({ ...turn, policy: { ...turn.policy!, fileAccess: 'local', deniedPaths: [cwd] } }), undefined)
    assert.equal(backend({ ...turn, policy: { ...turn.policy!, fileAccess: 'local', unattended: true } }), undefined)
    assert.equal(bindScheduledScriptBackends(manager, broker)[engine](turn)?.prepareJob, undefined)
    assert.equal(bindConversationScriptBackend(manager, broker, engine)(turn)?.prepareJob, undefined)
  }
})

it('serializes full-local interpreters across engines, and fences unverified termination without blocking staged scripts', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'csep-direct-lease-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const started = scriptJobDeferred<void>(), complete = scriptJobDeferred<void>()
  const launches: string[] = []
  let nextRoot = 0
  const authority = { acquireDirectScriptLease: mockLease, async allocateActiveScriptStaging() { return { root: join(home, String(++nextRoot)), assertActive() {} } } }
  const launch: StagedScriptBroker = async (engine, code, _layout, _assert, _signal, access) => {
    launches.push(`${engine}:${code}:${access}`)
    if (code === 'wait') { started.resolve(); await complete.promise }
    if (code === 'unknown') return { state: 'reap-unknown', error: new Error('not reaped') }
    return { state: 'reaped', execution: { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false } }
  }
  const policy = runtimeFileToolPolicy(undefined, home, { desktopConversation: true })
  const turn = { policy: { ...policy, fileAccess: 'local' as const }, signal: new AbortController().signal, assertCurrent() {} }
  const unavailable = bindConversationScriptBackend({ allocateActiveScriptStaging: authority.allocateActiveScriptStaging }, launch, 'python')(turn)!
  await assert.rejects(unavailable('', 'no-lease'), /Cannot reserve/)
  const python = bindConversationScriptBackend(authority, launch, 'python', true)(turn)!
  const powershell = bindConversationScriptBackend(authority, launch, 'powershell', true)(turn)!
  const first = python('', 'wait')
  await started.promise
  const abort = new AbortController()
  const second = powershell('', 'queued', abort.signal)
  abort.abort()
  await assert.rejects(second, { name: 'AbortError' })
  const staged = bindConversationScriptBackend(authority, launch, 'powershell', true)({ ...turn, policy })!
  await staged('', 'independent')
  assert.deepEqual(launches, ['python:wait:full-local', 'powershell:independent:staged'])
  complete.resolve()
  assert.equal((await first).status, 'finished')
  await assert.rejects(powershell('', 'unknown'), /not reaped/)
  await assert.rejects(python('', 'blocked'), /could not be confirmed stopped/)
  assert.equal((await staged('', 'still available')).status, 'finished')
  assert.deepEqual(launches.slice(2), ['powershell:unknown:full-local', 'powershell:still available:staged'])
})

const nativeResources = process.env.SEP_WINDOWS_NATIVE_SCRIPT_TEST_RESOURCES
const verifyNativeHandoff = process.platform === 'win32' && process.arch === 'x64' &&
  !!nativeResources && process.env.SEP_WINDOWS_SCRIPT_DEADLINE_TEST === 'long'

for (const engine of ['python', 'powershell'] as const) it(`hands off one real Windows full-local ${engine} interpreter after 120 seconds`, {
  skip: !verifyNativeHandoff, timeout: 200_000,
}, async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'csep-job-'))
  const terminal = scriptJobDeferred<ScriptJobSnapshot>()
  const jobs = new ScriptJobManager({ onChange: snapshot => { if (snapshot.endedAt !== undefined) terminal.resolve(snapshot) } })
  t.after(async () => {
    await jobs.stopAll()
    await rm(home, { recursive: true, force: true })
  })
  const root = join(home, 'script-staging', 'v1', randomBytes(32).toString('hex'), 'active', randomBytes(16).toString('hex'))
  await mkdir(join(root, '..'), { recursive: true })
  const packagedPins = process.env.SEP_WINDOWS_NATIVE_SCRIPT_TEST_PINS
  const pins: unknown = packagedPins === undefined ? await readDevelopmentWindowsScriptPins(nativeResources!)
    : JSON.parse(await readFile(packagedPins, 'utf8'))
  assert.ok(supportsWindowsScriptLifecycle(pins))
  const broker = windowsScriptBroker({ resourcesPath: nativeResources!, imagePins: pins, systemRoot: process.env.SystemRoot, userDataDir: home })
  const turn = new AbortController()
  let launches = 0
  const outputs: string[] = []
  const backend = bindConversationScriptBackend({ acquireDirectScriptLease: mockLease, async allocateActiveScriptStaging() { return { root, assertActive() {} } } }, (...args) => {
    launches++
    return broker(...args)
  }, engine, true)
  const execute = backend({ policy: { ...runtimeFileToolPolicy(undefined, home, { desktopConversation: true }), fileAccess: 'local' },
    signal: turn.signal, assertCurrent: () => turn.signal.throwIfAborted() })!
  const prepared = await execute.prepareJob!({ signal: turn.signal, assertJobCurrent() {}, code: engine === 'python'
    ? "import time\nfrom pathlib import Path\ntime.sleep(150)\nPath('outputs/result.txt').write_text('once', encoding='ascii')"
    : "Start-Sleep -Seconds 150\n[System.IO.File]::WriteAllText((Join-Path $PWD 'outputs/result.txt'), 'once')",
  async visitOutputs(directory) { outputs.push(await readFile(join(directory, 'result.txt'), 'utf8')) } })
  const receipt = await jobs.submit({ ...owner, runId: 'turn', callId: 'native', engine, purpose: 'native handoff',
    timeoutMs: 175_000, turnSignal: turn.signal, assertEligible() {}, ...prepared })
  assert.equal(receipt.type, 'background')
  assert.ok(receipt.job.startedAt && receipt.job.handedOffAt)
  assert.ok(receipt.job.handedOffAt - receipt.job.startedAt >= SCRIPT_FRONT_WAIT_MS - 30)
  assert.deepEqual(outputs, [])
  turn.abort()
  const completed = await terminal.promise
  assert.equal(completed.state, 'finished')
  assert.equal(completed.execution?.exitCode, 0, completed.execution?.stderr)
  assert.equal(completed.jobId, receipt.job.jobId)
  assert.equal(launches, 1)
  assert.deepEqual(outputs, ['once'])
  await assert.rejects(lstat(root), { code: 'ENOENT' })
})
