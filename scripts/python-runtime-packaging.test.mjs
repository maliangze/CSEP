import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cleanupPythonStage, prepareDevelopmentPythonRuntime, pythonArchiveBytes, pythonRelease, verifyPythonArchive } from './python-runtime-packaging.mjs'

test('Python release pins the Windows and both macOS payloads', async () => {
  for (const target of ['win32-x64', 'darwin-x64', 'darwin-arm64']) {
    const spec = pythonRelease(target)
    assert.match(spec.python.version, /^3\.15\.\d+$/)
    assert.match(spec.archive, /^wasmtime-.+\.(?:zip|tar\.xz)$/)
    for (const asset of [spec, spec.python]) {
      assert.match(asset.sha256, /^[a-f0-9]{64}$/)
      assert.ok(asset.size > 0)
    }
    assert.equal(spec.executable, target === 'win32-x64' ? 'wasmtime.exe' : 'wasmtime')
  }
  assert.notEqual(pythonRelease('darwin-x64').archive, pythonRelease('darwin-arm64').archive)
  assert.equal(pythonRelease('win32-arm64'), undefined)
  const hook = await readFile(new URL('./speech-after-pack.cjs', import.meta.url), 'utf8')
  assert.match(hook, /python-runtime-packaging\.mjs.+afterPythonRuntimePack/)
})

test('archive integrity requires the exact length and checksum', () => {
  const bytes = Buffer.from('example archive')
  const spec = { archive: 'example', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  assert.doesNotThrow(() => verifyPythonArchive(spec, bytes))
  assert.throws(() => verifyPythonArchive(spec, Buffer.alloc(bytes.length)), /SHA-256 mismatch/)
  assert.throws(() => verifyPythonArchive(spec, bytes.subarray(1)), /SHA-256 mismatch/)
})

test('development archives are checksum-verified, cached and refetched when corrupted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'csep-python-archives-'))
  try {
    const bytes = Buffer.from('verified archive')
    const spec = { archive: 'python.zip', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), url: 'https://example.invalid/python.zip' }
    let downloads = 0
    const download = async () => {
      downloads++
      return new Response(bytes)
    }
    const options = { archiveDirectory: root, download }
    assert.deepEqual(await pythonArchiveBytes(spec, undefined, options), bytes)
    await writeFile(join(root, `${spec.sha256}-${spec.archive}`), 'corrupt')
    assert.deepEqual(await pythonArchiveBytes(spec, undefined, options), bytes)
    assert.deepEqual(await pythonArchiveBytes(spec, undefined, { archiveDirectory: root, download: async () => { throw new Error('unexpected download') } }), bytes)
    assert.equal(downloads, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('development setup backs off after an optional download failure and exposes a manual retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'csep-python-backoff-'))
  try {
    let attempts = 0
    const messages = []
    const options = {
      prepare: async () => { attempts++; throw new Error('offline') },
      now: () => 100_000,
      report: message => messages.push(message),
    }
    await prepareDevelopmentPythonRuntime(root, 'win32-x64', options)
    await prepareDevelopmentPythonRuntime(root, 'win32-x64', { ...options, now: () => 200_000 })
    assert.equal(attempts, 1)
    assert.match(messages[1], /npm run dev:python/)
    await assert.rejects(prepareDevelopmentPythonRuntime(root, 'win32-x64', { ...options, force: true }), /offline/)
    assert.equal(attempts, 2)
    await prepareDevelopmentPythonRuntime(root, 'win32-x64', { ...options, now: () => 1_900_000 })
    assert.equal(attempts, 3)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a matching development runtime is reused without downloading', async () => {
  const root = await mkdtemp(join(tmpdir(), 'csep-python-ready-'))
  try {
    const spec = pythonRelease('win32-x64')
    const runtime = join(root, 'python-runtime')
    await mkdir(runtime)
    await writeFile(join(runtime, 'CSEP-RUNTIME.json'), JSON.stringify({ target: 'win32-x64', ...spec }))
    for (const filename of [spec.executable, 'python.wasm', 'python315.zip']) await writeFile(join(runtime, filename), 'present')
    let attempts = 0
    const options = { prepare: async () => { attempts++ } }
    await prepareDevelopmentPythonRuntime(root, 'win32-x64', options)
    assert.equal(attempts, 0)
    await rm(join(runtime, 'python.wasm'))
    await prepareDevelopmentPythonRuntime(root, 'win32-x64', options)
    assert.equal(attempts, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Python staging cleanup retries transient Windows locks without leaving the stage', async () => {
  const root = join(tmpdir(), 'candidate', 'resources')
  const stage = join(root, '.python-stage-test')
  const delays = []
  let attempts = 0
  await cleanupPythonStage(stage, root, {
    resolvePath: async () => stage,
    remove: async path => {
      assert.equal(path, stage)
      if (attempts++ < 2) throw Object.assign(new Error('File is busy'), { code: 'EBUSY' })
    },
    delay: async milliseconds => delays.push(milliseconds),
  })
  assert.equal(attempts, 3)
  assert.deepEqual(delays, [250, 500])
})

test('Python staging cleanup refuses to remove an aliased stage', async () => {
  const root = join(tmpdir(), 'candidate', 'resources')
  const stage = join(root, '.python-stage-test')
  const outsideStage = join(root, '..', 'outside', 'stage')
  let removed = false
  await cleanupPythonStage(stage, root, {
    resolvePath: async () => outsideStage,
    remove: async () => { removed = true },
  })
  assert.equal(removed, false)
})
