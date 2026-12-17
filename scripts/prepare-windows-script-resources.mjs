import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { unzipSync } from 'fflate'
import { verifyCandidateResources } from './package-native-chat-candidate.mjs'

const root = resolve(import.meta.dirname, '..')
const python = {
  name: 'python-3.14.0-embed-amd64.zip',
  url: 'https://www.python.org/ftp/python/3.14.0/python-3.14.0-embed-amd64.zip',
  // SHA-256 from the official archive's published .sigstore bundle.
  sha256: '8d4d3590c10449d78aa4375f534e6d5f3027d67fdc362dd1a882279db6f90fdf',
}
const extension = {
  name: 'xxhash-3.6.0-cp314-cp314-win_amd64.whl',
  url: 'https://files.pythonhosted.org/packages/02/5d/a19552fbc6ad4cb54ff953c3908bbc095f4a921bc569433d791f755186f1/xxhash-3.6.0-cp314-cp314-win_amd64.whl',
  sha256: '39be8e4e142550ef69629c9cd71b88c90e9a5db703fecbcf265546d9536ca4ad',
}
const wheelFiles = [
  'xxhash/__init__.py', 'xxhash/__init__.pyi', 'xxhash/_xxhash.cp314-win_amd64.pyd', 'xxhash/py.typed', 'xxhash/version.py',
  ...['licenses/LICENSE', 'METADATA', 'WHEEL', 'top_level.txt', 'RECORD'].map(path => `xxhash-3.6.0.dist-info/${path}`),
]
const archiveLimit = 32 * 1024 * 1024
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function unpackLockedArchive(path, lock) {
  let bytes
  if (path === undefined) {
    const response = await fetch(lock.url, { signal: AbortSignal.timeout(120_000) })
    if (!response.ok || !response.body) throw new Error(`Cannot download ${lock.name}: HTTP ${response.status}`)
    const chunks = []
    let length = 0
    for await (const chunk of response.body) {
      length += chunk.length
      if (length > archiveLimit) throw new Error(`Archive exceeds size limit: ${lock.name}`)
      chunks.push(chunk)
    }
    bytes = Buffer.concat(chunks, length)
  } else {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > archiveLimit) throw new Error(`Invalid archive: ${lock.name}`)
    bytes = await readFile(path)
  }
  if (bytes.length > archiveLimit || sha256(bytes) !== lock.sha256) throw new Error(`Archive SHA-256 mismatch: ${lock.name}`)
  return unzipSync(bytes)
}

export async function prepareWindowsScriptResources(output, pythonArchive, wheelArchive) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Resource preparation requires Windows x64.')
  if (![output, ...[pythonArchive, wheelArchive].filter(path => path !== undefined)].every(isAbsolute)) {
    throw new Error('Specify absolute input and new output paths.')
  }
  output = resolve(output)
  const parent = dirname(output)
  if (await realpath(parent) !== parent) throw new Error('Resource output parent must not be an alias.')
  const rel = relative(await realpath(root), output)
  if (rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) {
    throw new Error('Resource output must be outside the repository.')
  }
  const distribution = await unpackLockedArchive(pythonArchive, python)
  if (!Object.keys(distribution).every(name => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) ||
      !['python.exe', 'python314.dll', 'python314.zip', 'python314._pth', 'LICENSE.txt'].every(name => Object.hasOwn(distribution, name))) {
    throw new Error('Unexpected layout of the embedded Python archive.')
  }
  const wheel = wheelArchive === undefined ? undefined : await unpackLockedArchive(wheelArchive, extension)
  if (wheel && (Object.keys(wheel).length !== wheelFiles.length || !wheelFiles.every(name => Object.hasOwn(wheel, name)))) {
    throw new Error('Unexpected layout of the validation extension wheel.')
  }
  const systemRoot = process.env.SystemRoot
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error('Windows SystemRoot is required.')
  const config = Buffer.from(distribution['python314._pth']).toString('ascii').trimEnd()
  const activePaths = config.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  if (activePaths.join('\n') !== 'python314.zip\n.') throw new Error('Unexpected embedded Python import paths.')

  await mkdir(output)
  const resources = join(output, 'native-chat-sandbox')
  await mkdir(resources)
  execFileSync(join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-File', join(root, 'scripts/build-windows-script-broker.ps1'), '-OutputDirectory', resources,
  ], { stdio: 'inherit', windowsHide: true,
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath')) })
  const broker = 'csep-script-broker.exe'
  const files = { [broker]: sha256(await readFile(join(resources, broker))) }
  async function stage(name, data) {
    const target = join(resources, name)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, data, { flag: 'wx' })
    files[name] = sha256(data)
  }
  for (const name of Object.keys(distribution).sort()) {
    await stage(`python/${name}`, wheel && name === 'python314._pth'
      ? `${config}\r\nvendor\r\n` : distribution[name])
  }
  if (wheel) {
    for (const name of wheelFiles) await stage(`python/vendor/${name}`, wheel[name])
  }
  const pins = { version: 3, files }
  const verified = await verifyCandidateResources(resources, pins)
  const manifest = join(output, 'native-chat-sandbox.images.json')
  await writeFile(manifest, `${JSON.stringify(pins, null, 2)}\n`, { flag: 'wx' })
  return { resources, manifest, verified }
}

export async function prepareStandardWindowsScriptResources(output, archiveDirectory) {
  if (archiveDirectory !== undefined && !isAbsolute(archiveDirectory)) throw new Error('SEP_WINDOWS_SCRIPT_ARCHIVE_DIR must be absolute.')
  // The validation wheel is only included in probes, not in the release runtime.
  return prepareWindowsScriptResources(output, archiveDirectory === undefined ? undefined : join(archiveDirectory, python.name))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [output, pythonArchive, wheelArchive, ...extra] = process.argv.slice(2)
    if (!output || !pythonArchive || extra.length) {
      throw new Error('Usage: node scripts/prepare-windows-script-resources.mjs <new-output> <python-archive> [validation-wheel]\n' +
        `Python: ${python.url}\nOptional validation wheel: ${extension.url}`)
    }
    console.log(JSON.stringify(await prepareWindowsScriptResources(output, pythonArchive, wheelArchive)))
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
