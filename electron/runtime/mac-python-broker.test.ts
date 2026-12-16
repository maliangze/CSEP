import * as assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { macPythonBroker, macPythonProfile } from './mac-python-broker'
import { developmentScriptBackends, macPythonBackend } from './conversation-script-runtime'
import type { TaskToolPolicy } from './run-types'
import { runStagedScript, type StagedScriptLayout } from './staged-script-runtime'

const resources = process.env.SEP_MAC_NATIVE_PYTHON_TEST_RESOURCES
const skip = process.platform !== 'darwin' || !resources
const layout: StagedScriptLayout = { root: '', work: '', inputs: '', scratch: '', outputs: '' }

test('the macOS backend selects native only for eligible staged Python turns', () => {
  const backend = macPythonBackend({ allocateActiveScriptStaging: async () => assert.fail('No script has been launched.') }, '')
  const policy: TaskToolPolicy = { workspaceDir: '', allowedPaths: [], deniedPaths: [], allowedTools: ['read', 'write'],
    fileAccess: 'workspace', approvalMode: 'confirm-each', commandPolicy: 'disabled' }
  const turn = { policy, assertCurrent: () => {}, signal: new AbortController().signal }
  assert.equal(typeof backend(turn), 'function')
  for (const override of [{ fileAccess: 'local' }, { unattended: true }, { allowedPaths: ['input'] }, { deniedPaths: ['private'] }] satisfies Partial<TaskToolPolicy>[]) {
    assert.equal(backend({ ...turn, policy: { ...policy, ...override } }), undefined)
  }
  assert.equal(backend({ ...turn, assertCurrent: undefined }), undefined)
})

test('macOS Python startup permits only root itself and the five named uname queries', () => {
  const rules = macPythonProfile.replace(/;[^\n]*/g, '').replace(/\s+/g, ' ')
  assert.match(rules, /\(allow file-read-data \(literal "\/"\)\)/)
  assert.doesNotMatch(rules, /\(subpath "\/"\)|sysctl-name-prefix|sysctl-write|\(allow sysctl-read\s*\)/)
  const names = [...rules.matchAll(/\(sysctl-name "([^"]+)"\)/g)].map(match => match[1])
  assert.deepEqual(names.sort(), ['hw.machine', 'kern.hostname', 'kern.osrelease', 'kern.ostype', 'kern.version'])
  assert.match(rules, /\(deny process-fork\)/)
})

test('macOS Python broker refuses PowerShell, full access and relative resources before launching', async () => {
  const launch = macPythonBroker('relative')
  const unexpected = () => assert.fail('The broker must deny this request at admission.')
  assert.equal((await launch('python', '', layout, unexpected)).state, 'not-started')
  assert.equal((await launch('powershell', '', layout, unexpected)).state, 'not-started')
  assert.equal((await launch('python', '', layout, unexpected, undefined, 'full-local')).state, 'not-started')
})

test('native macOS Python can deliver a staged result but cannot access host data, network or child processes', { skip }, async t => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-python-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const sentinel = join(parent, 'outside.txt')
  await writeFile(sentinel, 'host data')
  const { conversation, scheduled } = await developmentScriptBackends('mac', { resourcesPath: resources!, userDataDir: parent }, {
    async allocateActiveScriptStaging() { return { root: join(parent, 'run'), assertActive() {} } },
  })
  assert.equal(conversation.powershell, undefined)
  assert.equal(scheduled, undefined)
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
def denied(action):
    try:
        action()
    except PermissionError:
        return
    raise AssertionError('operation was not denied')
outside = Path(${JSON.stringify(sentinel)})
denied(lambda: os.listdir(outside.parent))
denied(outside.read_bytes)
denied(lambda: outside.write_bytes(b'bad'))
denied(lambda: Path('inputs/input.txt').write_bytes(b'bad'))
denied(lambda: socket.socket().bind(('127.0.0.1', 0)))
denied(lambda: subprocess.run(['/usr/bin/true'], check=True))
source = Path('inputs/input.txt').read_bytes()
Path('scratch/cache.txt').write_bytes(source)
Path('outputs/result.txt').write_bytes(zlib.decompress(zlib.compress(source)).upper())
`
  const execution = await execute('', code, undefined, {
    inputs: new Map([['input.txt', Buffer.from('hello')]]), binaryOutput: 'result.txt',
  })
  assert.equal(execution.exitCode, 0, `Python delivery: ${execution.status}, exit=${execution.exitCode}; ${execution.stdout} ${execution.stderr}`)
  assert.equal(execution.binaryFile?.toString('utf8'), 'HELLO')
  assert.equal(await readFile(sentinel, 'utf8'), 'host data')
})

test('native macOS Python is stopped on timeout and never publishes partial output', { skip }, async t => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'csep-mac-python-timeout-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const root = join(parent, 'run')
  const launch = macPythonBroker(resources!, 2_000)
  const code = `
print('CSEP:entered', flush=True)
from pathlib import Path
Path('outputs/partial.txt').write_text('partial')
print('CSEP:partial', flush=True)
while True: pass
`
  const { execution, output } = await runStagedScript({ root,
    launch: (stage, signal) => launch('python', code, stage, () => {}, signal),
    collect: () => assert.fail('Timed-out scripts must not collect outputs.'),
  })
  assert.equal(execution.status, 'timed-out', `Python timeout: exit=${execution.exitCode}; ${execution.stdout} ${execution.stderr}`)
  assert.match(execution.stdout, /CSEP:partial/)
  assert.equal(output, undefined)
  await assert.rejects(readFile(join(root, 'outputs', 'partial.txt')), { code: 'ENOENT' })
})
