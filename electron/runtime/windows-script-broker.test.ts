import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, realpath, rm, writeFile, lstat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { bindConversationPythonBackend, bindConversationScriptBackend, developmentScriptBackends, internalConversationScriptBackends, internalScheduledScriptBackends } from './conversation-script-runtime'
import { runtimeFileToolPolicy } from './file-tool-policy'
import type { TaskToolPolicy } from './run-types'
import { decodeScriptBrokerTerminal, verifyScriptBrokerResources, windowsScriptBroker } from './windows-script-broker'

const run = 'a'.repeat(32)
const frame = (overrides: object) => JSON.stringify({ version: 1, run, engine: 'python', status: 'finished', exitCode: 0,
  stdout: '', stderr: '', truncated: false, ...overrides })
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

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

it('passes full-local to the broker only for effective, confirmed desktop access', async t => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-script-access-'))
  let number = 0
  const launched: Array<string | undefined> = []
  t.after(() => rm(parent, { recursive: true, force: true }))
  const backend = bindConversationPythonBackend(
    { async allocateActiveScriptStaging() { return { root: join(parent, `stage-${++number}`), assertActive() {} } } },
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
  for (const [engine, entry] of [['python', 'program.py'], ['powershell', 'program.ps1']] as const) {
    const result = await launch(engine, 'pass', { root: stage, work: stage, scratch: stage, inputs: stage, outputs: stage }, () => {})
    assert.equal(result.state, 'not-started')
    await assert.rejects(lstat(join(stage, entry)), { code: 'ENOENT' })
  }
})

const devResources = process.env.SEP_WINDOWS_NATIVE_SCRIPT_TEST_RESOURCES
it('unpackaged Windows backend runs real native Python and exports a staged result', {
  skip: !devResources || process.platform !== 'win32' || process.arch !== 'x64',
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
  const execute = conversation.python({ policy, assertCurrent() {}, signal: new AbortController().signal })!
  const result = await execute('', `
import sys
from pathlib import Path
assert sys.platform == 'win32'
Path('scratch/probe').mkdir()
Path('outputs/result.txt').write_text('native', encoding='utf-8')
`, undefined, { binaryOutput: 'result.txt' })
  assert.equal(result.exitCode, 0, result.stderr)
  assert.equal(result.binaryFile?.toString(), 'native')
})
