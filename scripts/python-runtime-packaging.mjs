import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zipSync } from 'fflate'

const manifest = JSON.parse(await readFile(new URL('../resources/python-runtime/manifest.json', import.meta.url), 'utf8'))
const devResources = fileURLToPath(new URL('../node_modules/.cache/csep-python-wasi/', import.meta.url))
const devRetryDelayMs = 30 * 60_000
const python = { ...manifest.python,
  url: `https://github.com/brettcannon/cpython-wasi-build/releases/download/v${manifest.python.version}/${manifest.python.archive}` }

export function pythonRelease(target) {
  if (!Object.hasOwn(manifest.targets, target)) return undefined
  const spec = manifest.targets[target]
  const version = manifest.wasmtimeVersion
  const directory = `wasmtime-v${version}-${spec.asset.replace(/\.(?:tar\.xz|zip)$/, '')}`
  const archive = `wasmtime-v${version}-${spec.asset}`
  return { ...spec, archive, directory, version, python, url: `https://github.com/bytecodealliance/wasmtime/releases/download/v${version}/${archive}` }
}

export function verifyPythonArchive(spec, bytes) {
  if (bytes.length !== spec.size || createHash('sha256').update(bytes).digest('hex') !== spec.sha256) {
    throw new Error(`Python archive size or SHA-256 mismatch: ${spec.archive}`)
  }
}

export async function pythonArchiveBytes(spec, cache, { archiveDirectory, timeoutMs = 120_000, download = fetch } = {}) {
  if (cache) return readFile(join(cache, spec.archive))
  const archive = archiveDirectory && join(archiveDirectory, `${spec.sha256}-${spec.archive}`)
  if (archive) {
    try {
      const bytes = await readFile(archive)
      verifyPythonArchive(spec, bytes)
      return bytes
    } catch (error) {
      if (error.code && error.code !== 'ENOENT') throw error
      // Missing or corrupt cached archives are downloaded and verified again.
    }
  }
  const response = await download(spec.url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok || !response.body) throw new Error(`Cannot download ${spec.archive}: HTTP ${response.status}`)
  const chunks = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.length
    if (length > spec.size) throw new Error(`Python archive exceeded locked size: ${spec.archive}`)
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks, length)
  if (archive) {
    verifyPythonArchive(spec, bytes)
    await mkdir(archiveDirectory, { recursive: true })
    const root = await realpath(archiveDirectory)
    const temporary = await mkdtemp(join(root, '.download-'))
    try {
      const file = join(temporary, spec.archive)
      await writeFile(file, bytes)
      await rename(file, archive)
    } finally {
      await cleanupPythonStage(temporary, root)
    }
  }
  return bytes
}

function run(file, args, options = {}) {
  const { status, error, stderr, stdout } = spawnSync(file, args, { encoding: 'utf8', timeout: 60_000, windowsHide: true, ...options })
  if (error || status !== 0) throw new Error(`${file} failed (${status}): ${error?.message ?? stderr}`)
  return stdout
}

export function smokePythonRuntime(resources, target, runtimeDirectory = join(resources, 'python-runtime'), executable) {
  const spec = pythonRelease(target)
  if (!spec || target !== `${process.platform}-${process.arch}`) throw new Error('Python smoke test must use a matching native runner')
  const interpreter = executable ?? join(runtimeDirectory, spec.executable)
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const env = process.platform === 'win32' ? { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: '' } : { LC_ALL: 'C', PATH: '' }
  const output = run(interpreter, ['run', '-C', 'cache=n', '-S', 'inherit-env=n,inherit-network=n,tcp=n,udp=n',
    '--dir', `${runtimeDirectory}::/usr/local/lib`, '--argv0', '/python.wasm', join(runtimeDirectory, 'python.wasm'), '-I', '-S', '-B', '-X', 'utf8', '-c',
    "import csv, json, os, sys; assert sys.platform == 'wasi' and not os.environ; print(json.dumps([sys.version.split()[0], next(csv.reader(['team,total']))]))"], { cwd: resources, env })
  const [version, csv] = JSON.parse(output)
  if (version !== spec.python.version || String(csv) !== 'team,total') throw new Error(`Python smoke test mismatch for ${target}`)
  return interpreter
}

export async function cleanupPythonStage(stage, root, {
  resolvePath = realpath,
  remove = rm,
  delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
} = {}) {
  const actual = await resolvePath(stage).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!actual || dirname(actual) !== root) return
  for (let attempt = 0; ; attempt++) {
    try {
      await remove(stage, { recursive: true, force: true })
      return
    } catch (error) {
      if (!['EBUSY', 'EACCES', 'EPERM'].includes(error.code) || attempt === 4) throw error
      await delay(250 * (attempt + 1))
    }
  }
}

async function standardLibrary(root, entries, prefix = '') {
  for (const item of await readdir(join(root, prefix), { withFileTypes: true })) {
    const relative = `${prefix}${item.name}`
    if (item.isDirectory() && !['ensurepip', 'site-packages', 'test', '__pycache__'].includes(item.name)) {
      await standardLibrary(root, entries, `${relative}/`)
    } else if (item.isFile()) entries[relative] = await readFile(join(root, relative))
  }
}

export async function stagePythonRuntime(resources, target, cache = process.env.SEP_PYTHON_ARCHIVE_DIR, options = {}) {
  const spec = pythonRelease(target)
  if (!spec) throw new Error(`Unsupported bundled Python target: ${target}`)
  await mkdir(resources, { recursive: true })
  const root = await realpath(resources)
  const stage = await mkdtemp(join(root, '.python-stage-'))
  try {
    const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar'
    const downloads = [pythonArchiveBytes(spec, cache, options), pythonArchiveBytes(spec.python, cache, options)]
    const [wasmtimeBytes, pythonBytes] = await Promise.all(downloads)
    const wasmDir = join(stage, 'wasi-python')
    const payload = join(stage, 'payload')
    await Promise.all([mkdir(wasmDir), mkdir(payload)])
    for (const [asset, bytes, destination] of [[spec, wasmtimeBytes, stage], [spec.python, pythonBytes, wasmDir]]) {
      verifyPythonArchive(asset, bytes)
      const archive = join(stage, asset.archive)
      await writeFile(archive, bytes)
      run(tar, ['-xf', archive, '-C', destination])
    }
    const wasmtime = join(stage, spec.directory)
    await Promise.all([
      copyFile(join(wasmtime, spec.executable), join(payload, spec.executable)),
      copyFile(join(wasmtime, 'LICENSE'), join(payload, 'LICENSE-Wasmtime.txt')),
      copyFile(join(wasmDir, 'LICENSE'), join(payload, 'LICENSE-Python.txt')),
      copyFile(join(wasmDir, 'python.wasm'), join(payload, 'python.wasm')),
    ])
    if (process.platform !== 'win32') await chmod(join(payload, spec.executable), 0o755)
    const entries = Object.create(null)
    await standardLibrary(join(wasmDir, 'lib', `python${spec.python.version.split('.').slice(0, 2).join('.')}`), entries)
    // WASI CPython does not include zlib, so the import archive must use stored entries.
    await writeFile(join(payload, 'python315.zip'), zipSync(entries, { level: 0, mtime: new Date('2000-01-01T12:00:00Z') }))
    const destination = join(root, 'python-runtime')
    if (target === `${process.platform}-${process.arch}`) smokePythonRuntime(root, target, payload, join(wasmtime, spec.executable))
    if (options.archiveDirectory) {
      if (await developmentRuntimeReady(destination, target, spec)) return destination
      await writeFile(join(payload, 'CSEP-RUNTIME.json'), JSON.stringify({ target, ...spec }, null, 2) + '\n', { flag: 'wx' })
      const previous = join(stage, 'previous')
      let replaced = false
      try {
        await rename(destination, previous)
        replaced = true
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      try {
        await rename(payload, destination)
      } catch (error) {
        if (await developmentRuntimeReady(destination, target, spec)) return destination
        if (replaced) await rename(previous, destination)
        throw error
      }
      process.stdout.write(`Bundled WASI Python ${spec.python.version} / Wasmtime ${spec.version} (${target})\n`)
      return destination
    }
    await mkdir(destination)
    try {
      for (const filename of await readdir(payload)) await copyFile(join(payload, filename), join(destination, filename))
      if (process.platform !== 'win32') await chmod(join(destination, spec.executable), 0o755)
      // Set the readiness marker only after extraction, verification and publication.
      await writeFile(join(destination, 'CSEP-RUNTIME.json'), JSON.stringify({ target, ...spec }, null, 2) + '\n', { flag: 'wx' })
    } catch (error) {
      if (await realpath(destination) === destination && dirname(destination) === root) await rm(destination, { recursive: true, force: true })
      throw error
    }
    process.stdout.write(`Bundled WASI Python ${spec.python.version} / Wasmtime ${spec.version} (${target})\n`)
    return destination
  } finally {
    await cleanupPythonStage(stage, root)
  }
}

async function developmentRuntimeReady(staged, target, spec) {
  try {
    const cached = JSON.parse(await readFile(join(staged, 'CSEP-RUNTIME.json'), 'utf8'))
    const files = [spec.executable, 'python.wasm', 'python315.zip']
    return cached.target === target && cached.sha256 === spec.sha256 && cached.python?.sha256 === spec.python.sha256
      && (await Promise.all(files.map(file => lstat(join(staged, file))))).every(file => file.isFile() && file.size > 0)
  } catch { return false }
}

export async function prepareDevelopmentPythonRuntime(resources, target, {
  prepare = stagePythonRuntime,
  now = Date.now,
  force = false,
  report = message => process.stderr.write(`${message}\n`),
} = {}) {
  const spec = pythonRelease(target)
  if (!spec || await developmentRuntimeReady(join(resources, 'python-runtime'), target, spec)) return
  const identity = JSON.stringify([target, spec.sha256, spec.python.sha256])
  const failurePath = join(resources, '.python-dev-failure.json')
  try {
    const failure = JSON.parse(await readFile(failurePath, 'utf8'))
    const elapsed = now() - failure.time
    if (!force && failure.identity === identity && elapsed >= 0 && elapsed < devRetryDelayMs) {
      report('Python setup is waiting after a failed attempt; run npm run dev:python to retry now.')
      return
    }
  } catch { /* No recent failed attempt. */ }
  try {
    await prepare(resources, target, process.env.SEP_PYTHON_ARCHIVE_DIR, {
      archiveDirectory: join(resources, 'archives'), timeoutMs: force ? 120_000 : 10_000,
    })
  } catch (error) {
    if (force) throw error
    report(`Python is unavailable in this dev launch: ${error.message}. Run npm run dev:python to retry.`)
    await mkdir(resources, { recursive: true })
      .then(() => writeFile(failurePath, JSON.stringify({ identity, time: now() })))
      .catch(() => {})
    return
  }
  await rm(failurePath, { force: true }).catch(() => {})
}

export async function afterPythonRuntimePack(context) {
  const platform = context.electronPlatformName
  if (platform !== 'win32' && platform !== 'darwin') return
  const arch = ({ 1: 'x64', 3: 'arm64' })[context.arch]
  const resources = platform === 'darwin'
    ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : join(context.appOutDir, 'resources')
  await stagePythonRuntime(resources, `${platform}-${arch}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, resources] = process.argv.slice(2)
  const target = `${process.platform}-${process.arch}`
  if (command === '--dev' && !resources) {
    if (!process.env.SEP_PYTHON_DEV_RESOURCES) await prepareDevelopmentPythonRuntime(devResources, target)
  } else if (command === '--dev-prepare' && !resources) {
    if (!pythonRelease(target)) throw new Error(`Unsupported bundled Python target: ${target}`)
    await prepareDevelopmentPythonRuntime(devResources, target, { force: true })
  } else {
    if (!resources || process.argv.length !== 4 || !['--stage', '--smoke'].includes(command)) {
      throw new Error('Usage: node scripts/python-runtime-packaging.mjs --dev|--dev-prepare | --stage|--smoke <resources-directory>')
    }
    if (command === '--stage') await stagePythonRuntime(resolve(resources), target)
    else process.stdout.write(`Verified ${smokePythonRuntime(resolve(resources), target)}\n`)
  }
}
