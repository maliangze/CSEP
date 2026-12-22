import * as assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { lstat, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { macPowerShellSupported, macScriptBroker, macScriptCommand, macScriptProfile } from './mac-script-broker'
import { developmentScriptBackends, macScriptBackends, verifiedMacScriptBackends } from './conversation-script-runtime'
import type { TaskToolPolicy } from './run-types'
import type { ScriptExecutionResult } from './script-execution'
import { runStagedScript, type StagedScriptLayout } from './staged-script-runtime'
import { runScheduledNativeFixture } from './scheduled-native-fixture'

const resources = process.env.SEP_MAC_NATIVE_PYTHON_TEST_RESOURCES
const skip = process.platform !== 'darwin' || !resources
const layout: StagedScriptLayout = { root: '', work: '', inputs: '', scratch: '', outputs: '' }

function describeExit({ status, exitCode, terminationSignal, stdout, stderr }: ScriptExecutionResult): string {
  const checkpoint = stdout.split(/\r?\n/).filter(line => /^CSEP:(entered|uname|ctypes|icu|ready|partial|isolated|written)$/.test(line)).at(-1)
  return `${status}, exit=${exitCode}, signal=${terminationSignal ?? 'none'}, checkpoint=${checkpoint?.slice(5) ?? 'none'}; ${stderr}`
}

test('the macOS backend selects native only for eligible staged turns', () => {
  const manager = { allocateActiveScriptStaging: async () => assert.fail('No script has been launched.') }
  const { conversation, scheduled } = macScriptBackends(manager, '', true)
  const policy: TaskToolPolicy = { workspaceDir: '', allowedPaths: [], deniedPaths: [], allowedTools: ['read', 'write'],
    fileAccess: 'workspace', approvalMode: 'confirm-each', commandPolicy: 'disabled' }
  const turn = { policy, assertCurrent: () => {}, signal: new AbortController().signal }
  for (const backend of [conversation.python, conversation.powershell!]) {
    assert.equal(typeof backend(turn), 'function')
    for (const override of [{ fileAccess: 'local' }, { unattended: true }, { allowedPaths: ['input'] }, { deniedPaths: ['private'] }] satisfies Partial<TaskToolPolicy>[]) {
      assert.equal(backend({ ...turn, policy: { ...policy, ...override } }), undefined)
    }
    assert.equal(backend({ ...turn, assertCurrent: undefined }), undefined)
  }
  const scheduledTurn = { ...turn, onReapUnknown() {}, policy: { ...policy, unattended: true,
    preset: 'workspace-edit', scheduledPermissionPreset: 'workspace-edit' } satisfies TaskToolPolicy }
  for (const backend of [scheduled.python, scheduled.powershell!]) {
    assert.equal(typeof backend(scheduledTurn), 'function')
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
  test(`native macOS ${engine} is stopped on timeout and never publishes partial output`, { skip }, async t => {
    const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-script-timeout-'))
    t.after(() => rm(parent, { recursive: true, force: true }))
    const root = join(parent, 'run')
    const launch = macScriptBroker(resources!, engine === 'python' ? 2_000 : 5_000)
    const { execution, output } = await runStagedScript({ root,
      launch: (stage, signal) => launch(engine, code, stage, () => {}, signal),
      collect: () => assert.fail('Timed-out scripts must not collect outputs.'),
    })
    assert.equal(execution.status, 'timed-out', `${engine} timeout: ${describeExit(execution)}`)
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

test('macOS native interpreters publish a new scheduled report once', { skip }, async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-scheduled-runtime-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await runScheduledNativeFixture(root, { macResourcesPath: resources! })
})
