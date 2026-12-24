import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { setLogSink } from '../common/logger'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { ScriptStageRecoveryTarget, VerifyScriptStageStop } from '../data/script-staging-store'
import { runStagedScript } from './staged-script-runtime'
import { TaskManager } from './task-manager'
import { bindConversationScriptBackend } from './conversation-script-runtime'
import { runtimeFileToolPolicy } from './file-tool-policy'

const done = { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false } as const
const owner = { member: 'member', enterprise: 'enterprise' }
const missing = (path: string) => assert.rejects(lstat(path), { code: 'ENOENT' })
const noCollect = async () => assert.fail('interrupted stage must not publish')
// In-memory stand-in for a verified native terminal receipt. The JSON alone is not trusted.
const proof = ({ id, ownershipDigest }: ScriptStageRecoveryTarget) => ({ id, ownershipDigest })

async function fixture(t: TestContext) {
  const tmp = await realpath(tmpdir())
  const home = await mkdtemp(join(tmp, 'csep-script-recovery-'))
  t.after(async () => {
    assert.equal(await realpath(home), home)
    assert.equal(dirname(home), tmp)
    await rm(home, { recursive: true })
  })
  const confirmed = new Map<string, string>()
  const verify: VerifyScriptStageStop = async ({ id, ownershipDigest }, evidence) => {
    return confirmed.get(id) === ownershipDigest && JSON.stringify(evidence) === JSON.stringify({ id, ownershipDigest })
  }
  const create = (verifier?: VerifyScriptStageStop) => new TaskManager(home, null, undefined, undefined, undefined,
    undefined, undefined, undefined, verifier)
  const activate = (manager: TaskManager, member = owner.member, enterprise = owner.enterprise) => manager.setCurrentUser(member, enterprise)
  const live = create(verify)
  await activate(live)
  async function interrupted() {
    const recovery = await live.allocateScriptStaging()
    let target: ScriptStageRecoveryTarget | undefined
    const failure = new Error('host disconnected')
    await assert.rejects(runStagedScript({ root: recovery.root, recovery, async launch({ outputs }, _signal, recorded) {
      assert.ok(recorded)
      target = recorded
      const record = JSON.parse(await readFile(join(dirname(recorded.terminalFile), `${recorded.id}.json`), 'utf8'))
      assert.equal(record.version, 1)
      assert.notEqual(dirname(recorded.terminalFile), dirname(recovery.root))
      await writeFile(join(outputs, 'result.bin'), 'unpublished')
      throw failure
    }, collect: noCollect }), error => error === failure)
    assert.ok(target)
    return { target, root: recovery.root }
  }
  async function attest(target: ScriptStageRecoveryTarget) {
    confirmed.set(target.id, target.ownershipDigest)
    await writeFile(target.terminalFile, JSON.stringify(proof(target)))
  }
  return { home, create, activate, verify, live, interrupted, attest }
}

test('account startup removes only an attested stage and does not replay an existing publication', async t => {
  const { home, live, create, activate, verify, interrupted, attest } = await fixture(t)
  const workspace = join(home, 'workspace')
  await mkdir(workspace)
  await writeFile(join(workspace, 'published.bin'), 'published')
  await live.createTask('test', 'test', workspace, 'employee', 'task')
  await live.addTaskFile('task', 'published.bin')
  const { root, target } = await interrupted()
  await attest(target)
  const next = create(verify)
  await activate(next)
  await missing(root)
  await missing(target.terminalFile)
  await activate(next)
  assert.equal(await readFile(join(workspace, 'published.bin'), 'utf8'), 'published')
  assert.deepEqual((await next.getTask('task'))?.files, ['published.bin'])
})

test('scope and verifier are required even when a terminal receipt exists', async t => {
  const { create, activate, verify, interrupted, attest } = await fixture(t)
  const { root, target } = await interrupted()
  await attest(target)
  const without = create()
  await activate(without)
  await assert.rejects(without.allocateScriptStaging(), /backend unavailable/u)
  await activate(create(verify), 'Member')
  await activate(create(verify), owner.member, 'Enterprise')
  assert.ok((await lstat(root)).isDirectory())
})

test('missing, corrupt and unverified receipts and a substituted root remain untouched', async t => {
  const { create, activate, verify, interrupted, attest } = await fixture(t)
  const noEvidence = await interrupted()
  const corrupt = await interrupted()
  const unverified = await interrupted()
  const changed = await interrupted()
  await writeFile(corrupt.target.terminalFile, '{')
  await writeFile(unverified.target.terminalFile, JSON.stringify(proof(unverified.target)))
  await attest(changed.target)
  await rename(changed.root, `${changed.root}-former`)
  await mkdir(changed.root)
  await writeFile(join(changed.root, 'keep'), 'replacement')
  await activate(create(verify))
  for (const item of [noEvidence, corrupt, unverified, changed]) assert.ok((await lstat(item.root)).isDirectory())
  assert.equal(await readFile(join(changed.root, 'keep'), 'utf8'), 'replacement')
})

test('an unavailable receipt verifier leaves recovery pending without blocking task loading', async t => {
  const { home, live, create, activate, verify, interrupted, attest } = await fixture(t)
  const workspace = join(home, 'workspace')
  await mkdir(workspace)
  await writeFile(join(workspace, 'published.bin'), 'published')
  await live.createTask('test', 'test', workspace, 'employee', 'task')
  await live.addTaskFile('task', 'published.bin')
  const { root, target } = await interrupted()
  await attest(target)
  const ownership = join(dirname(target.terminalFile), `${target.id}.json`)
  const originalOwner = await readFile(ownership)
  const originalReceipt = await readFile(target.terminalFile)

  let attempts = 0
  const unavailable = create(async () => {
    attempts += 1
    throw new Error('Trusted receipt verifier unavailable.')
  })
  await activate(unavailable)
  assert.equal(attempts, 1)
  assert.ok((await lstat(root)).isDirectory())
  assert.deepEqual(await readFile(ownership), originalOwner)
  assert.deepEqual(await readFile(target.terminalFile), originalReceipt)
  assert.deepEqual((await unavailable.getTask('task'))?.files, ['published.bin'])

  const restored = create(verify)
  await activate(restored)
  await missing(root)
  await missing(ownership)
  await missing(target.terminalFile)
  assert.equal(await readFile(join(workspace, 'published.bin'), 'utf8'), 'published')
  assert.deepEqual((await restored.getTask('task'))?.files, ['published.bin'])
})

test('account invalidation during async verification stops deletion', async t => {
  const { create, activate, verify, interrupted, attest } = await fixture(t)
  const { root, target } = await interrupted()
  await attest(target)
  let acknowledged = false
  const verifier: VerifyScriptStageStop = async (binding, value) => {
    acknowledged = await verify(binding, value)
    next.clearCurrentUser()
    return acknowledged
  }
  const next = create(verifier)
  await assert.rejects(activate(next), /scope changed during recovery/u)
  assert.equal(acknowledged, true)
  assert.ok((await lstat(root)).isDirectory())
})

test('a normal run forgets its record only after collection and stage cleanup', async t => {
  const { live } = await fixture(t)
  const recovery = await live.allocateScriptStaging()
  let record: string | undefined
  const result = await runStagedScript({ root: recovery.root, recovery, async launch(_layout, _signal, target) {
    assert.ok(target)
    record = join(dirname(target.terminalFile), `${target.id}.json`)
    assert.ok((await lstat(record)).isFile())
    return { state: 'reaped', execution: done }
  }, async collect() {
    assert.ok(record)
    assert.ok((await lstat(record)).isFile())
    return 'committed'
  } })
  assert.equal(result.output, 'committed')
  assert.ok(record)
  await missing(record)
  await missing(recovery.root)
})

test('a lease from a previous account cannot start an interpreter', async t => {
  const { live } = await fixture(t)
  const recovery = await live.allocateScriptStaging()
  live.clearCurrentUser()
  await assert.rejects(runStagedScript({ root: recovery.root, recovery, launch: noCollect, collect: noCollect }))
  await missing(recovery.root)
})

test('active-only staging cleans success and confirmed cancellation without a restart verifier', async t => {
  const { create, activate } = await fixture(t)
  const manager = create()
  await activate(manager)
  const first = await manager.allocateActiveScriptStaging()
  const second = await manager.allocateActiveScriptStaging()
  assert.notEqual(first.root, second.root)
  assert.equal(dirname(first.root), dirname(second.root))
  await mkdir(second.root)
  const sentinel = join(second.root, 'keep')
  await writeFile(sentinel, 'other run')
  const data = Buffer.from([255, 0, 1])
  assert.deepEqual(await runStagedScript({ ...first, async launch({ outputs }, _signal, binding) {
    assert.equal(binding, undefined)
    await writeFile(join(outputs, 'result.bin'), data)
    return { state: 'reaped', execution: done }
  }, collect: ({ outputs }) => readFile(join(outputs, 'result.bin')) }), { execution: done, output: data })
  await missing(first.root)
  assert.equal(await readFile(sentinel, 'utf8'), 'other run')

  const cancelled = { ...done, status: 'cancelled', exitCode: 122 } as const
  const third = await manager.allocateActiveScriptStaging()
  assert.deepEqual(await runStagedScript({ ...third, async launch({ outputs }, _signal, binding) {
    assert.equal(binding, undefined)
    await writeFile(join(outputs, 'partial.bin'), data)
    return { state: 'reaped', execution: cancelled }
  }, collect: noCollect }), { execution: cancelled, output: undefined })
  await missing(third.root)
  assert.deepEqual(await readdir(dirname(dirname(first.root))), ['active'])
})

test('active-only staging is retained after unconfirmed teardown and is not scanned on restart', async t => {
  const { create, activate, verify } = await fixture(t)
  const manager = create()
  await activate(manager)
  const staging = await manager.allocateActiveScriptStaging()
  const failure = new Error('teardown could not be confirmed')
  await assert.rejects(runStagedScript({ ...staging, async launch({ outputs }) {
    await writeFile(join(outputs, 'partial.bin'), 'unpublished')
    return { state: 'reap-unknown', error: failure }
  }, collect: noCollect }), error => error === failure)
  await activate(create(verify))
  assert.equal(await readFile(join(staging.root, 'execution-copy', 'outputs', 'partial.bin'), 'utf8'), 'unpublished')
  assert.deepEqual(await readdir(dirname(dirname(staging.root))), ['active'])
})

test('direct scripts retain an unconfirmed stop across restarts and account changes, independently of staged runs', async t => {
  const { home, create, activate, live } = await fixture(t)
  const calls: string[] = []
  const policy = runtimeFileToolPolicy(undefined, home, { desktopConversation: true })
  const execute = (manager: TaskManager, local = true) => bindConversationScriptBackend(manager, async (_engine, code) => {
    calls.push(code)
    if (code === 'refused') return { state: 'not-started', error: new Error('refused') }
    if (code === 'lost') throw new Error('lost reply')
    return { state: 'reaped', execution: done }
  }, 'python')({ policy: local ? { ...policy, fileAccess: 'local' } : policy, signal: new AbortController().signal, assertCurrent() {} })!
  await assert.rejects(execute(live)('', 'refused'), /refused/)
  await execute(live)('', 'success')
  await assert.rejects(execute(live)('', 'lost'), /lost reply/)
  const restarted = create()
  await activate(restarted)
  await assert.rejects(execute(restarted)('', 'retry'), /could not be confirmed stopped/)
  await activate(restarted, 'second-member')
  await assert.rejects(execute(restarted)('', 'other'), /could not be confirmed stopped/)
  await execute(restarted, false)('', 'isolated')
  assert.deepEqual(calls, ['refused', 'success', 'lost', 'isolated'])
})

for (const replace of [false, true]) test(`failed direct journal sync rolls back only its own file (replacement=${replace})`, async t => {
  const { live, home } = await fixture(t)
  const stage = await live.allocateActiveScriptStaging()
  const file = join(home, 'script-staging', 'v1', 'direct-pending-v1.json')
  const sample = await open(join(home, 'sample'), 'wx')
  const prototype = Object.getPrototypeOf(sample) as typeof sample
  await sample.close()
  const sync = t.mock.method(prototype, 'sync', async () => {
    if (replace) {
      await rename(file, `${file}.old`)
      await writeFile(file, 'other run', { flag: 'wx' })
    }
    throw new Error('simulated disk error')
  })
  try { await assert.rejects(live.acquireDirectScriptLease(stage.root), /simulated disk error/) }
  finally { sync.mock.restore() }
  if (replace) {
    assert.equal(await readFile(file, 'utf8'), 'other run')
    await assert.rejects(live.acquireDirectScriptLease(stage.root), { code: 'EEXIST' })
  } else {
    await missing(file)
    const release = await live.acquireDirectScriptLease(stage.root)
    await release()
    await missing(file)
  }
})

test('a failed direct release retains the matching stage, preserves success and fences only direct runs', async t => {
  const { live, home } = await fixture(t)
  let root = '', launches = 0, deliveries = 0, warnings = 0
  const authority = {
    allocateActiveScriptStaging: () => live.allocateActiveScriptStaging(),
    async acquireDirectScriptLease(path: string) {
      root = path
      await live.acquireDirectScriptLease(path)
      return async () => { throw new Error('release failed') }
    },
  }
  t.after(setLogSink(record => {
    if (record.scope !== 'script-runtime') return
    warnings++
    throw new Error('diagnostic sink failed')
  }))
  const policy = runtimeFileToolPolicy(undefined, home, { desktopConversation: true })
  const backend = bindConversationScriptBackend(authority, async () => {
    launches++
    return { state: 'reaped', execution: done }
  }, 'powershell')
  const turn = { policy, signal: new AbortController().signal, assertCurrent() {} }
  const direct = backend({ ...turn, policy: { ...policy, fileAccess: 'local' } })!
  const result = await direct('', 'once', undefined, { async visitOutputs() { deliveries++ } })
  assert.equal(result.status, 'finished')
  assert.equal(deliveries, 1)
  assert.equal(warnings, 1)
  assert.ok((await lstat(root)).isDirectory())
  assert.equal(JSON.parse(await readFile(join(home, 'script-staging', 'v1', 'direct-pending-v1.json'), 'utf8')).id, basename(root))
  await assert.rejects(direct('', 'blocked'), /could not be confirmed stopped/)
  assert.equal((await backend(turn)!('', 'staged')).status, 'finished')
  assert.equal(launches, 2)
})

test('a changed direct lease is not removed even if its contents match the prior lease', async t => {
  const { live, home } = await fixture(t)
  const stage = await live.allocateActiveScriptStaging()
  const release = await live.acquireDirectScriptLease(stage.root)
  const lock = join(home, 'script-staging', 'v1', 'direct-pending-v1.json')
  const record = await readFile(lock)
  await rename(lock, `${lock}.old`)
  await writeFile(lock, record)
  await assert.rejects(release(), /lease changed/)
  assert.deepEqual(await readFile(lock), record)
  await assert.rejects(live.acquireDirectScriptLease(stage.root), { code: 'EEXIST' })
})

test('offline Windows review requires an older matching run and never replays or removes its staged files', {
  skip: process.platform !== 'win32',
}, async t => {
  const { live, home } = await fixture(t)
  const stage = await live.allocateActiveScriptStaging()
  await mkdir(stage.root)
  const sample = join(stage.root, 'unpublished')
  await writeFile(sample, 'partial')
  await live.acquireDirectScriptLease(stage.root)
  const id = basename(stage.root), root = join(home, 'script-staging', 'v1')
  const pending = join(root, 'direct-pending-v1.json'), archived = join(root, `direct-reviewed-${id}.json`)
  const original = await readFile(pending)
  const powershell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const invoke = (...args: string[]) => promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', ...args], { windowsHide: true, timeout: 30_000 })
  const review = (...args: string[]) => invoke('-File', resolve('scripts/review-windows-direct-script.ps1'), '-UserDataDir', home, ...args)
  const inspection = await review().catch((error: unknown) => {
    if (error instanceof Error && error.message.includes('Use the original non-elevated desktop account')) return undefined
    throw error
  })
  if (!inspection) {
    await assert.rejects(review('-ReviewedRun', id), /non-elevated desktop account/)
    assert.deepEqual(await readFile(pending), original)
    t.skip('Elevated host refused; archiving requires a non-elevated Windows desktop.')
    return
  }
  assert.deepEqual(JSON.parse(inspection.stdout), { run: id, priorBoot: false, action: 'inspect-only' })
  await assert.rejects(review('-ReviewedRun', id), /restart Windows/)
  assert.deepEqual(await readFile(pending), original)
  // Backdate only the disposable fixture to exercise prior-boot handling without a system restart.
  await invoke('-Command', `$ErrorActionPreference='Stop'; $date=[datetime]'2001-01-01'; ` +
    `[IO.File]::SetCreationTimeUtc('${pending.replaceAll("'", "''")}', $date); [IO.File]::SetLastWriteTimeUtc('${pending.replaceAll("'", "''")}', $date); ` +
    `[IO.Directory]::SetCreationTimeUtc('${stage.root.replaceAll("'", "''")}', $date)`)
  await assert.rejects(review('-ReviewedRun', '0'.repeat(32)), /matching run/)
  await writeFile(archived, 'previous review', { flag: 'wx' })
  await assert.rejects(review('-ReviewedRun', id))
  assert.equal(await readFile(archived, 'utf8'), 'previous review')
  assert.deepEqual(await readFile(pending), original)
  await rm(archived)
  assert.deepEqual(JSON.parse((await review('-ReviewedRun', id)).stdout), { run: id, action: 'archived', outcome: 'unknown' })
  await missing(pending)
  assert.deepEqual(await readFile(archived), original)
  assert.equal(await readFile(sample, 'utf8'), 'partial')
  await assert.rejects(review('-ReviewedRun', id), /Missing or invalid/)
})

test('active-only staging rejects previous-account launches and collection after an account switch', async t => {
  const { create, activate } = await fixture(t)
  const manager = create()
  await activate(manager)
  const stale = await manager.allocateActiveScriptStaging()
  await activate(manager, 'other-member')
  const current = await manager.allocateActiveScriptStaging()
  assert.notEqual(dirname(current.root), dirname(stale.root))
  await assert.rejects(runStagedScript({ ...stale, launch: noCollect, collect: noCollect }), { name: 'TaskScopeError' })
  await missing(stale.root)
  await assert.rejects(runStagedScript({ ...current, async launch() {
    await activate(manager)
    return { state: 'reaped', execution: done }
  }, collect: noCollect }), { name: 'TaskScopeError' })
  await missing(current.root)
})
