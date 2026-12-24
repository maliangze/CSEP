import * as assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, parse } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { assertMacPreparationSpace, macPreparationBytes, waitForMacExtraction, withMacPreparation } from './mac-script-preparation'
import { captureMacDirectRoots, macDirectParameters, macPowerShellSupported, macScriptBroker, macScriptCommand, macScriptExecutionFailure, macScriptProfile, runGuardedMacDirect } from './mac-script-broker'
import { ScriptStagingStore, type DirectRecordWriter } from '../data/script-staging-store'
import { MacDirectJournal } from '../data/mac-direct-journal'
import { readMacProfiles, registerMacProfile } from '../data/mac-direct-profiles'
import { ScopePath } from '../data/scope-path'
import { TaskManager } from './task-manager'
import { macDirectJournal, withMacDirectLease } from './mac-direct-lease'
import { runPythonProcess } from './python-runtime'
import { PythonFileError, pythonTreeBytes } from '../data/python-file-tree'
import { bindConversationScriptBackend, developmentScriptBackends, MacDirectGrants, macScriptBackends, verifiedMacScriptBackends } from './conversation-script-runtime'
import { ScriptJobManager, scriptJobDeferred, type ScriptJobSnapshot } from './script-job-manager'
import { runtimeFileToolPolicy } from './file-tool-policy'
import type { TaskToolPolicy } from './run-types'
import type { ScriptExecutionResult } from './script-execution'
import { runStagedScript, type StagedScriptLayout } from './staged-script-runtime'
import { runScheduledNativeFixture } from './scheduled-native-fixture'
import { SCRIPT_CLEANUP_RESERVE_MS } from './script-run-limits'

const resources = process.env.SEP_MAC_NATIVE_PYTHON_TEST_RESOURCES
const skip = process.platform !== 'darwin' || !resources
const layout: StagedScriptLayout = { root: '', work: '', inputs: '', scratch: '', outputs: '' }

test('macOS runtime capacity accounts for both copies, allocation and guest space before writing', () => {
  const archive = gzipSync(Buffer.alloc(1024))
  const needed = BigInt(archive.length + 1024 + 64 * 1024 ** 2 + pythonTreeBytes * 2)
  assert.equal(macPreparationBytes(archive), needed)
  assertMacPreparationSpace(archive, needed)
  assert.throws(() => assertMacPreparationSpace(archive, needed - 1n), { code: 'WORKSPACE_LIMIT_EXCEEDED' })
  assert.throws(() => macPreparationBytes(Buffer.alloc(3)), /runtime size/)
  assert.throws(() => macPreparationBytes(gzipSync('')), /runtime size/)
  archive.writeUInt32LE(0xffffffff, archive.length - 4)
  assert.throws(() => macPreparationBytes(archive), /runtime size/)
})

test('macOS preparation serializes writes, removes cancelled waiters and releases on failure', async () => {
  const active = new AbortController(), cancelled = new AbortController()
  const events: string[] = []
  let finish!: () => void
  const first = withMacPreparation(active.signal, async () => {
    events.push('first')
    await new Promise<void>(resolve => { finish = resolve })
    throw new Error('extraction failed')
  })
  const second = withMacPreparation(cancelled.signal, async () => assert.fail('cancelled waiter started'))
  const third = withMacPreparation(active.signal, async () => events.push('third'))
  cancelled.abort()
  await assert.rejects(second, { name: 'AbortError' })
  assert.deepEqual(events, ['first'])
  finish()
  await assert.rejects(first, /extraction failed/)
  await third
  await assert.rejects(withMacPreparation(cancelled.signal, async () => assert.fail()), { name: 'AbortError' })
  await withMacPreparation(active.signal, async () => events.push('last'))
  assert.deepEqual(events, ['first', 'third', 'last'])
})

async function cancelExtraction(file: string, args: string[]): Promise<void> {
  const controller = new AbortController()
  const child = spawn(file, args, { windowsHide: true, timeout: 10_000, killSignal: 'SIGKILL' })
  let closed = false
  child.once('close', () => { closed = true })
  const spawned = once(child, 'spawn')
  const stopped = waitForMacExtraction(child, controller.signal)
  await spawned
  controller.abort()
  await assert.rejects(stopped, { name: 'AbortError' })
  assert.ok(closed)
  assert.ok(child.killed)
}

test('macOS preparation waits for child close before allowing cancellation cleanup', async () => {
  await cancelExtraction(process.execPath, ['-e', 'process.stdin.resume()'])
})

for (const scenario of ['cancel', 'over-budget'] as const) test(`managed subprocess confirms ${scenario} without retaining an unknown job`, async t => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-managed-process-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const root = join(parent, 'run')
  const phases: string[] = []
  const backend = bindConversationScriptBackend({ async allocateActiveScriptStaging() { return { root, assertActive() {} } } },
    async (_engine, code, stage, _active, signal, _access, timeoutMs, lifecycle) => {
      try {
        const execution = await runPythonProcess(process.execPath, ['-e', code], {
          cwd: stage.work, timeoutMs: timeoutMs!, signal, env: { PATH: '' }, lifecycle: {
            started() { phases.push('started'); lifecycle!.started() },
            exited() { phases.push('exited'); lifecycle!.exited() },
          },
        })
        return { state: 'reaped', execution }
      } catch (error) { return macScriptExecutionFailure(error) }
    }, 'python', true)
  const turn = new AbortController()
  const execute = backend({ policy: runtimeFileToolPolicy(undefined, parent, { desktopConversation: true }),
    signal: turn.signal, assertCurrent() {} })!
  const prepared = await execute.prepareJob!({ assertJobCurrent() {}, visitOutputs: async () => assert.fail('unexpected delivery'),
    code: scenario === 'cancel' ? 'setTimeout(() => {}, 30000)' :
      `const fs=require('node:fs');fs.writeFileSync('scratch/large','');fs.truncateSync('scratch/large',${2 * pythonTreeBytes + 1})` })
  const terminal = scriptJobDeferred<ScriptJobSnapshot>()
  const manager = new ScriptJobManager({ frontWaitMs: scenario === 'cancel' ? 10 : 60_000,
    onChange(job) { if (job.endedAt !== undefined) terminal.resolve(job) } })
  const owner = { taskId: 'task', scopeKey: 'scope' }
  const receipt = await manager.submit({ ...owner, runId: 'turn', callId: 'once', engine: 'python', purpose: scenario,
    timeoutMs: 15_000, turnSignal: turn.signal, ...prepared, assertEligible() {} })
  if (scenario === 'cancel') {
    assert.equal(receipt.type, 'background')
    turn.abort()
    assert.equal(manager.cancel(owner, receipt.job.jobId), true)
  }
  assert.equal((await terminal.promise).state, scenario === 'cancel' ? 'cancelled' : 'failed')
  assert.deepEqual(phases, ['started', 'exited'])
  await assert.rejects(lstat(root), { code: 'ENOENT' })
})

test('native macOS cancels tar and waits for close before cleanup', { skip }, async t => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-tar-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  await cancelExtraction('/usr/bin/tar', ['-xzf', '-', '-C', parent])
  assert.deepEqual(await readdir(parent), [])
})

function describeExit({ status, exitCode, terminationSignal, stdout, stderr }: ScriptExecutionResult): string {
  const checkpoint = stdout.split(/\r?\n/).filter(line => /^CSEP:(entered|uname|ctypes|icu|ready|partial|isolated|written)$/.test(line)).at(-1)
  return `${status}, exit=${exitCode}, signal=${terminationSignal ?? 'none'}, checkpoint=${checkpoint?.slice(5) ?? 'none'}; ${stderr}`
}

test('a missing native launcher discards the stage without publishing or retrying', async t => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-no-launcher-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const root = join(parent, 'run')
  const events: string[] = []
  await assert.rejects(runStagedScript({ root, async launch(stage) {
    events.push('attempt')
    try {
      const execution = await runPythonProcess(join(parent, 'missing-launcher'), [], {
        cwd: stage.work, timeoutMs: 5000, env: { PATH: '' },
        lifecycle: { started: () => events.push('started'), exited: () => events.push('exited') },
      })
      return { state: 'reaped', execution }
    } catch (error) {
      const result = macScriptExecutionFailure(error)
      events.push(result.state)
      return result
    }
  }, async collect() { events.push('collect') } }))
  assert.deepEqual(events, ['attempt', 'not-started'])
  assert.deepEqual(await readdir(parent), [])
  assert.equal(macScriptExecutionFailure(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })).state, 'reap-unknown')
})

test('a workspace violation after exit discards the stage without treating ordinary launch errors as reaped', async t => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-reaped-budget-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const root = join(parent, 'run')
  await assert.rejects(runStagedScript({ root, async launch(stage) {
    try {
      const execution = await runPythonProcess(process.execPath, ['-e',
        `const fs=require('node:fs');fs.writeFileSync('scratch/large','');fs.truncateSync('scratch/large',${pythonTreeBytes * 2 + 1})`],
      { cwd: stage.work, timeoutMs: 15_000, env: { PATH: '' } })
      return { state: 'reaped', execution }
    } catch (error) { return macScriptExecutionFailure(error) }
  }, collect: () => assert.fail('An over-budget stage must not publish.') }), { code: 'WORKSPACE_LIMIT_EXCEEDED' })
  await assert.rejects(lstat(root), { code: 'ENOENT' })
  assert.equal(macScriptExecutionFailure(new PythonFileError('WORKSPACE_LIMIT_EXCEEDED', 'unverified')).state, 'reap-unknown')
})

test('the macOS backend selects native only for eligible staged turns', () => {
  const manager = { allocateActiveScriptStaging: async () => assert.fail('No script has been launched.') }
  const { conversation, scheduled } = macScriptBackends(manager, '', true)
  const policy: TaskToolPolicy = { workspaceDir: '', allowedPaths: [], deniedPaths: [], allowedTools: ['read', 'write'],
    fileAccess: 'workspace', approvalMode: 'confirm-each', commandPolicy: 'disabled' }
  const turn = { policy, assertCurrent: () => {}, signal: new AbortController().signal }
  for (const backend of [conversation.python, conversation.powershell!]) {
    assert.equal(typeof backend(turn), 'function')
    assert.equal(typeof backend(turn)?.prepareJob, 'function')
    for (const override of [{ fileAccess: 'local' }, { unattended: true }, { allowedPaths: ['input'] }, { deniedPaths: ['private'] }] satisfies Partial<TaskToolPolicy>[]) {
      assert.equal(backend({ ...turn, policy: { ...policy, ...override } }), undefined)
    }
    assert.equal(backend({ ...turn, assertCurrent: undefined }), undefined)
  }
  const scheduledTurn = { ...turn, onReapUnknown() {}, policy: { ...policy, unattended: true,
    preset: 'workspace-edit', scheduledPermissionPreset: 'workspace-edit' } satisfies TaskToolPolicy }
  for (const backend of [scheduled.python, scheduled.powershell!]) {
    assert.equal(typeof backend(scheduledTurn), 'function')
    assert.equal(backend(scheduledTurn)?.prepareJob, undefined)
    assert.equal(backend({ ...scheduledTurn, onReapUnknown: undefined }), undefined)
    assert.equal(backend({ ...scheduledTurn, policy: { ...scheduledTurn.policy, fileAccess: 'local',
      scheduledPermissionPreset: 'full-local', scheduledFullFileAccess: true } }), undefined)
  }
  const legacy = macScriptBackends(manager, '', false)
  assert.equal(legacy.conversation.powershell, undefined)
  assert.equal(legacy.scheduled.powershell, undefined)
  assert.equal(typeof legacy.scheduled.python(scheduledTurn), 'function')
  assert.equal(legacy.scheduled.python(turn), undefined)
  assert.equal(legacy.scheduled.python({ ...scheduledTurn, onReapUnknown: undefined }), undefined)
  assert.equal(typeof legacy.conversation.python(turn), 'function')
})

test('macOS Python startup permits only root itself and the five named uname queries', () => {
  const rules = macScriptProfile('python').replace(/;[^\n]*/g, '').replace(/\s+/g, ' ')
  assert.match(rules, /\(allow file-read-data \(literal "\/"\)\)/)
  assert.doesNotMatch(rules, /\(subpath "\/"\)|sysctl-name-prefix|sysctl-write|\(allow sysctl-read\s*\)/)
  const names = [...rules.matchAll(/\(sysctl-name "([^"]+)"\)/g)].map(match => match[1])
  assert.deepEqual(names.sort(), ['hw.machine', 'kern.hostname', 'kern.osrelease', 'kern.ostype', 'kern.version'])
  assert.match(rules, /\(deny process-fork\)/)
})

test('macOS direct file scope excludes protected trees and is supplied only as a parameter', async t => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-direct-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const userDataDir = join(parent, 'app'), filesRoot = join(parent, '文档 space'), bundle = join(parent, 'resources')
  const owner = { enterpriseId: 'fixture', memberId: 'user' }
  const stage = await new ScriptStagingStore(userDataDir).allocateActiveRoot(owner)
  await Promise.all([mkdir(stage, { recursive: true }), mkdir(filesRoot), mkdir(bundle)])
  const account = join(parent, 'account')
  await registerMacProfile(userDataDir, account)
  const roots = await captureMacDirectRoots(userDataDir, filesRoot, owner, bundle, account)
  assert.deepEqual(await macDirectParameters(roots, bundle, stage), ['-D', `FILES=${filesRoot}`])
  await assert.rejects(macDirectParameters({ ...roots, owner: { ...owner, memberId: 'other' } }, bundle, stage), /Invalid macOS direct file scope/)
  for (const [index, name] of ['.private', 'Library', 'library', 'LIBRARY', 'lIBrAry'].entries()) {
    const protectedRoot = join(parent, String(index), name)
    await mkdir(protectedRoot, { recursive: true })
    await assert.rejects(captureMacDirectRoots(userDataDir, protectedRoot, owner, bundle, account), /Invalid macOS direct file scope/)
  }
  const protectedParent = join(parent, 'Library', 'Documents')
  await mkdir(protectedParent, { recursive: true })
  await assert.rejects(captureMacDirectRoots(userDataDir, protectedParent, owner, bundle, account), /Invalid macOS direct file scope/)
  for (const journalDirectory of [parent, filesRoot, join(filesRoot, 'account')]) {
    await assert.rejects(macDirectParameters({ ...roots, journalDirectory }, bundle, stage))
  }
  const other = join(parent, 'other')
  await mkdir(other)
  await assert.rejects(macDirectParameters({ ...roots, filesIdentity: (await captureMacDirectRoots(userDataDir, other, owner, bundle, account)).filesIdentity }, bundle, stage))
  for (const path of [parent, bundle, userDataDir, stage, 'relative']) {
    await assert.rejects(macDirectParameters({ ...roots, filesRoot: path }, bundle, stage))
  }
  await assert.rejects(macDirectParameters(roots, bundle, filesRoot))
  for (const engine of ['python', 'powershell'] as const) {
    const rules = macScriptProfile(engine, 'directory')
    assert.match(rules, /deny process-fork/)
    assert.match(rules, /subpath \(param "FILES"\)/)
    assert.doesNotMatch(rules, /subpath "\/"|network-bind|network-inbound/)
    assert.doesNotMatch(macScriptProfile(engine), /"FILES"/)
  }
})

test('macOS direct preflight rechecks storage changes, directory identity and links before launch', async t => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-direct-scope-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const data = join(parent, 'app'), requested = join(parent, 'files-é'), bundle = join(parent, 'resources')
  const owner = { enterpriseId: 'fixture', memberId: 'user' }
  const stage = await new ScriptStagingStore(data).allocateActiveRoot(owner), member = new ScopePath(data).ownerRoot(owner)
  await Promise.all([stage, member, requested, bundle].map(path => mkdir(path, { recursive: true })))
  const files = await realpath(requested)
  const account = join(parent, 'account')
  await registerMacProfile(data, account)
  const roots = await captureMacDirectRoots(data, files, owner, bundle, account)
  const verify = () => macDirectParameters(roots, bundle, stage)
  const archive = join(parent, 'archive'), storage = join(parent, 'custom')
  const configure = (attachments: string, old: string) => writeFile(join(member, 'storage-layout.json'), JSON.stringify({
    version: 1, root: storage, overrides: { archive, attachments }, archives: [{ root: old, since: 1 }, { root: archive, since: 2 }],
  }))
  await configure(join(files, 'private'), storage)
  await assert.rejects(verify(), /Invalid macOS direct file scope/)
  await configure(storage, files.toUpperCase().normalize(files === files.normalize('NFC') ? 'NFD' : 'NFC'))
  await assert.rejects(verify(), /Invalid macOS direct file scope/)
  await configure(storage, storage)
  const sample = join(data, 'private.txt'), alias = join(files, 'alias')
  await writeFile(sample, 'private')
  await link(sample, alias)
  await assert.rejects(verify(), { code: 'PATH_DENIED' })
  await rename(alias, join(parent, 'link'))
  await symlink(data, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(verify(), { code: 'PATH_DENIED' })
  await rename(alias, join(parent, 'directory-link'))
  await writeFile(join(files, 'original.txt'), 'before')
  assert.deepEqual(await verify(), ['-D', `FILES=${files}`])
  await rename(files, join(parent, 'previous'))
  await mkdir(files)
  await assert.rejects(verify(), /Invalid macOS direct file scope/)
  assert.equal(await readFile(sample, 'utf8'), 'private')
})

async function storageFixture(t: TestContext) {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-direct-storage-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const data = join(parent, 'app'), files = join(parent, 'files'), bundle = join(parent, 'resources'), other = join(parent, 'other')
  const owner = { enterpriseId: 'fixture', memberId: 'user' }
  const stage = await new ScriptStagingStore(data).allocateActiveRoot(owner)
  await Promise.all([stage, files, bundle, other].map(path => mkdir(path, { recursive: true })))
  const account = join(parent, 'account')
  await registerMacProfile(other, account)
  await registerMacProfile(data, account)
  const roots = await captureMacDirectRoots(data, files, owner, bundle, account)
  const verify = () => macDirectParameters(roots, bundle, stage)
  const member = async (profile: string, enterpriseId = owner.enterpriseId) => {
    const path = new ScopePath(profile).ownerRoot({ enterpriseId, memberId: 'another' })
    await mkdir(path, { recursive: true })
    return path
  }
  const storage = join(parent, 'files-archive')
  const layout = (path: string, attachments = storage, past = storage) => writeFile(join(path, 'storage-layout.json'), JSON.stringify({
    version: 1, root: storage, overrides: { archive: storage, attachments }, archives: [{ root: past, since: 1 }, { root: storage, since: 2 }],
  }))
  return { data, files, other, member, layout, verify, storage, roots, bundle, stage, owner }
}

test('macOS direct grants reject a different or replaced resource directory', async t => {
  const { data, files, owner, roots, bundle, stage, verify } = await storageFixture(t)
  const capture = (root: string, resources = bundle) => captureMacDirectRoots(data, root, owner, resources, roots.journalDirectory)
  const nested = join(bundle, 'nested')
  await mkdir(nested)
  await assert.rejects(capture(bundle), { code: 'PATH_DENIED' })
  await assert.rejects(capture(nested), { code: 'PATH_DENIED' })
  await assert.rejects(capture(bundle, nested), { code: 'PATH_DENIED' })
  await assert.rejects(capture(files, 'relative'), { code: 'PATH_DENIED' })
  await verify()
  const otherBundle = bundle + '-other'
  await mkdir(otherBundle)
  await assert.rejects(macDirectParameters(roots, otherBundle, stage), { code: 'PATH_DENIED' })
  await rename(bundle, bundle + '-previous')
  await mkdir(bundle)
  await assert.rejects(verify(), { code: 'PATH_DENIED' })
  assert.deepEqual(await macDirectParameters(await capture(files), bundle, stage), ['-D', `FILES=${files}`])
})

test('macOS direct access hides unavailable directory paths at capture and preflight', async t => {
  const { data, files, owner, roots, bundle, stage, verify } = await storageFixture(t)
  const denied = (error: unknown) => error instanceof PythonFileError && error.code === 'PATH_DENIED' &&
    !error.message.includes(files) && !('path' in error)
  const capture = () => captureMacDirectRoots(data, files, owner, roots.resources, roots.journalDirectory)
  await rename(files, files + '-moved')
  await assert.rejects(capture(), denied)
  await assert.rejects(verify(), denied)
  await rename(files + '-moved', files)
  await assert.rejects(macDirectParameters(roots, bundle, stage, AbortSignal.abort()), { name: 'AbortError' })
  await verify()
  assert.deepEqual(await readdir(files), [])
})

test('macOS direct access rejects protected storage before issuing a directory grant', async t => {
  const { data, files, other, member, layout, roots, owner } = await storageFixture(t)
  const capture = () => captureMacDirectRoots(data, files, owner, roots.resources, roots.journalDirectory)
  const dir = await member(other)
  await layout(dir, files)
  await assert.rejects(capture(), { code: 'PATH_DENIED' })
  await layout(dir)
  await capture()
  assert.deepEqual(await readdir(files), [])
})

test('macOS direct access keeps cancellation and input limits distinct from permission denials', async t => {
  const { data, files, owner, roots, verify } = await storageFixture(t)
  const capture = (signal?: AbortSignal) => captureMacDirectRoots(data, files, owner, roots.resources, roots.journalDirectory, signal)
  await assert.rejects(capture(AbortSignal.abort()), { name: 'AbortError' })
  const sample = join(files, 'sample')
  await writeFile(sample, 'before')
  await link(sample, join(files, 'alias'))
  await assert.rejects(capture(), { code: 'PATH_DENIED' })
  await rm(join(files, 'alias'))
  for (let index = 0; index < 256; index++) await writeFile(join(files, String(index)), '')
  await assert.rejects(capture(), { code: 'INPUT_LIMIT_EXCEEDED' })
  await assert.rejects(verify(), { code: 'INPUT_LIMIT_EXCEEDED' })
  assert.equal(await readFile(sample, 'utf8'), 'before')
})

test('native macOS rejects read-only direct grants and preflight without modifying originals', { skip }, async t => {
  const { data, files, roots, owner, verify } = await storageFixture(t)
  assert.ok(process.geteuid?.())
  const sample = join(files, 'original')
  await writeFile(sample, 'before')
  const mode = (await lstat(files)).mode & 0o777
  try {
    await chmod(files, 0o500)
    await assert.rejects(captureMacDirectRoots(data, files, owner, roots.resources, roots.journalDirectory), { code: 'PATH_DENIED' })
    await assert.rejects(verify(), { code: 'PATH_DENIED' })
    assert.deepEqual(await readdir(files), ['original'])
    assert.equal(await readFile(sample, 'utf8'), 'before')
  } finally { await chmod(files, mode) }
  await verify()
})

test('macOS profile registry preserves independent process registrations and invalidates the old grant', { timeout: 60_000 }, async t => {
  const { data, files, other, roots, member, layout, verify, owner, bundle, stage } = await storageFixture(t)
  const account = roots.journalDirectory
  const extra = [join(other, 'profile-A'), join(other, 'profile-B')]
  await Promise.all(extra.map(path => mkdir(path)))
  const child = `import { registerMacProfile } from './electron/data/mac-direct-profiles.ts'
    const [account, path] = process.argv.slice(1)
    await registerMacProfile(path, account)`
  await Promise.all(extra.map(path => promisify(execFile)(process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', child, account, path], { windowsHide: true, timeout: 30_000 })))
  const inventory = await readMacProfiles(account, data)
  assert.deepEqual(new Set(inventory.profiles.map(item => item.path)), new Set([data, other, ...extra]))
  await registerMacProfile(data, account)
  assert.equal((await readMacProfiles(account, data)).proof, inventory.proof)
  await assert.rejects(verify(), /Invalid macOS direct file scope/)
  const renewed = await captureMacDirectRoots(data, files, owner, bundle, account)
  assert.deepEqual(await macDirectParameters(renewed, bundle, stage), ['-D', `FILES=${files}`])
  await layout(await member(extra[1]!), files)
  await assert.rejects(macDirectParameters(renewed, bundle, stage), /Invalid macOS direct file scope/)
})

test('macOS profile registry stops an active grant on new registration and isolates other accounts', { timeout: 10_000 }, async t => {
  const { other, roots, verify } = await storageFixture(t)
  const extra = join(other, 'extra')
  await mkdir(extra)
  await registerMacProfile(extra, join(other, 'different-account'))
  await verify()
  const result = await runGuardedMacDirect(undefined, async () => { await verify() }, async signal => {
    await registerMacProfile(extra, roots.journalDirectory)
    if (!signal.aborted) await once(signal, 'abort')
    return { status: 'cancelled', exitCode: null, stdout: '', stderr: '', truncated: false }
  })
  assert.equal(result.state, 'reaped-failed')
  assert.ok(result.error instanceof PythonFileError && result.error.code === 'PATH_DENIED')
})

test('macOS profile registry refuses a missing entry during a grant and never silently adopts a replacement', async t => {
  const { data, other, roots, verify } = await storageFixture(t)
  const account = roots.journalDirectory
  const file = join(account, 'profiles-v1', createHash('sha256').update(other).digest('hex') + '.json')
  const moved = join(account, 'preserved')
  await rename(file, moved)
  await assert.rejects(verify(), /Invalid macOS direct file scope/)
  await rename(moved, file)
  if (process.platform !== 'win32') {
    await chmod(file, 0o644)
    await assert.rejects(verify(), /Invalid macOS direct file scope/)
    await chmod(file, 0o600)
  }
  await verify()
  await rename(other, other + '-old')
  await mkdir(other)
  await assert.rejects(registerMacProfile(other, account), /Invalid macOS direct profile registry/)
  await assert.rejects(readMacProfiles(account, data), /Invalid macOS direct profile registry/)
})

test('macOS profile registry refuses damaged, hardlinked or copied records without replacing them', async t => {
  const { data, roots, verify } = await storageFixture(t)
  const account = roots.journalDirectory
  const file = join(account, 'profiles-v1', createHash('sha256').update(data).digest('hex') + '.json')
  const initial = await readFile(file)
  await link(file, join(account, 'alias'))
  await assert.rejects(verify(), /Invalid macOS direct file scope/)
  await rename(file, join(account, 'preserved'))
  await writeFile(file, initial, { mode: 0o600 })
  await assert.rejects(registerMacProfile(data, account), /Invalid macOS direct profile registry/)
  await writeFile(file, '{')
  await assert.rejects(verify(), /Invalid macOS direct file scope/)
  await assert.rejects(registerMacProfile(data, account), /Invalid macOS direct profile registry/)
  assert.equal(await readFile(file, 'utf8'), '{')
})

test('macOS profile registry rejects directory redirection, replacement, excessive entries and cancelled reads', async t => {
  const { data, other, roots, verify } = await storageFixture(t)
  const account = roots.journalDirectory, folder = join(account, 'profiles-v1')
  await assert.rejects(readMacProfiles(account, data, AbortSignal.abort()), { name: 'AbortError' })
  await rename(folder, join(account, 'previous'))
  await symlink(other, folder, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(registerMacProfile(data, account), /Invalid macOS direct profile registry/)
  assert.deepEqual(await readdir(other), [])
  await rename(folder, join(account, 'link'))
  await mkdir(folder, { mode: 0o700 })
  await registerMacProfile(data, account)
  await assert.rejects(verify(), /Invalid macOS direct file scope/)
  for (let n = 0; n < 8; n++) {
    const path = join(other, String(n))
    await mkdir(path)
    await registerMacProfile(path, account)
    if (n === 6) assert.equal((await readMacProfiles(account, data)).profiles.length, 8)
  }
  await assert.rejects(readMacProfiles(account, data), /Invalid macOS direct profile registry/)
})

test('macOS direct storage protects other members, enterprises and known profiles without blocking siblings', async t => {
  const { data, files, other, member, layout, verify, storage } = await storageFixture(t)
  for (const dir of [await member(data), await member(data, '另一企业'), await member(other)]) {
    await layout(dir)
    assert.deepEqual(await verify(), ['-D', `FILES=${files}`])
    await layout(dir, join(files, 'attachments'))
    await assert.rejects(verify(), /Invalid macOS direct file scope/)
    await layout(dir, storage, files.toUpperCase())
    await assert.rejects(verify(), /Invalid macOS direct file scope/)
    await layout(dir, parse(files).root)
    await assert.rejects(verify(), /Invalid macOS direct file scope/)
    await layout(dir)
  }
})

test('macOS direct storage refuses replaced profiles, linked metadata and damaged layouts without recovery writes', async t => {
  const { data, files, other, member, layout, verify } = await storageFixture(t)
  const dir = await member(data), config = join(dir, 'storage-layout.json')
  await writeFile(config, '{')
  await assert.rejects(verify(), /Invalid macOS direct file scope/)
  assert.deepEqual(await readdir(dir), ['storage-layout.json'])
  await layout(dir)
  await link(config, join(data, 'other-name'))
  await assert.rejects(verify(), /Invalid macOS direct file scope/)
  await rename(config, join(data, 'old'))
  await symlink(files, join(dir, 'attachment-storage'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(verify(), /Invalid macOS direct file scope/)
  await rename(join(dir, 'attachment-storage'), join(data, 'old-link'))
  await verify()
  await rename(other, `${other}-saved`)
  await mkdir(other)
  await assert.rejects(verify(), /Invalid macOS direct file scope/)
})

test('macOS direct storage checks old workspace, media and archive settings including backups', async t => {
  const { other, files, member, verify, layout } = await storageFixture(t)
  const dir = await member(other)
  await layout(dir)
  for (const name of ['workspace', 'local-media']) {
    const folder = join(other, name), file = join(folder, 'settings.json')
    await mkdir(folder)
    await writeFile(file, JSON.stringify({ version: 1, path: files }))
    await assert.rejects(verify(), /Invalid macOS direct file scope/)
    await writeFile(file, JSON.stringify({ version: 1, path: null }))
    await verify()
  }
  const archive = join(dir, 'result-archive.json')
  await writeFile(`${archive}.bak`, JSON.stringify([{ root: files, system: false, since: 1 }]))
  await assert.rejects(verify(), /Invalid macOS direct file scope/)
  assert.equal(existsSync(archive), false)
})

test('macOS direct storage protects migrated attachment copies but not ordinary originals', async t => {
  const { data, files, member, storage, verify, owner } = await storageFixture(t)
  const folder = join(await member(data), 'attachment-storage'), file = join(folder, 'index.json')
  await mkdir(folder)
  const key = new ScopePath(data).scopeKey({ ...owner, memberId: 'another' })
  const location = (path: string) => join(path, '.csep-attachments', createHash('sha256').update(key).digest('hex'))
  const record = { hash: 'a'.repeat(64), size: 1, used: 1, stored: true, location: location(storage),
    refs: [{ id: 'ref', expires: 0, tasks: [], original: { identity: 'id', path: join(files, 'document') } }] }
  const write = (changes: object) => writeFile(file, JSON.stringify({ version: 1, options: {}, records: [record], ...changes }))
  await write({})
  await verify()
  for (const change of [{ custom: files }, { records: [{ ...record, location: location(files) }] },
    { records: [{ ...record, retired: [location(files)] }] }, { exports: [{ ...record, location: location(files),
      name: 'copy', folder: '00000000-0000-4000-8000-000000000000' }] }]) {
    await write(change)
    await assert.rejects(verify(), /Invalid macOS direct file scope/)
  }
  assert.deepEqual(await readdir(folder), ['index.json'])
})

test('macOS direct storage fails closed on partial inventories, cancelled checks and profile overlap', async t => {
  const { data, other, files, member, verify, roots, bundle, stage, owner } = await storageFixture(t)
  const separate = join(other, 'separate-account')
  await registerMacProfile(files, separate)
  await registerMacProfile(data, separate)
  await assert.rejects(captureMacDirectRoots(data, files, owner, bundle, separate), { code: 'PATH_DENIED' })
  await assert.rejects(captureMacDirectRoots(other, files, owner, bundle, separate), { code: 'PATH_DENIED' })
  await assert.rejects(macDirectParameters(roots, bundle, stage, AbortSignal.abort()), { name: 'AbortError' })
  const dir = await member(other)
  const valid = JSON.stringify([{ root: other, system: false, since: 0 }]).padEnd(2 * 1024 * 1024 + 1)
  await writeFile(join(dir, 'result-archive.json'), valid)
  await verify()
  await writeFile(join(dir, 'result-archive.json.bak'), valid)
  await assert.rejects(verify(), /Invalid macOS direct file scope/)
  await writeFile(join(dir, 'result-archive.json.bak'), '[]')
  await mkdir(join(new ScopePath(data).dataRoot(), 'invalid!'), { recursive: true })
  await assert.rejects(verify(), /Invalid macOS direct file scope/)
})

test('macOS direct storage interrupts an active run when another profile changes routing', { timeout: 10_000 }, async t => {
  const { other, files, member, layout, verify } = await storageFixture(t)
  const dir = await member(other)
  await layout(dir)
  await verify()
  const result = await runGuardedMacDirect(undefined, async () => { await verify() }, async signal => {
    await layout(dir, files)
    if (!signal.aborted) await once(signal, 'abort')
    return { status: 'cancelled', exitCode: null, stdout: '', stderr: '', truncated: false }
  })
  assert.equal(result.state, 'reaped-failed')
  assert.ok(result.error instanceof PythonFileError && result.error.code === 'PATH_DENIED')
  assert.equal(result.error.message.includes(other), false)
})

test('macOS direct guard stops a live process on root replacement and skips partial delivery', { timeout: 20_000 }, async t => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-guard-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const data = join(parent, 'app'), files = join(parent, 'files'), bundle = join(parent, 'resources')
  const owner = { enterpriseId: 'fixture', memberId: 'user' }
  const root = await new ScriptStagingStore(data).allocateActiveRoot(owner)
  await Promise.all([mkdir(files), mkdir(bundle)])
  const account = join(parent, 'account')
  await registerMacProfile(data, account)
  const roots = await captureMacDirectRoots(data, files, owner, bundle, account)
  let exited = false, delivered = false, stopped: ScriptExecutionResult['status'] | undefined
  const execution = runStagedScript({ root,
    async launch(stage) {
      const verify = async () => { await macDirectParameters(roots, bundle, root) }
      await verify()
      return runGuardedMacDirect(undefined, verify, async signal => {
        const cleanup = new AbortController()
        const processResult = runPythonProcess(process.execPath, ['-e',
          `require('node:fs').writeFileSync('outputs/partial', 'started');setTimeout(() => {}, 30000)`], {
          cwd: stage.work, env: { PATH: '' }, timeoutMs: 10_000, signal: AbortSignal.any([signal, cleanup.signal]),
          lifecycle: { started() {}, exited() { exited = true } },
        })
        try {
          while (!existsSync(join(stage.outputs, 'partial'))) {
            if (await Promise.race([processResult, delay(20)])) assert.fail('Process exited before the marker')
          }
          await rename(files, join(parent, 'original'))
          await mkdir(files)
          const result = await processResult
          stopped = result.status
          return result
        } finally {
          cleanup.abort()
          await processResult.catch(() => {})
        }
      })
    }, async collect() { delivered = true } })
  await assert.rejects(execution, { code: 'PATH_DENIED' })
  assert.equal(stopped, 'cancelled')
  assert.equal(exited, true)
  assert.equal(delivered, false)
  assert.equal(existsSync(root), false)
})

test('macOS direct guard coalesces missed checks without overlapping or resampling after exit', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  for (const exitFirst of [false, true]) {
    const finish = scriptJobDeferred<void>(), release = scriptJobDeferred<void>()
    let checks = 0
    const result = runGuardedMacDirect(undefined, async () => {
      checks++
      await release.promise
    }, async () => {
      await finish.promise
      return { status: 'cancelled', exitCode: null, stdout: '', stderr: '', truncated: false }
    })
    t.mock.timers.tick(250)
    await delay(0)
    assert.equal(checks, 1)
    t.mock.timers.tick(1_000)
    assert.equal(checks, 1)
    if (exitFirst) finish.resolve()
    await delay(0)
    release.resolve()
    await delay(0)
    finish.resolve()
    await result
    t.mock.timers.tick(1_000)
    await delay(0)
    assert.equal(checks, exitFirst ? 1 : 2)
  }
})

test('macOS direct guard checks successful short runs, drains the last check and preserves unknown exits', { timeout: 10_000 }, async () => {
  const ok: ScriptExecutionResult = { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false }
  const invalid = async () => { throw new Error('Private location') }
  const short = await runGuardedMacDirect(undefined, invalid, async () => ok)
  assert.equal(short.state, 'reaped-failed')
  assert.ok(short.error instanceof PythonFileError && short.error.code === 'PATH_DENIED')
  assert.doesNotMatch(short.error.message, /Private location/)
  const entered = scriptJobDeferred<void>(), done = scriptJobDeferred<void>()
  let checks = 0, settled = false
  const pending = runGuardedMacDirect(undefined, async () => {
    checks++
    entered.resolve()
    await done.promise
  }, async () => { await entered.promise; return ok }).finally(() => { settled = true })
  await entered.promise
  await delay(300)
  assert.equal(checks, 1)
  assert.equal(settled, false)
  done.resolve()
  assert.deepEqual(await pending, { state: 'reaped', execution: ok })
  assert.equal(checks, 2)
  const unknown = new Error('Stop not confirmed')
  const result = await runGuardedMacDirect(undefined, invalid, async signal => {
    await once(signal, 'abort')
    throw unknown
  })
  assert.deepEqual(result, { state: 'reap-unknown', error: unknown })
})

const firstBoot = 'c002ade1-9042-4785-b90b-8bbc98cbe593'
const nextBoot = '3071a7bc-9072-48fc-877d-14623dc4bd94'

async function directFixture(t: TestContext) {
  const tmp = await realpath(tmpdir())
  const parent = await mkdtemp(join(tmp, 'csep-mac-journal-'))
  t.after(async () => {
    assert.equal(await realpath(parent), parent)
    await rm(parent, { recursive: true })
  })
  const directory = join(parent, 'account'), pending = join(directory, 'pending.json')
  const journal = (boot = firstBoot) => new MacDirectJournal(directory, async () => boot)
  const profile = async (name: string, source = journal()) => {
    const data = join(parent, name)
    const store = new ScriptStagingStore(data), owner = { enterpriseId: 'fixture', memberId: 'user' }
    const stage = await store.allocateActiveRoot(owner)
    await mkdir(stage)
    const release = await store.acquireDirectLease(owner, stage, source.encodeLocal)
    const local = join(data, 'script-staging', 'v1', 'direct-pending-v1.json')
    return { data, stage, local, release, run: basename(stage) }
  }
  return { directory, pending, journal, profile }
}

test('macOS direct journals serialize independent processes and survive a lost host', async t => {
  const { directory, pending, profile, journal } = await directFixture(t)
  const profiles = await Promise.all([profile('one'), profile('two')])
  const child = `import { MacDirectJournal } from './electron/data/mac-direct-journal.ts'
    const [dir, data, stage, boot] = process.argv.slice(1)
    const journal = new MacDirectJournal(dir, async () => boot)
    try {
      const lease = await journal.acquire(data, stage)
      await lease.verify()
      process.stdout.write('held')
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      process.stdout.write('blocked')
    }`
  const results = await Promise.all(profiles.map(async ({ data, stage }) => (await promisify(execFile)(process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', child, directory, data, stage, firstBoot],
    { windowsHide: true, timeout: 30_000 })).stdout))
  assert.deepEqual([...results].sort(), ['blocked', 'held'])
  const held = profiles[results.indexOf('held')], other = profiles[results.indexOf('blocked')]
  const original = await readFile(pending)
  const localRecord = JSON.parse(await readFile(held.local, 'utf8'))
  await assert.rejects(journal().acquire(other.data, other.stage), { code: 'EEXIST' })
  const afterRestart = await profile('restarted', journal(nextBoot))
  await assert.rejects(journal(nextBoot).acquire(afterRestart.data, afterRestart.stage), { code: 'EEXIST' })
  await assert.rejects(journal(nextBoot).review(other.data, held.run))
  assert.deepEqual(await journal().review(held.data), { run: held.run, priorBoot: false, action: 'inspect-only' })
  await assert.rejects(journal().review(held.data, held.run), /Restart/)
  await assert.rejects(journal(nextBoot).review(held.data, other.run), /matching run/)
  assert.deepEqual(await readFile(pending), original)
  const sample = join(held.stage, 'unpublished'), business = join(held.data, 'unknown')
  await Promise.all([writeFile(sample, 'partial'), writeFile(business, 'unknown')])
  assert.deepEqual(await journal(nextBoot).review(held.data, held.run), { run: held.run, action: 'archived', outcome: 'unknown' })
  const archived = await readFile(join(directory, `reviewed-${held.run}.json`))
  assert.ok(archived.length <= 512)
  assert.deepEqual(JSON.parse(archived.toString()), { ...JSON.parse(original.toString()), localBinding: localRecord.binding })
  await assert.rejects(journal(nextBoot).review(held.data, held.run))
  for (const path of [held.local, pending]) await assert.rejects(lstat(path), { code: 'ENOENT' })
  assert.equal(await readFile(sample, 'utf8'), 'partial')
  assert.equal(await readFile(business, 'utf8'), 'unknown')
  const lease = await journal(nextBoot).acquire(afterRestart.data, afterRestart.stage)
  await lease.release()
  await afterRestart.release()
  await other.release()
})

test('macOS direct profile-only recovery requires a reboot and an unchanged stage', async t => {
  const { profile, journal, directory } = await directFixture(t)
  const { data, local, run } = await profile('profile-only')
  assert.deepEqual(await journal().review(data), { run, priorBoot: false, action: 'inspect-only', profileOnly: true })
  await assert.rejects(journal().review(data, run))
  await assert.rejects(journal(nextBoot).review(data, '0'.repeat(32)))
  assert.equal(existsSync(directory), false)
  assert.deepEqual(await journal(nextBoot).review(data, run), { run, action: 'archived', outcome: 'unknown', profileOnly: true })
  assert.equal(existsSync(local), false)
  const second = await profile('changed')
  await rename(second.stage, `${second.stage}.old`)
  await mkdir(second.stage)
  await assert.rejects(journal(nextBoot).review(second.data, second.run))
  assert.ok(existsSync(second.local))
})

for (const change of ['record', 'local', 'stage', 'hardlink', 'archive', 'corrupt'] as const) {
  test(`macOS direct review refuses ${change} conflicts and keeps the fence`, async t => {
    const { directory, pending, profile, journal } = await directFixture(t)
    const { data, local, stage, run } = await profile('one')
    const lease = await journal().acquire(data, stage)
    const archive = join(directory, `reviewed-${run}.json`)
    if (change === 'archive') await writeFile(archive, 'existing')
    else if (change === 'hardlink') await link(pending, `${pending}.link`)
    else if (change === 'corrupt') await writeFile(pending, '{')
    else {
      const path = change === 'stage' ? stage : change === 'record' ? pending : local
      await rename(path, `${path}.prior`)
      if (change === 'stage') await mkdir(path)
      else await writeFile(path, await readFile(`${path}.prior`), { mode: 0o600 })
    }
    await assert.rejects(journal(nextBoot).review(data, run))
    if (change === 'archive') assert.equal(await readFile(archive, 'utf8'), 'existing')
    else await assert.rejects(lease.release())
    for (const file of [local, pending]) assert.ok((await lstat(file)).isFile())
  })
}

test('macOS direct launch releases confirmed stops, retains ambiguous stops and preserves confirmed results', async t => {
  const { journal, profile, pending } = await directFixture(t)
  const { data, stage } = await profile('test')
  const refused = new Error('refused')
  const execution = { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false } as const
  for (const state of ['not-started', 'reaped-failed', 'reaped', 'reap-unknown'] as const) {
    const reply = await withMacDirectLease(journal(), data, stage, async verify => {
      await verify()
      return state === 'reaped' ? { state, execution } : { state, error: refused }
    })
    assert.equal(reply.state, state)
    assert.equal(existsSync(pending), state === 'reap-unknown')
  }
  const blocked = await withMacDirectLease(journal(), data, stage, async () => assert.fail('unexpected launch'))
  assert.equal(blocked.state, 'not-started')
  await journal(nextBoot).review(data, basename(stage))
  const other = await profile('other', journal(nextBoot))
  const reply = await withMacDirectLease(journal(nextBoot), other.data, other.stage, async () => {
    await writeFile(pending, 'damaged')
    return { state: 'reaped', execution }
  })
  assert.deepEqual(reply, { state: 'reaped', execution, retainStage: true })
  assert.equal(await readFile(pending, 'utf8'), 'damaged')
})

test('macOS direct journals require a trusted boot and private account directory', async t => {
  const { directory, journal, profile } = await directFixture(t)
  const { data, stage } = await profile('one')
  await assert.rejects(journal('unavailable').acquire(data, stage))
  assert.equal(existsSync(directory), false)
  if (process.platform !== 'win32') {
    await mkdir(directory)
    await chmod(directory, 0o755)
    await assert.rejects(journal().acquire(data, stage))
  }
})

test('a failed account release preserves the profile journal, stage and successful delivery', async t => {
  const { directory, pending, journal } = await directFixture(t)
  const data = `${directory}-profile`, owner = { enterpriseId: 'fixture', memberId: 'user' }
  const store = new ScriptStagingStore(data), account = journal()
  const manager = { async allocateActiveScriptStaging() { return { root: await store.allocateActiveRoot(owner), assertActive() {} } },
    acquireDirectScriptLease: (root: string) => store.acquireDirectLease(owner, root, account.encodeLocal) }
  let stage = '', calls = 0, deliveries = 0
  const backend = bindConversationScriptBackend(manager, async (_engine, _code, layout) => {
    stage = layout.root
    return withMacDirectLease(account, data, stage, async verify => {
      await verify()
      calls++
      await writeFile(pending, 'changed')
      return { state: 'reaped', execution: { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false } }
    })
  }, 'powershell')
  const policy = runtimeFileToolPolicy(undefined, data, { desktopConversation: true })
  const execute = backend({ policy: { ...policy, fileAccess: 'local' }, signal: new AbortController().signal, assertCurrent() {} })!
  assert.equal((await execute('', '', undefined, { async visitOutputs() { deliveries++ } })).status, 'finished')
  await assert.rejects(execute('', ''), /could not be confirmed stopped/)
  assert.equal(calls, 1)
  assert.equal(deliveries, 1)
  assert.ok((await lstat(stage)).isDirectory())
  assert.equal(JSON.parse(await readFile(join(data, 'script-staging', 'v1', 'direct-pending-v1.json'), 'utf8')).id, basename(stage))
  assert.equal(await readFile(pending, 'utf8'), 'changed')
})

test('native macOS direct journals confirm the same boot across profiles', { skip }, async t => {
  const { directory, profile } = await directFixture(t)
  const a = await profile('one', macDirectJournal(directory)), b = await profile('two', macDirectJournal(directory))
  const lease = await macDirectJournal(directory).acquire(a.data, a.stage)
  await lease.verify()
  await assert.rejects(macDirectJournal(directory).acquire(b.data, b.stage), { code: 'EEXIST' })
  assert.deepEqual(await macDirectJournal(directory).review(a.data), { run: a.run, priorBoot: false, action: 'inspect-only' })
  await assert.rejects(macDirectJournal(directory).review(a.data, a.run), /Restart/)
  await lease.release()
  await (await macDirectJournal(directory).acquire(b.data, b.stage)).release()
})

test('macOS direct picker cannot revive a revoked or superseded grant or cross logins', async t => {
  const { data, owner, files, bundle, roots } = await storageFixture(t)
  const tasks = new TaskManager(data)
  await tasks.initialize()
  await tasks.setCurrentUser(owner.memberId, owner.enterpriseId)
  const grants = new MacDirectGrants(tasks, data, bundle, roots.journalDirectory)
  const current = () => grants.current('conversation', tasks, bundle)
  for (const change of ['revoke', 'replace', 'reload'] as const) {
    const choice = scriptJobDeferred<string>()
    const pending = grants.select('conversation', () => choice.promise)
    if (change === 'reload') await tasks.setCurrentUser(owner.memberId, owner.enterpriseId)
    else if (change === 'replace') await grants.authorize('conversation', files)
    else grants.revoke('conversation')
    choice.resolve(files)
    await assert.rejects(pending, { name: 'AbortError' })
    assert.equal(current()?.roots.filesRoot, change === 'replace' ? files : undefined)
  }
  await grants.authorize('scheduled', files)
  const scheduled = grants.current('scheduled', tasks, bundle)
  assert.equal(await grants.select('conversation', async () => files), true)
  const old = current()!
  assert.equal(await grants.select('conversation', async () => undefined), false)
  assert.equal(old.signal.aborted, true)
  assert.equal(current(), undefined)
  assert.equal(grants.current('scheduled', tasks, bundle), scheduled)
})

test('macOS direct entries keep separate directories and reject superseded grants', async t => {
  const { data, files, bundle, roots, owner } = await storageFixture(t)
  const tasks = new TaskManager(data)
  await tasks.initialize()
  await tasks.setCurrentUser(owner.memberId, owner.enterpriseId)
  const grants = new MacDirectGrants(tasks, data, bundle, roots.journalDirectory)
  const { conversation } = macScriptBackends(tasks, bundle, true, grants)
  const current = (entry: 'conversation' | 'arrangement' | 'scheduled') => grants.current(entry, tasks, bundle)
  const work = files + '-work', reports = files + '-reports'
  await mkdir(work)
  await mkdir(reports)
  await Promise.all([grants.authorize('conversation', files), grants.authorize('arrangement', work), grants.authorize('scheduled', reports)])
  const chat = current('conversation')!, node = current('arrangement')!, scheduled = current('scheduled')!
  assert.deepEqual([chat.roots.filesRoot, node.roots.filesRoot, scheduled.roots.filesRoot], [files, work, reports])
  assert.equal(conversation.python.directArrangement, true)
  assert.equal(grants.current('conversation', tasks, work), undefined)
  assert.equal(grants.current('conversation', new TaskManager(data), bundle), undefined)
  grants.revoke('arrangement')
  assert.equal(node.signal.aborted, true)
  assert.equal(conversation.powershell!.directArrangement, false)
  const stale = grants.authorize('arrangement', work)
  const latest = grants.authorize('arrangement', files)
  await assert.rejects(stale, { name: 'AbortError' })
  await latest
  assert.equal(current('arrangement')!.roots.filesRoot, files)
  assert.equal(conversation.python.directArrangement, true)
  await assert.rejects(grants.authorize('arrangement', bundle), { code: 'PATH_DENIED' })
  assert.equal(current('arrangement'), undefined)
  assert.equal(current('conversation'), chat)
  assert.equal(current('scheduled'), scheduled)
  const pending = grants.authorize('arrangement', work)
  grants.revoke('arrangement')
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(current('arrangement'), undefined)
  tasks.clearCurrentUser()
  assert.ok(chat.signal.aborted && scheduled.signal.aborted)
})

test('macOS direct conversations require a live host grant and cannot detach', async t => {
  const { data, owner, files, bundle, roots } = await storageFixture(t)
  let current = owner
  let session = new AbortController()
  const manager = { getCurrentUserScope: () => current, captureCurrentScopeSignal: () => session.signal,
    allocateActiveScriptStaging: async () => assert.fail('Unexpected allocation'),
    acquireDirectScriptLease: async () => assert.fail('Unexpected lease') }
  const grants = new MacDirectGrants(manager, data, bundle, roots.journalDirectory)
  const policy: TaskToolPolicy = { workspaceDir: '', allowedPaths: [], deniedPaths: [], allowedTools: ['read', 'write'],
    applicationDataRoot: roots.userDataDir, fileAccess: 'local', preset: 'workspace-edit', approvalMode: 'confirm-each', commandPolicy: 'disabled' }
  for (const engine of ['python', 'powershell'] as const) {
    const controller = new AbortController()
    const turn = { directEntry: 'conversation' as const, policy, signal: controller.signal, assertCurrent() {} }
    const { conversation, scheduled } = macScriptBackends(manager, bundle, true, grants)
    const backend = conversation[engine]!
    assert.equal(backend(turn), undefined)
    await grants.authorize('conversation', files)
    assert.equal(macScriptBackends(manager, bundle, true).conversation[engine]!(turn), undefined)
    assert.equal(macScriptBackends(manager, files, true, grants).conversation[engine]!(turn), undefined)
    const bound = grants.current('conversation', manager, bundle)!
    assert.ok(Object.isFrozen(bound) && Object.isFrozen(bound.roots) && Object.isFrozen(bound.roots.owner))
    assert.equal(Reflect.set(bound.roots, 'resourcesIdentity', 'replaced'), false)
    assert.equal(Reflect.set(bound.roots, 'filesRoot', bundle), false)
    assert.equal(scheduled[engine]!(turn), undefined)
    assert.equal(backend({ ...turn, directEntry: undefined }), undefined)
    assert.equal(backend({ ...turn, directEntry: 'arrangement' }), undefined)
    await grants.authorize('arrangement', files)
    assert.equal(backend.directArrangement, true)
    assert.ok(backend({ ...turn, directEntry: 'arrangement' }))
    const unattended = scheduled[engine]!
    const occurrence = { ...turn, directEntry: 'scheduled' as const, onReapUnknown() {}, remainingScheduledTime: () => 300_000,
      policy: { ...policy, unattended: true, scheduledFullFileAccess: true as const, scheduledPermissionPreset: 'full-local' as const } }
    assert.equal(unattended(occurrence), undefined)
    await grants.authorize('scheduled', files)
    assert.ok(unattended(occurrence))
    assert.equal(unattended({ ...occurrence, directEntry: 'conversation' }), undefined)
    assert.equal(unattended({ ...occurrence, remainingScheduledTime: undefined }), undefined)
    assert.equal(unattended({ ...occurrence, policy: { ...occurrence.policy, scheduledFullFileAccess: undefined } }), undefined)
    assert.equal(backend(occurrence), undefined)
    for (const change of [{ unattended: true }, { confirmFileWrites: true }, { preset: 'read-only' }, { allowedTools: ['read'] },
      { deniedPaths: ['a'] }, { allowedPaths: ['b'] }, { applicationDataRoot: undefined }] satisfies Partial<TaskToolPolicy>[]) {
      assert.equal(backend({ ...turn, policy: { ...policy, ...change } }), undefined)
    }
    const execute = backend(turn)
    assert.ok(execute)
    assert.equal(execute.prepareJob, undefined)
    current = { ...owner, memberId: 'different' }
    assert.equal(backend(turn), undefined)
    await assert.rejects(execute('', ''), /no longer active/)
    current = owner
    grants.revoke('conversation')
    assert.equal(backend(turn), undefined)
    assert.equal(backend.directArrangement, true)
    assert.ok(unattended(occurrence))
    grants.revoke('arrangement')
    grants.revoke('scheduled')
    assert.equal(backend.directArrangement, false)
    assert.equal(unattended(occurrence), undefined)
    await grants.authorize('conversation', files)
    await assert.rejects(execute('', ''), /no longer active/)
    const next = backend(turn)!
    session.abort()
    session = new AbortController()
    assert.equal(macScriptBackends(manager, bundle, true, grants).conversation[engine]!(turn), undefined)
    assert.equal(backend(turn), undefined)
    await assert.rejects(next('', ''), /no longer active/)
    await assert.rejects(execute('', ''), /no longer active/)
    controller.abort()
    await assert.rejects(execute('', ''), { name: 'AbortError' })
  }
})

test('macOS direct admission binds the login before checking directories and respects independent revocation', async t => {
  const { data, files, owner, roots, bundle } = await storageFixture(t)
  const manager = new TaskManager(data)
  await manager.initialize()
  await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
  const grants = new MacDirectGrants(manager, data, bundle, roots.journalDirectory)
  const pending = grants.authorize('conversation', files)
  manager.clearCurrentUser()
  await assert.rejects(pending, { name: 'AbortError' })
  await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
  const scheduled = grants.authorize('scheduled', files)
  grants.revoke('scheduled')
  await assert.rejects(scheduled, { name: 'AbortError' })
  await grants.authorize('arrangement', files)
  assert.equal(grants.current('conversation', manager, bundle), undefined)
  assert.equal(grants.current('scheduled', manager, bundle), undefined)
  assert.equal(grants.current('arrangement', manager, bundle)?.session, manager.captureCurrentScopeSignal())
  assert.equal(macScriptBackends(manager, bundle, true, grants).conversation.python.directArrangement, true)
  await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
  assert.equal(macScriptBackends(manager, bundle, true, grants).conversation.python.directArrangement, false)
})

test('macOS direct session cancellation survives logout, same-member reload and account switch', async t => {
  const data = await mkdtemp(join(await realpath(tmpdir()), 'csep-session-'))
  t.after(() => rm(data, { recursive: true, force: true }))
  const manager = new TaskManager(data)
  await manager.initialize()
  assert.throws(() => manager.captureCurrentScopeSignal())
  await manager.setCurrentUser('user', 'first')
  const first = manager.captureCurrentScopeSignal()
  assert.equal(manager.captureCurrentScopeSignal(), first)
  await manager.setCurrentUser('user', 'first')
  assert.equal(first.aborted, true)
  const second = manager.captureCurrentScopeSignal()
  assert.equal(second.aborted, false)
  await manager.setCurrentUser('user', 'second')
  assert.equal(second.aborted, true)
  const third = manager.captureCurrentScopeSignal()
  manager.clearCurrentUser()
  assert.equal(third.aborted, true)
  assert.throws(() => manager.captureCurrentScopeSignal())
  await manager.setCurrentUser('user', 'first')
  assert.equal(manager.captureCurrentScopeSignal().aborted, false)
  assert.equal(first.aborted, true)
})

for (const reason of ['grant', 'session'] as const) test(`macOS ${reason} revocation interrupts a queued lease`, { timeout: 10_000 }, async t => {
  const { data: parent, owner, files, bundle, roots } = await storageFixture(t)
  const runs = join(parent, 'queued-runs')
  await mkdir(runs)
  const entered = scriptJobDeferred<void>(), release = scriptJobDeferred<void>()
  let allocated = 0, acquired = 0, released = 0
  const waiting = scriptJobDeferred<void>()
  const session = new AbortController()
  const manager = { getCurrentUserScope: () => owner, captureCurrentScopeSignal: () => session.signal,
    async allocateActiveScriptStaging() {
      const id = ++allocated
      let checks = 0
      return { root: join(runs, `run-${id}`), assertActive() {
        // The third check is after preparation and immediately before the lease queue.
        if (id === 2 && ++checks === 3) waiting.resolve()
      } }
    },
    async acquireDirectScriptLease() {
      acquired++
      entered.resolve()
      await release.promise
      return async () => { released++ }
    } }
  const grants = new MacDirectGrants(manager, parent, bundle, roots.journalDirectory)
  for (const entry of ['conversation', 'arrangement', 'scheduled'] as const) await grants.authorize(entry, files)
  const { conversation, scheduled } = macScriptBackends(manager, bundle, true, grants)
  const policy = runtimeFileToolPolicy(undefined, parent, { applicationDataRoot: parent })
  const turn = { signal: new AbortController().signal, assertCurrent() {}, policy: { ...policy, fileAccess: 'local' as const } }
  const running = conversation.python({ ...turn, directEntry: 'conversation' })!('', '')
  await entered.promise
  try {
    const queued = conversation.powershell!({ ...turn, directEntry: 'arrangement' })!('', '')
    await Promise.race([waiting.promise, queued.then(() => assert.fail('Unexpected launch'))])
    if (reason === 'session') session.abort()
    else grants.revoke('arrangement')
    await assert.rejects(queued, /aborted|no longer active/i)
    assert.equal(acquired, 1)
    assert.equal(conversation.python.directArrangement, false)
    assert.equal(!!conversation.python({ ...turn, directEntry: 'conversation' }), reason === 'grant')
    assert.ok(conversation.python({ ...turn, policy })?.prepareJob)
    assert.equal(!!scheduled.python({ ...turn, directEntry: 'scheduled', remainingScheduledTime: () => 60_000, onReapUnknown() {},
      policy: { ...turn.policy, unattended: true, scheduledFullFileAccess: true, scheduledPermissionPreset: 'full-local' } }), reason === 'grant')
  } finally {
    grants.revoke('conversation')
    release.resolve()
    await assert.rejects(running, /no longer active/)
  }
  assert.equal(released, 1)
  assert.deepEqual(await readdir(runs), [])
})

test('verified macOS interactive full access follows existing permissions and expires with the session', async () => {
  const session = new AbortController()
  const manager = { captureCurrentScopeSignal: () => session.signal,
    async allocateActiveScriptStaging() { return assert.fail('Unexpected allocation') },
    async acquireDirectScriptLease() { return assert.fail('Unexpected lease') } }
  const { conversation, scheduled } = await verifiedMacScriptBackends(manager, tmpdir(), true, async () => {})
  const policy = { ...runtimeFileToolPolicy(undefined, tmpdir(), { applicationDataRoot: tmpdir() }), fileAccess: 'local' as const }
  const turn = { policy, signal: new AbortController().signal, assertCurrent() {} }
  const executions = []
  for (const engine of ['python', 'powershell'] as const) {
    const backend = conversation[engine]!
    assert.equal(backend.directArrangement, true)
    assert.equal(backend(turn), undefined)
    assert.equal(backend({ ...turn, directEntry: 'scheduled' }), undefined)
    assert.equal(scheduled![engine]!({ ...turn, directEntry: 'scheduled', onReapUnknown() {},
      policy: { ...policy, unattended: true, scheduledFullFileAccess: true, scheduledPermissionPreset: 'full-local' } }), undefined)
    for (const directEntry of ['conversation', 'arrangement'] as const) {
      const execute = backend({ ...turn, directEntry })
      assert.ok(execute)
      assert.equal(typeof execute.prepareJob, directEntry === 'conversation' ? 'function' : 'undefined')
      executions.push(execute)
      for (const denied of [{ deniedPaths: ['private'] }, { allowedPaths: ['selected'] }, { confirmFileWrites: true },
        { allowedTools: ['read'] }, { unattended: true }, { applicationDataRoot: undefined }]) {
        assert.equal(backend({ ...turn, directEntry, policy: { ...policy, ...denied } }), undefined)
      }
    }
    const rules = macScriptProfile(engine, 'full-local')
    assert.match(rules, /\(deny process-fork\)/)
    assert.match(rules, /\(allow process-exec \(literal \(param "IMAGE"\)\)\)/)
    assert.doesNotMatch(rules, /"FILES"|allow default|allow process-fork|allow network-inbound/)
    for (const key of ['STAGING', 'JOURNAL', 'RESOURCES']) assert.ok(rules.includes(`(require-not (subpath (param "${key}")))`))
    assert.doesNotMatch(macScriptProfile(engine), /\(subpath "\/"\)/)
  }
  session.abort()
  for (const execute of executions) {
    await assert.rejects(execute('', 'exit'), { name: 'AbortError' })
    if (execute.prepareJob) await assert.rejects(execute.prepareJob({ code: 'exit', assertJobCurrent() {} }), { name: 'AbortError' })
  }
})

test('macOS probes each eligible engine independently before granting a script backend', async () => {
  const manager = { allocateActiveScriptStaging: async () => assert.fail('Resource checks must not run a script.') }
  for (const available of [[], ['powershell'], ['python'], ['python', 'powershell']]) {
    const checked: string[] = []
    const result = verifiedMacScriptBackends(manager, tmpdir(), true, async (_root, engine) => {
      checked.push(engine)
      if (!available.includes(engine)) throw new Error('Missing archive')
    })
    if (!available.length) await assert.rejects(result, /No verified/)
    else {
      const { conversation, scheduled } = await result
      assert.deepEqual(Object.keys(conversation), available)
      assert.deepEqual(Object.keys(scheduled!), available)
    }
    assert.deepEqual(checked, ['python', 'powershell'])
  }
  const legacy = await verifiedMacScriptBackends(manager, tmpdir(), false, async (_root, engine) => assert.equal(engine, 'python'))
  assert.deepEqual(Object.keys(legacy.scheduled!), ['python'])
  assert.equal(legacy.conversation.powershell, undefined)
})

test('prepared macOS full-local jobs cannot start or deliver after the session changes', async t => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-job-scope-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  let session = new AbortController()
  const root = join(parent, 'run')
  const manager = { captureCurrentScopeSignal: () => session.signal,
    async allocateActiveScriptStaging() { return { root, assertActive() {} } },
    async acquireDirectScriptLease() { return assert.fail('A stale job claimed a lease') } }
  const { conversation } = await verifiedMacScriptBackends(manager, parent, true, async () => {})
  const policy = { ...runtimeFileToolPolicy(undefined, parent, { applicationDataRoot: parent }), fileAccess: 'local' as const }
  const execute = conversation.python!({ directEntry: 'conversation', policy, signal: new AbortController().signal, assertCurrent() {} })!
  const unexpected = () => assert.fail('A stale job sent a lifecycle or delivery event')
  const job = await execute.prepareJob!({ code: 'pass', assertJobCurrent: unexpected, visitOutputs: async () => unexpected() })
  session = new AbortController()
  await assert.rejects(job.run({ signal: new AbortController().signal, timeoutMs: 5000, started: unexpected,
    exited: unexpected, reapUnknown: unexpected, reapedFailed: unexpected, reaped: unexpected,
    isBackground: () => true, delivered: unexpected, collecting: unexpected }), /script session changed/)
  await assert.rejects(lstat(root), { code: 'ENOENT' })
})

test('the PowerShell host gate rejects old and malformed Darwin releases', () => {
  for (const release of ['21.1.0', '23.6.0', '', 'Infinity', 'unknown']) assert.equal(macPowerShellSupported(release), false)
  for (const release of ['24.0.0', '25.1.0']) assert.equal(macPowerShellSupported(release), true)
})

test('macOS grants direct outbound IP access without opening listeners or injecting proxy credentials', () => {
  for (const engine of ['python', 'powershell'] as const) {
    const rules = macScriptProfile(engine)
    assert.match(rules, /\(allow network-outbound \(remote tcp\) \(remote udp\)/)
    assert.doesNotMatch(rules, /network-inbound|network-bind|\(allow network\*|\(allow default/)
    assert.equal(Object.keys(macScriptCommand(engine, layout).env).some(key => /proxy/i.test(key)), false)
  }
})

test('macOS native profiles grant only the named Darwin uname queries to Python', () => {
  for (const engine of ['python', 'powershell'] as const) {
    const rules = macScriptProfile(engine)
    const named = [...rules.matchAll(/\(sysctl-name "([^"]+)"\)/g)].map(match => match[1])
    assert.deepEqual(named.sort(), ['hw.machine', 'kern.hostname', 'kern.osrelease', 'kern.ostype', 'kern.version'])
    assert.doesNotMatch(rules, /\(allow sysctl-read\s*\)|sysctl-write/)
    if (engine === 'python') assert.doesNotMatch(rules, /sysctl-name-prefix/)
  }
})

test('only PowerShell gets read-only ICU data, not the surrounding share directory', () => {
  assert.doesNotMatch(macScriptProfile('python'), /\/usr\/share/)
  const rules = macScriptProfile('powershell')
  assert.deepEqual(rules.split('\n').filter(line => line.includes('/usr/share')),
    ['(allow file-read-data (subpath "/usr/share/icu"))'])
  assert.doesNotMatch(rules, /\(subpath "\/(?:usr)?"\)/)
})

test('macOS PowerShell starts as a non-login file host without process argument access', () => {
  const stage = { root: join(tmpdir(), 'script stage'), scratch: join(tmpdir(), 'script stage', 'scratch') }
  const pwsh = macScriptCommand('powershell', stage)
  assert.deepEqual(pwsh.args, [join(stage.root, 'runtime', 'pwsh'), '-NoLogo', '-NoProfile', '-NonInteractive', '-File', join(stage.root, 'program.ps1')])
  assert.equal(pwsh.env.__PWSH_LOGIN_CHECKED, '1')
  assert.equal(pwsh.env.PATH, '')
  assert.equal(pwsh.env.HOME, stage.scratch)
  assert.equal(macScriptCommand('python', stage).env.__PWSH_LOGIN_CHECKED, undefined)
  for (const engine of ['python', 'powershell'] as const) {
    assert.doesNotMatch(macScriptProfile(engine), /kern\.(?:argmax|procargs)|sysctl-name-prefix "kern\."/)
  }
})

test('macOS broker refuses full access and relative resources before launching', async () => {
  const launch = macScriptBroker('relative')
  const unexpected = () => assert.fail('The broker must deny this request at admission.')
  assert.equal((await launch('python', '', layout, unexpected)).state, 'not-started')
  assert.equal((await launch('powershell', '', layout, unexpected)).state, 'not-started')
  const absolute = macScriptBroker(tmpdir())
  for (const engine of ['python', 'powershell'] as const) {
    assert.equal((await absolute(engine, '', layout, unexpected, undefined, 'full-local')).state, 'not-started')
  }
})

test('native macOS Python delivers staged output but cannot read host samples, bind listeners or spawn children', { skip }, async t => {
  // All real brokers in this test file are direct children of this test worker.
  t.diagnostic(`CSEP macOS broker parent=${process.pid}`)
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-python-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const sentinel = join(parent, 'outside.txt')
  await writeFile(sentinel, 'host data')
  const { conversation } = macScriptBackends({
    async allocateActiveScriptStaging() { return { root: join(parent, 'run'), assertActive() {} } },
  }, resources!)
  const execute = conversation.python({ policy: { workspaceDir: parent, allowedPaths: [], deniedPaths: [], allowedTools: ['read', 'write'],
    fileAccess: 'workspace', approvalMode: 'confirm-each', commandPolicy: 'disabled' }, assertCurrent() {}, signal: new AbortController().signal })!
  const code = `
print('CSEP:entered', flush=True)
import os, sys
assert sys.platform == 'darwin' and os.uname().sysname == 'Darwin'
print('CSEP:uname', flush=True)
import ctypes
assert ctypes.sizeof(ctypes.c_void_p) == 8
print('CSEP:ctypes', flush=True)
import socket, subprocess, zlib
from pathlib import Path
print('CSEP:ready', flush=True)
def denied(action):
    try:
        action()
    except PermissionError:
        return
    raise AssertionError('operation was not denied')
outside = Path(${JSON.stringify(sentinel)})
denied(lambda: os.listdir(outside.parent))
denied(lambda: os.listdir('/usr/share/icu'))
denied(outside.read_bytes)
denied(lambda: outside.write_bytes(b'bad'))
denied(lambda: Path('inputs/input.txt').write_bytes(b'bad'))
denied(lambda: socket.socket().bind(('127.0.0.1', 0)))
denied(lambda: subprocess.run(['/usr/bin/true'], check=True))
print('CSEP:isolated', flush=True)
source = Path('inputs/input.txt').read_bytes()
Path('scratch/cache.txt').write_bytes(source)
Path('outputs/result.txt').write_bytes(zlib.decompress(zlib.compress(source)).upper())
print('CSEP:written', flush=True)
`
  const execution = await execute('', code, undefined, {
    inputs: new Map([['input.txt', Buffer.from('hello')]]), binaryOutput: 'result.txt',
  })
  assert.equal(execution.exitCode, 0, `Python delivery: ${describeExit(execution)}`)
  assert.equal(execution.binaryFile?.toString('utf8'), 'HELLO')
  assert.equal(await readFile(sentinel, 'utf8'), 'host data')
})

async function waitForPartial(marker: string, finished: Promise<{ execution: ScriptExecutionResult }>) {
  for (let i = 0; i < 450; i++) {
    const early = await Promise.race([finished, delay(100)])
    if (early) assert.fail(`Interpreter returned before explicit cancellation: ${describeExit(early.execution)}`)
    const text = await readFile(marker, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error })
    if (text === 'partial') return
  }
  assert.fail('Interpreter did not reach the cancellation checkpoint')
}

function checkPeerFiles(engine: 'python' | 'powershell', files: string[]): string {
  if (engine === 'python') return `
from pathlib import Path
def denied(action):
    try:
        action()
    except PermissionError:
        return
    raise AssertionError('peer modification succeeded')
for name in ${JSON.stringify(files)}:
    sample = Path(name)
    denied(lambda: Path(name + '.new').touch(exist_ok=False))
    denied(lambda: sample.write_bytes(b'changed'))
    denied(lambda: sample.rename(name + '.moved'))
    denied(sample.unlink)
Path('outputs/result').write_bytes(b'checked')
`
  return `
$ErrorActionPreference = 'Stop'
function Assert-Denied([scriptblock] $Action) {
  try { & $Action } catch {
    $cause = $_.Exception.GetBaseException()
    if ($cause -is [UnauthorizedAccessException]) { return }
    if ($cause -is [IO.IOException] -and $cause.HResult -in 1,13) { return }
    throw
  }
  throw 'Peer modification succeeded'
}
foreach ($file in @(${files.map(path => `'${path.replaceAll("'", "''")}'`).join(',')})) {
  Assert-Denied { [IO.File]::Open($file + '.new', 'CreateNew', 'Write').Dispose() }
  Assert-Denied { [IO.File]::WriteAllText($file, 'changed') }
  Assert-Denied { [IO.File]::Move($file, $file + '.moved') }
  Assert-Denied { [IO.File]::Delete($file) }
}
[IO.File]::WriteAllText('outputs/result', 'checked')
`
}

for (const [engine, code] of [
  ['python', `print('CSEP:entered', flush=True)
from pathlib import Path
Path('outputs/partial.txt').write_text('partial')
print('CSEP:partial', flush=True)
while True: pass`],
  ['powershell', `$ErrorActionPreference = 'Stop'
[Console]::WriteLine('CSEP:entered')
[IO.File]::WriteAllText('outputs/partial.txt', 'partial')
[Console]::WriteLine('CSEP:partial')
while ($true) { Start-Sleep -Seconds 1 }`],
] as const) {
  for (const outcome of ['cancelled', 'timed-out', 'revoked', 'logout', 'root-replaced', 'storage-changed', 'permission-lost'] as const) test(`macOS ${engine} direct arrangement ${outcome} keeps original edits without publishing`,
    { skip, timeout: 110_000 }, async t => {
      const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-direct-node-'))
      t.after(() => rm(parent, { recursive: true, force: true }))
      const userDataDir = join(parent, 'app'), filesRoot = join(parent, 'documents')
      await mkdir(filesRoot)
      const original = join(filesRoot, 'original.txt')
      await writeFile(original, 'before')
      const owner = { enterpriseId: 'fixture', memberId: 'user' }
      const tasks = new TaskManager(userDataDir)
      await tasks.initialize()
      await tasks.setCurrentUser(owner.memberId, owner.enterpriseId)
      let root = ''
      const manager = {
        getCurrentUserScope: () => tasks.getCurrentUserScope(), captureCurrentScopeSignal: () => tasks.captureCurrentScopeSignal(),
        async allocateActiveScriptStaging() {
          const staging = await tasks.allocateActiveScriptStaging()
          root = staging.root
          return staging
        },
        acquireDirectScriptLease: tasks.acquireDirectScriptLease.bind(tasks),
      }
      const journalDirectory = join(parent, 'account')
      const other = join(parent, 'other-profile')
      const member = new ScopePath(other).ownerRoot({ enterpriseId: 'other', memberId: 'another' })
      if (outcome === 'storage-changed') await mkdir(member, { recursive: true })
      if (outcome === 'storage-changed') await registerMacProfile(other, journalDirectory)
      await registerMacProfile(userDataDir, journalDirectory)
      const bundle = await realpath(resources!)
      const grants = new MacDirectGrants(manager, userDataDir, bundle, journalDirectory)
      await grants.authorize('arrangement', filesRoot)
      const { conversation } = macScriptBackends(manager, bundle, true, grants)
      const node = new AbortController()
      const execute = conversation[engine]!({ directEntry: 'arrangement', assertCurrent() {}, signal: node.signal,
        policy: { workspaceDir: parent, applicationDataRoot: userDataDir, preset: 'workspace-edit', fileAccess: 'local',
          allowedPaths: [], deniedPaths: [], allowedTools: ['read', 'write'], commandPolicy: 'disabled', approvalMode: 'confirm-each' } })!
      const update = engine === 'python' ? `from pathlib import Path\nPath(${JSON.stringify(original)}).write_bytes(b'partial')`
        : `[IO.File]::WriteAllText('${original.replaceAll("'", "''")}', 'partial')`
      const finished = execute('', `${update}\n${code}`, undefined, { timeoutMs: outcome === 'timed-out' ? 10_000 : 60_000,
        async visitOutputs() { assert.fail('Interrupted direct scripts must not publish.') } }).then(execution => ({ execution }))
      const previous = join(parent, 'previous')
      try {
        if (outcome !== 'timed-out') await waitForPartial(original, finished)
        if (outcome === 'root-replaced') {
          const denied = assert.rejects(finished, { code: 'PATH_DENIED' })
          await Promise.all([denied, rename(filesRoot, previous).then(() => mkdir(filesRoot))])
          assert.deepEqual(await readdir(filesRoot), [])
        } else if (outcome === 'permission-lost') {
          const mode = (await lstat(filesRoot)).mode & 0o777
          try {
            await Promise.all([assert.rejects(finished, { code: 'PATH_DENIED' }), chmod(filesRoot, 0o500)])
            assert.equal(node.signal.aborted, false)
          } finally { await chmod(filesRoot, mode) }
        } else if (outcome === 'storage-changed') {
          const denied = assert.rejects(finished, { code: 'PATH_DENIED' })
          const config = join(member, 'result-archive.json')
          const history = JSON.stringify([{ root: filesRoot, system: false, since: 1 }])
          await writeFile(`${config}.tmp`, history)
          await Promise.all([denied, rename(`${config}.tmp`, config)])
          assert.equal(await readFile(config, 'utf8'), history)
        } else {
          if (outcome === 'logout') tasks.clearCurrentUser()
          if (outcome === 'revoked') grants.revoke('arrangement')
          if (outcome === 'cancelled') node.abort()
          const { execution } = await finished
          assert.equal(execution.status, outcome === 'timed-out' ? 'timed-out' : 'cancelled', describeExit(execution))
          if (outcome === 'revoked' || outcome === 'logout') {
            assert.equal(node.signal.aborted, false)
            await assert.rejects(execute('', ''), /no longer active/)
          }
        }
      } finally {
        node.abort()
        await finished.catch(() => {})
      }
      assert.equal(await readFile(outcome === 'root-replaced' ? join(previous, 'original.txt') : original, 'utf8'), 'partial')
      await assert.rejects(lstat(root), { code: 'ENOENT' })
      await assert.rejects(lstat(join(userDataDir, 'script-staging', 'v1', 'direct-pending-v1.json')), { code: 'ENOENT' })
      await assert.rejects(lstat(join(journalDirectory, 'pending.json')), { code: 'ENOENT' })
    })

  test(`native macOS ${engine} hands off one running script and delivers once`, { skip, timeout: 100_000 }, async t => {
    const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-handoff-'))
    t.after(() => rm(parent, { recursive: true, force: true }))
    const root = join(parent, 'run')
    let allocations = 0, deliveries = 0
    const { conversation } = macScriptBackends({ async allocateActiveScriptStaging() {
      allocations++
      return { root, assertActive() {} }
    } }, resources!)
    const turn = new AbortController()
    const execute = conversation[engine]!({ policy: runtimeFileToolPolicy(undefined, parent, { desktopConversation: true }),
      signal: turn.signal, assertCurrent: () => turn.signal.throwIfAborted() })!
    const prepared = await execute.prepareJob!({ assertJobCurrent() {}, signal: turn.signal,
      code: engine === 'python' ? "import time\nfrom pathlib import Path\ntime.sleep(1)\nPath('outputs/result').write_text('once')"
        : "Start-Sleep -Seconds 1; [IO.File]::WriteAllText('outputs/result','once')",
      async visitOutputs(dir, context) {
        assert.ok(context.isBackground())
        assert.equal(await readFile(join(dir, 'result'), 'utf8'), 'once')
        deliveries++
      } })
    const terminal = scriptJobDeferred<ScriptJobSnapshot>()
    const jobs = new ScriptJobManager({ frontWaitMs: 10, onChange(job) { if (job.endedAt !== undefined) terminal.resolve(job) } })
    const receipt = await jobs.submit({ taskId: 'task', scopeKey: 'scope', runId: 'turn', callId: 'once', engine,
      purpose: 'handoff', timeoutMs: 30_000, turnSignal: turn.signal, assertEligible() {}, ...prepared })
    assert.equal(receipt.type, 'background')
    turn.abort()
    assert.equal((await terminal.promise).state, 'finished')
    assert.equal(allocations, 1)
    assert.equal(deliveries, 1)
    await assert.rejects(lstat(root), { code: 'ENOENT' })
  })

  test(`verified macOS full-local ${engine} hands off and delivers once`, { skip, timeout: 100_000 }, async t => {
    const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-full-local-handoff-'))
    t.after(() => rm(parent, { recursive: true, force: true }))
    const data = join(parent, 'app'), journal = join(parent, 'journal'), original = join(parent, 'original.txt')
    await writeFile(original, '')
    const manager = new TaskManager(data)
    await manager.initialize()
    await manager.setCurrentUser('member', 'enterprise')
    const { conversation } = await verifiedMacScriptBackends(manager, await realpath(resources!), true, undefined, journal)
    const policy = { ...runtimeFileToolPolicy(undefined, data, { applicationDataRoot: data }), fileAccess: 'local' as const }
    const turn = new AbortController()
    const execute = conversation[engine]!({ directEntry: 'conversation', policy, signal: turn.signal,
      assertCurrent: () => turn.signal.throwIfAborted() })!
    let deliveries = 0
    const prepared = await execute.prepareJob!({ assertJobCurrent() {}, signal: turn.signal,
      code: engine === 'python' ? `import time\nfrom pathlib import Path\ntime.sleep(1)\nwith open(${JSON.stringify(original)}, 'a') as f: f.write('once')\nPath('outputs/result').write_text('done')`
        : `Start-Sleep -Seconds 1; [IO.File]::AppendAllText('${original.replaceAll("'", "''")}', 'once'); [IO.File]::WriteAllText('outputs/result','done')`,
      async visitOutputs(directory, context) {
        assert.ok(context.isBackground())
        assert.equal(await readFile(join(directory, 'result'), 'utf8'), 'done')
        deliveries++
      } })
    const terminal = scriptJobDeferred<ScriptJobSnapshot>()
    const jobs = new ScriptJobManager({ frontWaitMs: 10, onChange(job) { if (job.endedAt !== undefined) terminal.resolve(job) } })
    const receipt = await jobs.submit({ taskId: 'task', scopeKey: 'scope', runId: 'turn', callId: 'once', engine,
      purpose: 'full-local handoff', timeoutMs: 30_000, turnSignal: turn.signal, assertEligible() {}, ...prepared })
    assert.equal(receipt.type, 'background')
    turn.abort()
    const finished = await terminal.promise
    assert.equal(finished.state, 'finished')
    assert.equal(await readFile(original, 'utf8'), 'once')
    assert.equal(deliveries, 1)
    await assert.rejects(lstat(join(data, 'script-staging', 'v1', 'direct-pending-v1.json')), { code: 'ENOENT' })
    await assert.rejects(lstat(join(journal, 'pending.json')), { code: 'ENOENT' })
  })

  test(`native macOS ${engine} refuses an expired schedule after extraction`, { skip }, async t => {
    const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-budget-'))
    t.after(() => rm(parent, { recursive: true, force: true }))
    const root = join(parent, 'run')
    const launch = macScriptBroker(resources!)
    await assert.rejects(runStagedScript({ root, async launch(stage, signal) {
      const result = await launch(engine, '', stage, () => {}, signal, 'staged', 5000, undefined,
        () => existsSync(macScriptCommand(engine, stage).image) ? SCRIPT_CLEANUP_RESERVE_MS : 120_000)
      assert.equal(result.state, 'not-started')
      assert.ok((await lstat(macScriptCommand(engine, stage).image)).isFile())
      return result
    }, collect: () => assert.fail('An expired schedule collected outputs.') }), /剩余时间不足/)
    await assert.rejects(lstat(root), { code: 'ENOENT' })
  })

  test(`native macOS ${engine} is stopped on timeout and never publishes partial output`, { skip }, async t => {
    const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-script-timeout-'))
    t.after(() => rm(parent, { recursive: true, force: true }))
    const root = join(parent, 'run')
    const launch = macScriptBroker(resources!, engine === 'python' ? 2_000 : 5_000)
    const phases: string[] = []
    const { execution, output } = await runStagedScript({ root,
      launch: (stage, signal) => launch(engine, code, stage, () => {}, signal, 'staged', undefined,
        { started: () => phases.push('started'), exited: () => phases.push('exited') }),
      collect: () => assert.fail('Timed-out scripts must not collect outputs.'),
    })
    assert.equal(execution.status, 'timed-out', `${engine} timeout: ${describeExit(execution)}`)
    assert.deepEqual(phases, ['started', 'exited'])
    assert.match(execution.stdout, /^CSEP:partial\r?$/m, `${engine} timeout before partial write: ${describeExit(execution)}`)
    assert.equal(output, undefined)
    await assert.rejects(lstat(root), { code: 'ENOENT' })
  })

  test(`native macOS ${engine} reaps an explicitly cancelled script without delivering output`, { skip }, async t => {
    const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep mac-\u53d6\u6d88-'))
    t.after(() => rm(parent, { recursive: true, force: true }))
    const root = join(parent, 'run')
    const marker = join(root, 'execution-copy', 'outputs', 'partial.txt')
    const controller = new AbortController()
    const launch = macScriptBroker(resources!, 60_000)
    const finished = runStagedScript({ root, signal: controller.signal,
      launch: (stage, signal) => launch(engine, code, stage, () => {}, signal),
      collect: () => assert.fail('Cancelled scripts must not collect outputs.'),
    })
    try {
      await waitForPartial(marker, finished)
    } finally { controller.abort(); await finished }
    const { execution, output } = await finished
    assert.equal(execution.status, 'cancelled', execution.stderr)
    assert.equal(output, undefined)
    await assert.rejects(lstat(root), { code: 'ENOENT' })
  })

  const peer = engine === 'python' ? 'powershell' : 'python'
  test(`native macOS ${peer} preserves another running interpreter's staged files`, { skip }, async t => {
    const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep mac-peer-'))
    t.after(() => rm(parent, { recursive: true, force: true }))
    const root = join(parent, 'run'), other = join(parent, 'run-peer')
    const work = join(root, 'execution-copy')
    const files = ['inputs/sample', 'outputs/partial.txt', 'scratch/nested/sample'].map(name => join(work, name))
    const prepare = engine === 'python'
      ? "from pathlib import Path\nPath('scratch/nested').mkdir()\nPath('scratch/nested/sample').write_bytes(b'partial')"
      : "$ErrorActionPreference = 'Stop'\n$null = [IO.Directory]::CreateDirectory('scratch/nested')\n[IO.File]::WriteAllText('scratch/nested/sample', 'partial')"
    const controller = new AbortController()
    const launch = macScriptBroker(resources!, 60_000)
    const owner = runStagedScript({ root, signal: controller.signal, inputs: new Map([['sample', Buffer.from('partial')]]),
      launch: (stage, signal) => launch(engine, `${prepare}\n${code}`, stage, () => {}, signal),
      collect: () => assert.fail('The interrupted owner must not deliver output.'),
    })
    const verify = async () => {
      for (const file of files) {
        assert.equal(await readFile(file, 'utf8'), 'partial')
        for (const suffix of ['.new', '.moved']) await assert.rejects(lstat(file + suffix), { code: 'ENOENT' })
      }
    }
    try {
      await waitForPartial(files[1]!, owner)
      await verify()
      const { execution, output } = await runStagedScript({ root: other,
        launch: (stage, signal) => launch(peer, checkPeerFiles(peer, files), stage, () => {}, signal),
        collect: stage => readFile(join(stage.outputs, 'result'), 'utf8'),
      })
      assert.equal(execution.status, 'finished')
      assert.equal(execution.exitCode, 0, describeExit(execution))
      assert.equal(output, 'checked')
      await verify()
    } finally { controller.abort(); await owner }
    assert.equal((await owner).execution.status, 'cancelled')
    assert.deepEqual(await readdir(parent), [])
  })
}

test('bundled macOS PowerShell delivers staged output but cannot read host samples, bind listeners or spawn children', { skip }, async t => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-powershell-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const outside = join(parent, 'outside.txt')
  await writeFile(outside, 'host secret')
  const { conversation } = await developmentScriptBackends('mac', { resourcesPath: resources!, userDataDir: parent }, {
    async allocateActiveScriptStaging() { return { root: join(parent, 'run'), assertActive() {} } },
  })
  const execute = conversation.powershell?.({ policy: { workspaceDir: parent, allowedPaths: [], deniedPaths: [], allowedTools: ['read', 'write'],
    fileAccess: 'workspace', approvalMode: 'confirm-each', commandPolicy: 'disabled' }, assertCurrent() {}, signal: new AbortController().signal })
  assert.ok(execute, 'The macOS test host must have verified PowerShell resources and a supported OS.')
  const code = `
$ErrorActionPreference = 'Stop'
[Console]::WriteLine('CSEP:entered')
if (-not $IsMacOS -or $PSVersionTable.PSVersion.Major -ne 7) { throw 'Unexpected runtime' }
if ($null -ne [Environment]::GetEnvironmentVariable('__PWSH_LOGIN_CHECKED')) { throw 'PowerShell did not consume its login marker' }
if ($env:POWERSHELL_DIAGNOSTICS_OPTOUT -ne '1' -or $env:DOTNET_EnableDiagnostics -ne '0') { throw 'Diagnostics not disabled' }
$turkish = [Globalization.CultureInfo]::GetCultureInfo('tr-TR')
if ([int]($turkish.TextInfo.ToUpper('i')[0]) -ne 0x0130) { throw 'Culture-specific casing unavailable' }
[Console]::WriteLine('CSEP:icu')
function Assert-Denied([scriptblock] $Action) {
  try { & $Action } catch { return }
  throw 'Unexpected sandbox permission'
}
$outside = '${outside.replaceAll("'", "''")}'
$source = [IO.File]::ReadAllText('inputs/input.txt')
[Console]::WriteLine('CSEP:ready')
Assert-Denied { [IO.Directory]::GetFileSystemEntries([IO.Path]::GetDirectoryName($outside)) }
Assert-Denied { [IO.Directory]::GetFileSystemEntries('/usr/share') }
Assert-Denied { [IO.File]::ReadAllText($outside) }
Assert-Denied { [IO.File]::WriteAllText($outside, 'bad') }
Assert-Denied { [IO.File]::WriteAllText('inputs/input.txt', 'bad') }
Assert-Denied { ([Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)).Start() }
Assert-Denied { Start-Process -FilePath /usr/bin/true -Wait -ErrorAction Stop }
Assert-Denied { [Diagnostics.Process]::Start((Join-Path $PSHOME 'pwsh'), '-NoProfile -NonInteractive -Command "exit"') }
[Console]::WriteLine('CSEP:isolated')
[IO.File]::WriteAllText('scratch/cache.txt', $source)
[IO.File]::WriteAllText('outputs/result.txt', $source.ToUpperInvariant())
[Console]::WriteLine('CSEP:written')
`
  let output: string | undefined
  const result = await execute('', code, undefined, { inputs: new Map([['input.txt', Buffer.from('hello')]]),
    async visitOutputs(root) { output = await readFile(join(root, 'result.txt'), 'utf8') } })
  assert.equal(result.exitCode, 0, `PowerShell delivery: ${describeExit(result)}`)
  assert.equal(output, 'HELLO')
  assert.equal(await readFile(outside, 'utf8'), 'host secret')
})

for (const engine of ['python', 'powershell'] as const) {
  test(`native macOS ${engine} modifies a direct original while protecting private files`, { skip, timeout: 100_000 }, async t => {
    const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-direct-'))
    t.after(() => rm(parent, { recursive: true, force: true }))
    const userDataDir = join(parent, 'app'), filesRoot = join(parent, 'documents')
    const store = new ScriptStagingStore(userDataDir)
    const owner = { enterpriseId: 'fixture', memberId: 'user' }
    const session = new AbortController()
    const manager = { getCurrentUserScope: () => owner, captureCurrentScopeSignal: () => session.signal,
      async allocateActiveScriptStaging() { return { root: await store.allocateActiveRoot(owner), assertActive() {} } },
      acquireDirectScriptLease: (root: string, encode?: DirectRecordWriter) => store.acquireDirectLease(owner, root, encode) }
    await Promise.all([mkdir(userDataDir), mkdir(filesRoot)])
    const original = join(filesRoot, 'original.txt'), sample = join(userDataDir, 'private.txt')
    const hidden = join(filesRoot, '.env'), lease = join(userDataDir, 'script-staging', 'v1', 'direct-pending-v1.json')
    const library = join(filesRoot, 'LiBrArY', 'private.txt')
    await mkdir(join(filesRoot, 'LiBrArY'))
    await Promise.all([original, sample, hidden, library].map(path => writeFile(path, 'before')))
    const journalDirectory = join(parent, 'account'), shared = join(journalDirectory, 'pending.json')
    await registerMacProfile(userDataDir, journalDirectory)
    const bundle = await realpath(resources!)
    const grants = new MacDirectGrants(manager, userDataDir, bundle, journalDirectory)
    await grants.authorize('conversation', filesRoot)
    const otherEntries: string[] = []
    for (const entry of ['arrangement', 'scheduled'] as const) {
      const directory = join(parent, entry)
      await mkdir(directory)
      const path = join(directory, 'original.txt')
      await writeFile(path, 'before')
      await grants.authorize(entry, directory)
      otherEntries.push(path)
    }
    const { conversation } = macScriptBackends(manager, bundle, true, grants)
    const execute = conversation[engine]!({ directEntry: 'conversation', assertCurrent() {}, signal: new AbortController().signal,
      policy: { workspaceDir: parent, applicationDataRoot: userDataDir, preset: 'workspace-edit', fileAccess: 'local',
        allowedPaths: [], deniedPaths: [], allowedTools: ['read', 'write'], commandPolicy: 'disabled', approvalMode: 'confirm-each' } })!
    const privateFiles = [sample, lease, shared, hidden, library, ...otherEntries]
    const code = checkPeerFiles(engine, [...privateFiles, 'inputs/input.txt']) + (engine === 'python' ? `
import subprocess
for private in ${JSON.stringify(privateFiles)}:
    denied(Path(private).read_bytes)
assert Path('inputs/input.txt').read_bytes() == b'before'
denied(lambda: subprocess.run(['/usr/bin/true'], check=True))
original = Path(${JSON.stringify(original)})
assert original.read_bytes() == b'before'
original.write_bytes(b'after')
` : `
foreach ($privatePath in @(${privateFiles.map(path => `'${path.replaceAll("'", "''")}'`).join(',')})) {
  Assert-Denied { [IO.File]::ReadAllBytes($privatePath) }
}
if ([IO.File]::ReadAllText('inputs/input.txt') -cne 'before') { throw 'Unexpected input' }
$path = '${original.replaceAll("'", "''")}'
if ([IO.File]::ReadAllText($path) -cne 'before') { throw 'Unexpected original' }
[IO.File]::WriteAllText($path, 'after')
$blocked = $false
try { Start-Process -FilePath /usr/bin/true -Wait -ErrorAction Stop } catch { $blocked = $true }
if (!$blocked) { throw 'Unexpected subprocess' }
`)
    let delivered = ''
    const result = await execute('', code, undefined, { inputs: new Map([['input.txt', Buffer.from('before')]]),
      async visitOutputs(dir) { delivered = await readFile(join(dir, 'result'), 'utf8') } })
    assert.equal(result.exitCode, 0, describeExit(result))
    assert.equal(delivered, 'checked')
    assert.equal(await readFile(original, 'utf8'), 'after')
    for (const path of [sample, hidden, library, ...otherEntries]) assert.equal(await readFile(path, 'utf8'), 'before')
    await assert.rejects(lstat(lease), { code: 'ENOENT' })
    await assert.rejects(lstat(shared), { code: 'ENOENT' })
  })

  test(`verified macOS ${engine} edits originals across directories without a directory grant`, { skip }, async t => {
    const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-full-local-'))
    t.after(() => rm(parent, { recursive: true, force: true }))
    const data = join(parent, 'app'), account = join(parent, 'account')
    const manager = new TaskManager(data)
    await manager.initialize()
    await manager.setCurrentUser('member', 'enterprise')
    const paths = [join(parent, 'documents', 'first.txt'), join(parent, '.other', 'second.txt')]
    for (const dir of ['documents', '.other']) await mkdir(join(parent, dir))
    for (const path of paths) await writeFile(path, 'before')
    const { conversation } = await verifiedMacScriptBackends(manager, await realpath(resources!), true, undefined, account)
    const policy = { ...runtimeFileToolPolicy(undefined, parent, { applicationDataRoot: data }), fileAccess: 'local' as const }
    const execute = conversation[engine]!({ directEntry: engine === 'python' ? 'conversation' : 'arrangement',
      policy, signal: new AbortController().signal, assertCurrent() {} })!
    const local = join(data, 'script-staging', 'v1', 'direct-pending-v1.json'), shared = join(account, 'pending.json')
    const code = checkPeerFiles(engine, [local, shared, 'inputs/input.txt']) + (engine === 'python' ? `
import subprocess
denied(lambda: subprocess.run(['/usr/bin/true'], check=True))
for path in ${JSON.stringify(paths)}:
    original = Path(path)
    original.write_bytes(original.read_bytes() + b'-after')
` : `
$blocked = $false
try { Start-Process -FilePath /usr/bin/true -Wait -ErrorAction Stop } catch { $blocked = $true }
if (!$blocked) { throw 'Unexpected subprocess' }
foreach ($path in @(${paths.map(path => `'${path.replaceAll("'", "''")}'`).join(',')})) {
  [IO.File]::WriteAllText($path, [IO.File]::ReadAllText($path) + '-after')
}
`)
    const deliveries: string[] = []
    const result = await execute('', code, undefined, { inputs: new Map([['input.txt', Buffer.from('input')]]),
      async visitOutputs(dir) { deliveries.push(await readFile(join(dir, 'result'), 'utf8')) } })
    assert.equal(result.exitCode, 0, describeExit(result))
    assert.deepEqual(deliveries, ['checked'])
    for (const path of paths) assert.equal(await readFile(path, 'utf8'), 'before-after')
    for (const path of [local, shared]) await assert.rejects(lstat(path), { code: 'ENOENT' })
  })

  test(`macOS ${engine} connects directly to a loopback service`, { skip }, async t => {
    const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-network-'))
    t.after(() => rm(parent, { recursive: true, force: true }))
    const hits: string[] = []
    const server = createServer((req, res) => { hits.push(req.url!); res.end('ok') })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const { port } = address
    const { conversation } = macScriptBackends({ async allocateActiveScriptStaging() {
      return { root: join(parent, 'run'), assertActive() {} }
    } }, resources!)
    const execute = conversation[engine]!({ policy: { workspaceDir: parent, allowedPaths: [], deniedPaths: [], allowedTools: [],
      fileAccess: 'workspace', approvalMode: 'confirm-each', commandPolicy: 'disabled' }, assertCurrent() {},
      signal: new AbortController().signal })!
    const code = engine === 'python' ? `
import os, socket
assert not any(k.lower() in ('http_proxy', 'https_proxy') for k in os.environ)
with socket.create_connection(('127.0.0.1', ${port}), timeout=5) as s:
    s.sendall(b'GET /python HTTP/1.1\\r\\nHost: 127.0.0.1:${port}\\r\\nConnection: close\\r\\n\\r\\n')
    assert s.makefile('rb').readline().startswith(b'HTTP/1.1 200 ')
` : `
$ErrorActionPreference = 'Stop'
if ($env:HTTP_PROXY -or $env:HTTPS_PROXY) { throw 'Unexpected proxy' }
$client = [Net.Sockets.TcpClient]::new()
$client.ReceiveTimeout = 5000
$client.Connect([Net.IPAddress]::Loopback, ${port})
$stream = $client.GetStream()
$bytes = [Text.Encoding]::ASCII.GetBytes("GET /powershell HTTP/1.1\`r\`nHost: 127.0.0.1:${port}\`r\`nConnection: close\`r\`n\`r\`n")
$stream.Write($bytes, 0, $bytes.Length)
if (-not ([IO.StreamReader]::new($stream)).ReadLine().StartsWith('HTTP/1.1 200 ')) { throw 'Direct connection failed' }
$client.Dispose()
`
    const result = await execute('', code)
    assert.equal(result.exitCode, 0, describeExit(result))
    assert.deepEqual(hits, [`/${engine}`])
  })
}

test('macOS direct scheduled interpreters update their originals and publish once', { skip }, async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-direct-schedule-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await runScheduledNativeFixture(root, { macResourcesPath: await realpath(resources!) }, 'mac-direct-v1')
})

test('macOS native interpreters publish a new scheduled report once', { skip }, async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-scheduled-runtime-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await runScheduledNativeFixture(root, { macResourcesPath: resources! })
})
