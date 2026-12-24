import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile, lstat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { bindConversationPythonBackend, bindConversationScriptBackend, developmentScriptBackends, internalConversationScriptBackends, internalScheduledScriptBackends, windowsScriptBackends } from './conversation-script-runtime'
import { runtimeFileToolPolicy } from './file-tool-policy'
import { boundedScriptTimeout, SCRIPT_CLEANUP_RESERVE_MS } from './script-run-limits'
import type { TaskToolPolicy } from './run-types'
import { decodeScriptBrokerReply, decodeScriptBrokerTerminal, readDevelopmentWindowsScriptPins, ScriptBrokerStream, supportsWindowsScriptDeadline, supportsWindowsScriptLifecycle, verifyScriptBrokerResources, windowsScriptBroker } from './windows-script-broker'

const run = 'a'.repeat(32)
const frame = (overrides: object) => JSON.stringify({ version: 1, run, engine: 'python', status: 'finished', exitCode: 0,
  stdout: '', stderr: '', truncated: false, ...overrides })
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

it('accepts only ordered lifecycle frames for the same execution', () => {
  const identity = { version: 1, run, engine: 'python' }
  const phase = (phase: string, overrides?: object) => JSON.stringify({ ...identity, phase, ...overrides })
  const events: string[] = []
  const stream = () => new ScriptBrokerStream(run, 'python', 'staged', {
    started: () => events.push('started'), exited: () => events.push('exited'),
  })
  const good = stream()
  const first = `${phase('started')}\r\n`
  good.push(Buffer.from(first.slice(0, 12)))
  assert.deepEqual(events, [])
  good.push(Buffer.from(first.slice(12)))
  assert.deepEqual(events, ['started'])
  good.push(Buffer.from(`${phase('exited')}\r\n${frame({})}\r\n`))
  assert.deepEqual(events, ['started', 'exited'])
  assert.equal(good.finish().state, 'reaped')
  for (const bad of [phase('exited'), phase('started', { engine: 'powershell' }), phase('started', { run: 'b'.repeat(32) }),
    phase('started', { access: 'full-local' }), `${phase('started')}\n${phase('started')}`, `${phase('started')}\n${frame({})}`,
    frame({}), `${first}${phase('exited')}\n${frame({})}\n${frame({})}`]) {
    const broken = stream()
    broken.push(Buffer.from(`${bad}\n`))
    assert.equal(broken.finish().state, 'reap-unknown')
  }
  const preStart = stream()
  preStart.push(Buffer.from(`${JSON.stringify({ ...identity, status: 'not-started', reason: 'host-integrity' })}\n`))
  assert.equal(preStart.finish().state, 'not-started')
})

it('requires an internal build and explicit Windows x64 packaged opt-in', () => {
  const manager = { async allocateActiveScriptStaging(): Promise<never> { throw new Error('Allocated while selecting a backend') } }
  const options = { optIn: '1', packaged: true, arch: 'x64', platform: 'win32', imagePins: {}, resourcesPath: '', userDataDir: '' }
  assert.ok(internalConversationScriptBackends(options, manager)?.powershell)
  for (const override of [{ optIn: undefined }, { optIn: 'true' }, { packaged: false }, { arch: 'arm64' }, { platform: 'linux' }, { imagePins: null }]) {
    assert.equal(internalConversationScriptBackends({ ...options, ...override }, manager), undefined)
  }
})

it('loads scheduled backends only in the isolated packaged candidate', () => {
  const manager = { async allocateActiveScriptStaging(): Promise<never> { throw new Error('Allocated while loading backends') } }
  const options = { optIn: '1', packaged: true, arch: 'x64', platform: 'win32', imagePins: {}, resourcesPath: '', userDataDir: '' }
  const enabled = internalScheduledScriptBackends(options, true, manager)
  assert.ok(enabled?.python && enabled.powershell)
  for (const disabled of [{ optIn: undefined }, { packaged: false }, { imagePins: null }, { platform: 'linux' }]) {
    assert.equal(internalScheduledScriptBackends({ ...options, ...disabled }, true, manager), undefined)
  }
  assert.equal(internalScheduledScriptBackends(options, false, manager), undefined)
})

it('binds PowerShell to the trusted launcher, never collecting outputs after cancellation or launch failure', async t => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-powershell-chat-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  let index = 0
  const launchModes: string[] = []
  const backend = bindConversationScriptBackend({ async allocateActiveScriptStaging() {
    return { root: join(parent, `stage-${++index}`), assertActive() {} }
  } }, async (engine, code, _layout, _assertActive, signal, access) => {
    assert.equal(engine, 'powershell')
    assert.ok(signal)
    launchModes.push(access!)
    if (code === 'throw') return { state: 'not-started', error: new Error('Runtime unavailable') }
    return { state: 'reaped', execution: { status: 'cancelled', exitCode: 122, stdout: '', stderr: '', truncated: false } }
  }, 'powershell')
  const turn = { signal: new AbortController().signal, assertCurrent() {} }
  const policy = runtimeFileToolPolicy(undefined, parent, { desktopConversation: true })
  const run = backend({ ...turn, policy })!
  const options = { visitOutputs: async () => assert.fail('An unsuccessful run collected output') }
  assert.equal((await run('', 'sleep', undefined, options)).status, 'cancelled')
  await assert.rejects(run('', 'throw', undefined, options), /Runtime unavailable/)
  await assert.rejects(run('', 'sleep', undefined, { binaryOutput: 'replacement.bin' }), /Invalid staged script output/)
  assert.deepEqual(launchModes, ['staged', 'staged'])
  for (const name of ['stage-1', 'stage-2']) await assert.rejects(realpath(join(parent, name)), { code: 'ENOENT' })
})

it('does not select native execution for a turn with explicit managed path rules', () => {
  const backend = bindConversationPythonBackend(
    { async allocateActiveScriptStaging() { throw new Error('Allocated while selecting a backend') } },
    async () => { throw new Error('Launched while selecting a backend') },
  )
  const policy: TaskToolPolicy = { allowedPaths: [], deniedPaths: [], allowedTools: [], commandPolicy: 'restricted',
    approvalMode: 'confirm-each', workspaceDir: 'workspace', fileAccess: 'workspace' }
  const turn = { assertCurrent() {}, signal: new AbortController().signal }
  assert.ok(backend({ ...turn, policy }))
  for (const paths of [{ allowedPaths: ['input'] }, { deniedPaths: ['private'] }]) {
    assert.equal(backend({ ...turn, policy: { ...policy, ...paths } }), undefined)
  }
})

it('enables Windows direct arrangements only with existing storage and effective local access', async () => {
  const options = { resourcesPath: tmpdir(), userDataDir: tmpdir(), imagePins: {} }
  const manager = { async allocateActiveScriptStaging() { return assert.fail('unexpected staging') } }
  const unsupported = windowsScriptBackends(options, manager, false)
  const backends = windowsScriptBackends(options, { ...manager, async acquireDirectScriptLease() { return async () => {} } }, true)
  for (const engine of ['python', 'powershell'] as const) {
    assert.equal(unsupported.conversation[engine].directArrangement, undefined)
    assert.equal(backends.conversation[engine].directArrangement, true)
    assert.equal(backends.scheduled![engine].directArrangement, undefined)
    const policy = { ...runtimeFileToolPolicy(undefined, tmpdir()), fileAccess: 'local' as const }
    const turn = { policy, directEntry: 'arrangement' as const, signal: new AbortController().signal, assertCurrent() {} }
    assert.ok(backends.conversation[engine](turn))
    assert.equal(backends.conversation[engine]({ ...turn, policy: { ...policy, confirmFileWrites: true } }), undefined)
    const execute = backends.conversation[engine](turn)!
    policy.deniedPaths = ['blocked']
    await assert.rejects(execute('', 'pass'), /policy changed/)
  }
})

it('passes full-local to the broker only for effective, confirmed desktop access', async t => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-script-access-'))
  let number = 0
  const launched: Array<string | undefined> = []
  t.after(() => rm(parent, { recursive: true, force: true }))
  const backend = bindConversationPythonBackend(
    { acquireDirectScriptLease: async () => async () => {},
      async allocateActiveScriptStaging() { return { root: join(parent, `stage-${++number}`), assertActive() {} } } },
    async (_engine, _code, _layout, _assertActive, _signal, access) => {
      launched.push(access)
      return { state: 'reaped', execution: { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false } }
    },
  )
  const saved = { preset: 'full-local', allowedTools: ['read', 'write'], allowedPaths: [], deniedPaths: [],
    commandPolicy: 'disabled', approvalMode: 'confirm-each' } as const
  const makePolicy = (preset: 'full-local' | 'read-only', fullFileAccess: boolean, unattended = false) => runtimeFileToolPolicy(
    { ...saved, allowedTools: [...saved.allowedTools], allowedPaths: [], deniedPaths: [], requireApprovalFor: [], preset }, parent,
    { desktopConversation: true, fullFileAccess, unattended },
  )
  const turn = { assertCurrent() {}, signal: new AbortController().signal }
  const granted = makePolicy('full-local', true)
  for (const policy of [granted, makePolicy('full-local', false), makePolicy('read-only', true)]) {
    const execute = backend({ ...turn, policy })
    assert.ok(execute)
    await execute('', 'pass')
  }
  assert.deepEqual(launched, ['full-local', 'staged', 'staged'])
  for (const policy of [makePolicy('full-local', true, true), { ...granted, confirmFileWrites: true },
    { ...granted, allowedTools: ['read'] }, { ...granted, allowedTools: ['write'] },
    { ...granted, allowedPaths: ['selected'] }, { ...granted, deniedPaths: ['blocked'] }]) {
    assert.equal(backend({ ...turn, policy }), undefined)
  }
  assert.equal(backend({ ...turn, policy: granted, assertCurrent: undefined }), undefined)
})

it('treats interpreter text as payload and never infers a stop from the interpreter exit code', () => {
  const errorText = frame({ exitCode: 122, status: 'cancelled' })
  const stderr = Buffer.from(errorText).toString('base64')
  for (const exitCode of [122, 124]) {
    assert.deepEqual(decodeScriptBrokerTerminal(frame({ exitCode, stderr }), run, 'python'),
      { status: 'finished', exitCode, truncated: false, stdout: '', stderr: errorText })
  }
  assert.equal(decodeScriptBrokerTerminal(frame({ exitCode: 124, status: 'timed-out' }), run, 'python').status, 'timed-out')
  const full = frame({ access: 'full-local' })
  assert.equal(decodeScriptBrokerTerminal(full, run, 'python', 'full-local').status, 'finished')
  assert.throws(() => decodeScriptBrokerTerminal(full, run, 'python'))
  assert.throws(() => decodeScriptBrokerTerminal(frame({}), run, 'python', 'full-local'))
  for (const bad of ['', frame({ version: 2 }), frame({ run: 'b'.repeat(32) }), frame({ engine: 'powershell' }),
    frame({ status: 'cancelled' }), frame({ stdout: '?' }), frame({ stderr: Buffer.alloc(16 * 1024 + 1).toString('base64') }),
    `${frame({})}\n${frame({})}`]) assert.throws(() => decodeScriptBrokerTerminal(bad, run, 'python'))
})

it('only accepts a broker refusal bound to the current run, engine and access mode', () => {
  const refusal = { version: 1, run, engine: 'python', status: 'not-started', reason: 'host-integrity' }
  const reply = (data: object, access: 'staged' | 'full-local' = 'staged') => decodeScriptBrokerReply(JSON.stringify(data), run, 'python', access)
  for (const [reason, name] of [['host-integrity', 'NativeScriptHostIntegrity'], ['elevated-host', 'NativeScriptElevatedHost']] as const) {
    const result = reply({ ...refusal, reason })
    assert.equal(result.state, 'not-started')
    assert.match(String(result.error), new RegExp(name))
  }
  assert.equal(reply({ ...refusal, access: 'full-local' }, 'full-local').state, 'not-started')
  const busy = { ...refusal, reason: 'direct-busy' }
  assert.equal(reply(busy).state, 'reap-unknown')
  const direct = reply({ ...busy, access: 'full-local' }, 'full-local')
  assert.equal(direct.state, 'not-started')
  assert.equal((direct.error as Error).name, 'NativeScriptDirectBusy')
  assert.equal(reply(refusal, 'full-local').state, 'reap-unknown')
  for (const extra of [{ access: 'full-local' }, { run: 'b'.repeat(32) }, { engine: 'powershell' }, { version: 2 }, { reason: 'other' }, { stderr: '' }]) {
    assert.equal(reply({ ...refusal, ...extra }).state, 'reap-unknown')
  }
  const wire = JSON.stringify(refusal)
  for (const invalid of ['', `${wire}\n${wire}`, 'Script broker rejected the host: host-integrity']) {
    assert.equal(decodeScriptBrokerReply(invalid, run, 'python', 'staged').state, 'reap-unknown')
  }
  assert.equal(decodeScriptBrokerReply(frame({ stdout: Buffer.from(wire).toString('base64') }), run, 'python', 'staged').state, 'reaped')
})

it('never extends script time and refuses invalid or exhausted scheduled budgets', () => {
  for (const timeout of [0, -1, 1.5, NaN, Infinity, 7_200_001]) {
    assert.throws(() => boundedScriptTimeout(timeout), /deadline/)
    assert.throws(() => boundedScriptTimeout(timeout, () => 120_000), /deadline/)
  }
  assert.equal(boundedScriptTimeout(7_200_000), 7_200_000)
  assert.equal(boundedScriptTimeout(9000), 9000)
  assert.equal(boundedScriptTimeout(9000, () => 120_000), 9000)
  assert.equal(boundedScriptTimeout(9000, () => SCRIPT_CLEANUP_RESERVE_MS + 42.5), 42)
  for (const remaining of [NaN, Infinity, -Infinity, SCRIPT_CLEANUP_RESERVE_MS, 0]) {
    assert.throws(() => boundedScriptTimeout(9000, () => remaining), /剩余时间不足/)
  }
})

it('reports not-started when the verified Windows broker disappears before spawn', async t => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'csep-missing-broker-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'native-chat-sandbox'), stage = join(dir, run)
  const broker = join(root, 'csep-script-broker.exe')
  await mkdir(join(root, 'python'), { recursive: true })
  await mkdir(stage)
  await writeFile(broker, 'broker')
  await writeFile(join(root, 'python', 'python.exe'), 'python')
  const imagePins = { version: 3, files: { 'csep-script-broker.exe': digest('broker'), 'python/python.exe': digest('python') } }
  const launch = windowsScriptBroker({ resourcesPath: dir, imagePins, systemRoot: dir, userDataDir: dir })
  let checks = 0
  const events: string[] = []
  const result = await launch('powershell', 'exit 0', { root: stage, work: stage, scratch: stage, inputs: stage, outputs: stage },
    () => { if (++checks === 2) unlinkSync(broker) }, undefined, 'full-local', 5000,
    { started: () => events.push('started'), exited: () => events.push('exited') })
  assert.equal(checks, 2)
  assert.deepEqual(events, [])
  assert.equal(result.state, 'not-started')
  assert.match(String(result.error), /resources are unavailable/)
})

it('rechecks the scheduled deadline after Windows resource verification and source staging', async t => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'csep-budget-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'native-chat-sandbox'), stage = join(dir, run)
  await mkdir(join(root, 'python'), { recursive: true })
  await mkdir(stage)
  await writeFile(join(root, 'csep-script-broker.exe'), 'broker')
  await writeFile(join(root, 'python', 'python.exe'), 'python')
  const imagePins = { version: 3, files: { 'csep-script-broker.exe': digest('broker'), 'python/python.exe': digest('python') } }
  const launch = windowsScriptBroker({ resourcesPath: dir, imagePins, systemRoot: dir, userDataDir: dir })
  for (const [engine, file] of [['python', 'program.py'], ['powershell', 'program.ps1']] as const) {
    const result = await launch(engine, 'pass', { root: stage, work: stage, scratch: stage, inputs: stage, outputs: stage },
      () => {}, undefined, 'staged', 9000, undefined, () => SCRIPT_CLEANUP_RESERVE_MS)
    assert.equal(result.state, 'not-started')
    assert.match(String(result.error), /剩余时间不足/)
    assert.ok((await readFile(join(stage, file), 'utf8')).endsWith('pass'))
  }
})

it('checks complete pinned contents and rejects missing or changed resources before staging source', async t => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'csep-script-broker-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'native-chat-sandbox'), broker = join(root, 'csep-script-broker.exe')
  const stage = join(dir, run)
  await mkdir(join(root, 'python'), { recursive: true })
  await mkdir(stage)
  await writeFile(broker, 'broker')
  await writeFile(join(root, 'python', 'python.exe'), 'python')
  const pins = { version: 1, files: { 'csep-script-broker.exe': digest('broker'), 'python/python.exe': digest('python') } }
  const options = { resourcesPath: dir, userDataDir: dir }
  const manager = { async allocateActiveScriptStaging(): Promise<never> { assert.fail('Allocated while loading backends') } }
  await assert.rejects(developmentScriptBackends('windows', options, manager), { code: 'ENOENT' })
  await writeFile(join(dir, 'native-chat-sandbox.images.json'), JSON.stringify(pins))
  const ready = await developmentScriptBackends('windows', options, manager)
  assert.equal(typeof ready.conversation.python, 'function')
  assert.equal(typeof ready.conversation.powershell, 'function')
  assert.equal(typeof ready.scheduled?.python, 'function')
  assert.equal(await verifyScriptBrokerResources(root, pins), broker)
  await assert.rejects(verifyScriptBrokerResources(root, { ...pins, files: { ...pins.files, 'python/extraneous.dll': digest('extra') } }))
  await assert.rejects(verifyScriptBrokerResources(join(dir, 'missing'), pins))
  await writeFile(broker, 'changed')
  await assert.rejects(developmentScriptBackends('windows', options, manager), /resources are unavailable/)
  await assert.rejects(verifyScriptBrokerResources(root, pins))
  const launch = windowsScriptBroker({ resourcesPath: dir, imagePins: pins, systemRoot: dir, userDataDir: dir })
  assert.equal(supportsWindowsScriptDeadline(pins), false)
  assert.equal(supportsWindowsScriptDeadline({ ...pins, version: 2 }), true)
  assert.equal(supportsWindowsScriptDeadline({ ...pins, version: 3 }), true)
  assert.equal(supportsWindowsScriptLifecycle({ ...pins, version: 2 }), false)
  assert.equal(supportsWindowsScriptLifecycle({ ...pins, version: 3 }), true)
  for (const [engine, entry] of [['python', 'program.py'], ['powershell', 'program.ps1']] as const) {
    const result = await launch(engine, 'pass', { root: stage, work: stage, scratch: stage, inputs: stage, outputs: stage }, () => {})
    assert.equal(result.state, 'not-started')
    await assert.rejects(lstat(join(stage, entry)), { code: 'ENOENT' })
  }
})

const devResources = process.env.SEP_WINDOWS_NATIVE_SCRIPT_TEST_RESOURCES
const windowsResourcesUnavailable = !devResources || process.platform !== 'win32' || process.arch !== 'x64'

it('Windows full-local brokers exclude both engines until cancellation without blocking staged runs', {
  skip: process.env.SEP_WINDOWS_SCRIPT_MUTEX_TEST !== '1', timeout: 150_000,
}, async t => {
  assert.ok(!windowsResourcesUnavailable, 'Expected Windows x64 and prepared native resources.')
  const userDataDir = await mkdtemp(join(await realpath(tmpdir()), 'csep-mutex-'))
  const imagePins = await readDevelopmentWindowsScriptPins(devResources!)
  const launch = windowsScriptBroker({ resourcesPath: devResources!, imagePins, userDataDir, systemRoot: process.env.SystemRoot })
  let sequence = 0, uncertain = false
  t.after(async () => { if (!uncertain) await rm(userDataDir, { recursive: true, force: true }) })
  const execute = async (engine: 'python' | 'powershell', access: 'full-local' | 'staged', code: string, signal?: AbortSignal) => {
    const root = join(userDataDir, 'script-staging', 'v1', 'b'.repeat(64), 'active', String(++sequence).padStart(32, '0'))
    const work = join(root, 'execution-copy')
    const layout = { root, work, inputs: join(work, 'inputs'), outputs: join(work, 'outputs'), scratch: join(work, 'scratch') }
    await Promise.all([layout.inputs, layout.outputs, layout.scratch].map(path => mkdir(path, { recursive: true })))
    try {
      const result = await launch(engine, code, layout, () => {}, signal, access, 60_000)
      if (result.state === 'reap-unknown') uncertain = true
      return result
    } catch (error) { uncertain = true; throw error }
  }
  const marker = join(userDataDir, 'script-staging', 'v1', 'b'.repeat(64), 'active', '1'.padStart(32, '0'), 'execution-copy', 'scratch', 'started')
  const controller = new AbortController()
  const owner = execute('powershell', 'full-local',
    "$ErrorActionPreference='Stop'; New-Item -Path scratch/started -ItemType File | Out-Null; Start-Sleep -Seconds 90", controller.signal)
  const checkPython = async (access: 'full-local' | 'staged') => {
    const reply = await execute('python', access, "print('ready')")
    assert.equal(reply.state, 'reaped', 'error' in reply ? String(reply.error) : undefined)
    assert.equal(reply.execution.exitCode, 0)
    assert.equal(reply.execution.stdout.trim(), 'ready')
  }
  try {
    for (let i = 0; i < 300; i++) {
      const early = await Promise.race([owner, delay(50)])
      if (early) assert.fail('error' in early ? String(early.error) : `Owner exited early: ${early.execution.status}`)
      if ((await lstat(marker).catch(() => undefined))?.isFile()) break
    }
    assert.ok((await lstat(marker)).isFile())
    for (const engine of ['python', 'powershell'] as const) {
      const refused = await execute(engine, 'full-local', 'exit')
      assert.equal(refused.state, 'not-started')
      assert.ok(refused.error instanceof Error && refused.error.name === 'NativeScriptDirectBusy')
    }
    await checkPython('staged')
  } finally {
    controller.abort()
    await owner
  }
  const stopped = await owner
  assert.equal(stopped.state, 'reaped')
  assert.equal(stopped.execution.status, 'cancelled')
  await checkPython('full-local')
})

it('a restricted Windows host reports a pre-launch refusal for both engines without collecting output', {
  skip: windowsResourcesUnavailable || process.env.SEP_WINDOWS_NATIVE_SCRIPT_RESTRICTED_HOST_TEST !== '1',
}, async t => {
  const userDataDir = await mkdtemp(join(await realpath(tmpdir()), 'csep-native-restricted-'))
  t.after(() => rm(userDataDir, { recursive: true, force: true }))
  const active = join(userDataDir, 'script-staging', 'v1', 'b'.repeat(64), 'active')
  await mkdir(active, { recursive: true })
  const root = join(active, run)
  const options = { resourcesPath: devResources!, userDataDir, systemRoot: process.env.SystemRoot }
  const manager = { async allocateActiveScriptStaging() { return { root, assertActive() {} } } }
  const { conversation } = await developmentScriptBackends('windows', options, manager)
  const imagePins = await readDevelopmentWindowsScriptPins(devResources!)
  const launch = windowsScriptBroker({ ...options, imagePins })
  const lifecycle = {
    started: () => assert.fail('A pre-launch refusal reported that the interpreter started'),
    exited: () => assert.fail('A pre-launch refusal reported that the interpreter exited'),
  }
  const policy = runtimeFileToolPolicy(undefined, userDataDir, { desktopConversation: true })
  for (const engine of ['python', 'powershell'] as const) {
    const backends = [conversation[engine]]
    if (supportsWindowsScriptLifecycle(imagePins)) backends.push(bindConversationScriptBackend(manager,
      (engine, code, layout, assertActive, signal, access, timeout) => launch(engine, code, layout, assertActive, signal, access, timeout, lifecycle), engine))
    for (const backend of backends) {
      const execute = backend?.({ policy, assertCurrent() {}, signal: new AbortController().signal })
      assert.ok(execute)
      await assert.rejects(execute('', engine === 'python' ? 'raise SystemExit(2)' : 'exit 2', undefined, {
        visitOutputs: async () => assert.fail('A pre-launch refusal collected output'),
      }), { name: 'NativeScriptHostIntegrity' })
      await assert.rejects(lstat(root), { code: 'ENOENT' })
    }
  }
})
it('Windows interpreters honor pinned extended deadlines and reap on timeout or explicit cancellation', {
  skip: !process.env.SEP_WINDOWS_SCRIPT_DEADLINE_TEST || !devResources || process.platform !== 'win32' || process.arch !== 'x64',
  timeout: 200_000,
}, async t => {
  const userDataDir = await mkdtemp(join(await realpath(tmpdir()), 'csep-native-deadline-'))
  t.after(() => rm(userDataDir, { recursive: true, force: true }))
  const externalPins = process.env.CSEP_TEST_WINDOWS_SCRIPT_PINS
  const imagePins = externalPins ? JSON.parse(await readFile(externalPins, 'utf8')) as unknown : await readDevelopmentWindowsScriptPins(devResources!)
  assert.equal(supportsWindowsScriptDeadline(imagePins), true)
  const reportsLifecycle = supportsWindowsScriptLifecycle(imagePins)
  const active = join(userDataDir, 'script-staging', 'v1', 'b'.repeat(64), 'active')
  const launch = windowsScriptBroker({ resourcesPath: devResources!, imagePins, userDataDir, systemRoot: process.env.SystemRoot })
  const engines = process.env.SEP_WINDOWS_SCRIPT_DEADLINE_TEST === 'python' ? ['python'] as const : ['python', 'powershell'] as const
  await Promise.all(engines.map(async (engine, index) => {
    async function execute(ms: number, code: string, deadline: number, signal?: AbortSignal, onPrepare?: (scratch: string) => void) {
      const root = join(active, `${ms + index * 10}`.padStart(32, '0'))
      const work = join(root, 'execution-copy')
      const layout = { root, work, inputs: join(work, 'inputs'), outputs: join(work, 'outputs'), scratch: join(work, 'scratch') }
      await Promise.all([layout.inputs, layout.outputs, layout.scratch].map(path => mkdir(path, { recursive: true })))
      onPrepare?.(layout.scratch)
      const phases: string[] = []
      const result = await launch(engine, code, layout, () => {}, signal, 'staged', deadline, reportsLifecycle
        ? { started: () => phases.push('started'), exited: () => phases.push('exited') } : undefined)
      assert.equal(result.state, 'reaped', 'error' in result ? String(result.error) : undefined)
      assert.deepEqual(phases, reportsLifecycle ? ['started', 'exited'] : [])
      return result.execution
    }
    const long = process.env.SEP_WINDOWS_SCRIPT_DEADLINE_TEST === 'long'
    const seconds = long ? 150 : 2
    const timed = await execute(1, engine === 'python' ? 'import time; time.sleep(10)' : 'Start-Sleep -Seconds 10', 1_000)
    assert.equal(timed.status, 'timed-out')
    const done = await execute(2, engine === 'python' ? `import time; time.sleep(${seconds}); print('once')` : `Start-Sleep -Seconds ${seconds}; Write-Output once`, (seconds + 12) * 1_000)
    assert.equal(done.exitCode, 0, done.stderr)
    assert.equal(done.stdout.trim(), 'once')
    const controller = new AbortController()
    let scratch = ''
    const finished = execute(3, engine === 'python'
      ? "from pathlib import Path\nimport time\nPath('scratch/started').touch()\ntime.sleep(60)"
      : 'New-Item -Path scratch/started -ItemType File | Out-Null; Start-Sleep -Seconds 60', 60_000, controller.signal,
    path => { scratch = path })
    const outcome = finished.then(value => ({ value }))
    try {
      let started = false
      for (let i = 0; i < 300 && !started; i++) {
        const result = await Promise.race([outcome, delay(50)])
        assert.equal(result, undefined, 'Interpreter returned before the explicit cancellation')
        started = !!scratch && (await lstat(join(scratch, 'started')).catch(() => undefined))?.isFile() === true
      }
      assert.equal(started, true, 'Interpreter did not reach the cancellation checkpoint')
    } finally { controller.abort(); await finished }
    const cancelled = await finished
    assert.equal(cancelled.status, 'cancelled')
  }))
})

for (const engine of ['python', 'powershell'] as const) it(`unpackaged Windows backend runs real native ${engine} and exports a staged result`, {
  skip: windowsResourcesUnavailable,
}, async t => {
  const userDataDir = await mkdtemp(join(await realpath(tmpdir()), 'csep-native-dev-'))
  t.after(() => rm(userDataDir, { recursive: true, force: true }))
  const active = join(userDataDir, 'script-staging', 'v1', 'b'.repeat(64), 'active')
  await mkdir(active, { recursive: true })
  const root = join(active, run)
  const { conversation } = await developmentScriptBackends('windows', { resourcesPath: devResources!, userDataDir, systemRoot: process.env.SystemRoot }, {
    async allocateActiveScriptStaging() { return { root, assertActive() {} } },
  })
  const policy = runtimeFileToolPolicy(undefined, userDataDir, { desktopConversation: true })
  const execute = conversation[engine]?.({ policy, assertCurrent() {}, signal: new AbortController().signal })
  assert.ok(execute)
  const output = '\u7ed3\u679c.txt'
  const expected = Buffer.from([0, 10, 0x80, 0xff])
  let delivered: Buffer | undefined
  const result = await execute('', engine === 'python' ? `
import sys
from pathlib import Path
assert sys.platform == 'win32'
Path('scratch/probe').mkdir()
Path('outputs/${output}').write_bytes(Path('inputs/sample.txt').read_bytes())
` : `
$ErrorActionPreference = 'Stop'
New-Item -Path 'scratch/probe' -ItemType Directory | Out-Null
Copy-Item -LiteralPath 'inputs/sample.txt' -Destination 'outputs/${output}'
`, undefined, { inputs: new Map([['sample.txt', expected]]),
    async visitOutputs(directory) { delivered = await readFile(join(directory, output)) } })
  assert.equal(result.exitCode, 0, result.stderr)
  assert.deepEqual(delivered, expected)
})

for (const engine of ['python', 'powershell'] as const) it(`Windows ${engine} edits originals across directories with approved arrangement access`, {
  skip: windowsResourcesUnavailable,
}, async t => {
  const userDataDir = await mkdtemp(join(await realpath(tmpdir()), 'csep-win-direct-'))
  t.after(() => rm(userDataDir, { recursive: true, force: true }))
  const active = join(userDataDir, 'script-staging', 'v1', 'b'.repeat(64), 'active')
  const root = join(active, run)
  await mkdir(active, { recursive: true })
  const originals: string[] = []
  for (const directory of ['first', 'second']) {
    const folder = join(userDataDir, directory)
    await mkdir(folder)
    const file = join(folder, 'original.txt')
    await writeFile(file, 'before')
    originals.push(file)
  }
  let leased = false
  const manager = {
    async allocateActiveScriptStaging() { return { root, assertActive() {} } },
    async acquireDirectScriptLease(stage: string) {
      assert.equal(stage, root)
      assert.equal(leased, false)
      leased = true
      return async () => { leased = false }
    },
  }
  const { conversation } = await developmentScriptBackends('windows', {
    resourcesPath: devResources!, userDataDir, systemRoot: process.env.SystemRoot,
  }, manager)
  const backend = conversation[engine]
  assert.equal(backend?.directArrangement, true)
  const policy = { ...runtimeFileToolPolicy(undefined, userDataDir), fileAccess: 'local' as const }
  const execute = backend?.({ policy, directEntry: 'arrangement', assertCurrent() {}, signal: new AbortController().signal })
  assert.ok(execute)
  const code = engine === 'python' ? `
from pathlib import Path
for name in ${JSON.stringify(originals)}:
    path = Path(name)
    path.write_bytes(path.read_bytes() + b'-after')
` : `
$ErrorActionPreference = 'Stop'
foreach ($path in @(${originals.map(file => "'" + file.replaceAll("'", "''") + "'").join(',')})) {
  [IO.File]::WriteAllText($path, [IO.File]::ReadAllText($path) + '-after')
}
`
  const result = await execute('', code)
  assert.equal(result.exitCode, 0, result.stderr)
  for (const file of originals) assert.equal(await readFile(file, 'utf8'), 'before-after')
  assert.equal(leased, false)
  await assert.rejects(lstat(root), { code: 'ENOENT' })
})

for (const engine of ['python', 'powershell'] as const) it(`validates nested staged input paths over MAX_PATH before launching ${engine}`, {
  skip: windowsResourcesUnavailable,
}, async t => {
  const userDataDir = await mkdtemp(join(await realpath(tmpdir()), 'csep-long-input-'))
  t.after(() => rm(userDataDir, { recursive: true, force: true }))
  const active = join(userDataDir, 'script-staging', 'v1', 'b'.repeat(64), 'active')
  await mkdir(active, { recursive: true })
  const root = join(active, run)
  const source = join(userDataDir, 'source')
  const name = 'd'.repeat(Math.max(40, 270 - join(root, 'execution-copy', 'inputs', 'skill', 'x').length))
  await mkdir(join(source, name), { recursive: true })
  await writeFile(join(source, name, 'data.txt'), 'pinned input')
  assert.ok(join(root, 'execution-copy', 'inputs', 'skill', name).length >= 260)
  const { conversation } = await developmentScriptBackends('windows', { resourcesPath: devResources!, userDataDir, systemRoot: process.env.SystemRoot }, {
    async allocateActiveScriptStaging() { return { root, assertActive() {} } },
  })
  const execute = conversation[engine]?.({ policy: runtimeFileToolPolicy(undefined, userDataDir, { desktopConversation: true }),
    assertCurrent() {}, signal: new AbortController().signal })
  assert.ok(execute)
  const result = await execute('', engine === 'python' ? `from pathlib import Path
assert Path('inputs/skill/${name}/data.txt').read_text() == 'pinned input'
print('once')` : 'Write-Output once', undefined, {
    inputDirectories: new Map([['skill', { path: source, authorize: () => true }]]), async visitOutputs() {},
  })
  assert.equal(result.exitCode, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'once')
  await assert.rejects(lstat(root), { code: 'ENOENT' })
})
