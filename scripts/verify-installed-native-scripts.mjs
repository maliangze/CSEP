import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { checkWindowsInstall } from './stable-native-script-build.mjs'
import { prepareStageSamples, stageSamples } from './windows-stage-fixture.mjs'
import { nativeScriptAdmission } from '../electron/bootstrap/native-script-admission.ts'
import { windowsScriptBackends } from '../electron/runtime/conversation-script-runtime.ts'
import { runtimeFileToolPolicy } from '../electron/runtime/file-tool-policy.ts'
import { runScheduledNativeFixture } from '../electron/runtime/scheduled-native-fixture.ts'
import { runStagedScript } from '../electron/runtime/staged-script-runtime.ts'
import { windowsScriptBroker } from '../electron/runtime/windows-script-broker.ts'

const [app, receiptFile, ...extra] = process.argv.slice(2)
assert.ok(app && receiptFile && !extra.length && process.platform === 'win32' && process.arch === 'x64',
  'Expected an installed Windows x64 application directory and its CI build receipt.')
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const receipt = JSON.parse(await readFile(receiptFile, 'utf8'))
const images = await checkWindowsInstall(app, pkg, receipt)
const admission = nativeScriptAdmission({ packaged: true, platform: process.platform, arch: process.arch,
  candidate: false, candidatePins: null, standardPins: images.imagePins })
assert.ok(admission?.scheduled, 'Expected standard Windows admission with scheduling enabled.')
// Match Electron's Windows userData parent, not the runner's build or temporary directory.
assert.ok(process.env.APPDATA && isAbsolute(process.env.APPDATA), 'Missing Windows roaming profile.')
const root = await mkdtemp(join(await realpath(process.env.APPDATA), `${pkg.build.productName}-validation-`))
const active = join(root, 'script-staging', 'v1', randomBytes(32).toString('hex'), 'active')
const allocate = () => join(active, randomBytes(16).toString('hex'))
const options = { ...images, systemRoot: process.env.SystemRoot, userDataDir: root }
const { conversation } = windowsScriptBackends(options, {
  async allocateActiveScriptStaging() { return { root: allocate(), assertActive() {} } },
}, admission.scheduled)
const launch = windowsScriptBroker(options)
const policy = runtimeFileToolPolicy(undefined, root, { desktopConversation: true })
const expected = Buffer.from([0, 10, 0x80, 0xff])
const output = '结果.txt'
await mkdir(active, { recursive: true })
for (const engine of ['python', 'powershell']) {
  const python = engine === 'python'
  const execute = conversation[engine]({ policy, assertCurrent() {}, signal: new AbortController().signal })
  assert.ok(execute)
  const write = python
    ? `import sys\nfrom pathlib import Path\nassert sys.platform == 'win32'\nPath('outputs/${output}').write_bytes(Path('inputs/sample').read_bytes())`
    : `$ErrorActionPreference = 'Stop'\nif ($PSVersionTable.PSEdition -ne 'Desktop') { throw 'Unexpected PowerShell' }\nCopy-Item -LiteralPath inputs/sample -Destination 'outputs/${output}'`
  const inputs = new Map([['sample', expected]])
  let deliveries = 0
  const result = await execute('', write, undefined, { inputs, async visitOutputs(directory) {
    assert.deepEqual(await readFile(join(directory, output)), expected)
    deliveries++
  } })
  assert.equal(result.status, 'finished')
  assert.equal(result.exitCode, 0, `${engine} failed to deliver the staged file: ${result.stderr}`)
  const failed = await execute('', `${write}\n${python ? 'sys.exit(17)' : 'exit 17'}`, undefined,
    { inputs, async visitOutputs() { assert.fail('A failed script published a file') } })
  assert.equal(failed.status, 'finished')
  assert.equal(failed.exitCode, 17)
  assert.equal(deliveries, 1)
  for (const status of ['cancelled', 'timed-out']) {
    const stage = allocate()
    const marker = join(stage, 'execution-copy', 'outputs', output)
    const controller = new AbortController()
    const prepare = status === 'cancelled' ? prepareStageSamples(engine) : ''
    const code = `${prepare}\n${write}\n${python ? 'import time; time.sleep(60)' : 'Start-Sleep -Seconds 60'}`
    const phases = []
    const finished = runStagedScript({ root: stage, inputs, signal: controller.signal,
      launch: (layout, signal) => launch(engine, code, layout, () => {}, signal, 'staged', status === 'cancelled' ? 45_000 : 5_000,
        { started: () => phases.push('started'), exited: () => phases.push('exited') }),
      collect() { assert.fail('An interrupted script published a file') },
    })
    if (status === 'cancelled') {
      try {
        for (let i = 0; i < 300; i++) {
          assert.equal(await Promise.race([finished, delay(50)]), undefined, `${engine} returned before cancellation`)
          const bytes = await readFile(marker).catch(error => { if (error.code !== 'ENOENT') throw error })
          if (bytes?.equals(expected)) break
        }
        assert.deepEqual(await readFile(marker), expected)
        const samples = stageSamples(stage)
        await samples.verify()
        const peer = python ? 'powershell' : 'python'
        const peerRoot = allocate()
        const { execution: check } = await runStagedScript({ root: peerRoot,
          launch: (layout, signal) => launch(peer, samples.check(peer), layout, () => {}, signal, 'staged', 15_000),
          collect() {},
        })
        assert.equal(check.status, 'finished')
        assert.equal(check.exitCode, 0, `${peer} peer deletion check failed: ${check.stderr}`)
        await assert.rejects(lstat(peerRoot), { code: 'ENOENT' })
        await samples.verify()
        assert.deepEqual(await readFile(marker), expected)
      } finally { controller.abort(); await finished }
    }
    const { execution } = await finished
    assert.equal(execution.status, status)
    assert.deepEqual(phases, ['started', 'exited'])
    await assert.rejects(lstat(stage), { code: 'ENOENT' })
  }
  console.log(`Verified installed ${engine}: delivery, unsuccessful exit, stage ownership, cancellation and timeout.`)
}
const scheduled = await runScheduledNativeFixture(root, { standardWindows: images })
assert.deepEqual(scheduled.engines, ['python', 'powershell'])
assert.equal(scheduled.attempts, 1)
const xlsx = await runScheduledNativeFixture(join(root, 'scheduled-xlsx'), { standardWindows: images }, undefined,
  { xlsx: true, onlyEngine: 'python' })
assert.equal(xlsx.published, 'report.xlsx')
assert.equal(xlsx.attempts, 1)
await checkWindowsInstall(app, pkg, receipt)
// Keep failed runs for the disposable desktop's diagnostics, especially if termination is uncertain.
await rm(root, { recursive: true })
console.log(`Verified one scheduled delivery for installer SHA-256 ${receipt.installer}.`)
