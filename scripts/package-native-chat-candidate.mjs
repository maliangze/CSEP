import { constants, createReadStream, realpathSync } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, realpath, symlink, unlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import internalIdentity from '../electron/bootstrap/native-candidate-identity.json' with { type: 'json' }

const root = resolve(import.meta.dirname, '..')
const resourceName = 'native-chat-sandbox'
const blockedIdentity = {
  name: 'csep-native-chat-candidate',
  productName: 'CSEP Native Chat Candidate',
  appId: 'cn.longdao.longsilicon.native-chat-candidate',
}
export const blockedEntry = 'out/candidate-build-only.cjs'
export const blockedSource = "throw new Error('This CSEP packaging candidate is not runnable.');\n"
export const internalEntry = 'out/candidate-internal.mjs'
export const internalSource = `import { app } from 'electron';
if (process.platform !== 'win32' || !app.isPackaged || app.getName() !== ${JSON.stringify(internalIdentity.productName)}) {
  throw new Error('Invalid internal candidate application identity.');
}
process.env.SEP_NATIVE_CHAT_SANDBOX = '1';
await import('./main/index.js');
`
const scheduledSmokeMain = 'out/main/native-scheduled-smoke.js'
export const scheduledSmokeSource = internalSource.replace("import('./main/index.js')", "import('./main/native-scheduled-smoke.js')")
const requiredFiles = ['csep-script-broker.exe', 'python/python.exe', 'python/LICENSE.txt']
const maxEntries = 128
const maxFileBytes = 32 * 1024 * 1024
const maxTotalBytes = 64 * 1024 * 1024

function validPart(part) {
  return /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part) && !part.endsWith('.') &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
}

export function parseCandidatePins(value) {
  if (![1, 2, 3].includes(value?.version) || Object.keys(value).length !== 2 || !value.files || typeof value.files !== 'object' || Array.isArray(value.files)) {
    throw new Error('Invalid native candidate pin manifest.')
  }
  const entries = Object.entries(value.files)
  const folded = new Set()
  if (entries.length > maxEntries || !requiredFiles.every(name => Object.hasOwn(value.files, name))) throw new Error('Missing or excessive native candidate pins.')
  for (const [name, hash] of entries) {
    const parts = name.split('/')
    if (parts.length > 8 || !parts.every(validPart) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) || folded.has(name.toLowerCase())) {
      throw new Error('Invalid native candidate pin entry.')
    }
    folded.add(name.toLowerCase())
  }
  return { version: value.version, files: Object.fromEntries(entries) }
}

async function regularPath(path, directory) {
  const stat = await lstat(path)
  if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile()) || await realpath(path) !== path) {
    throw new Error('Native candidate paths must be regular files and directories, not links or aliases.')
  }
  if (!directory && stat.nlink !== 1) throw new Error('Native candidate files must not be hard-linked.')
  return stat
}

export async function verifyCandidateResources(directory, pins) {
  const files = parseCandidatePins(pins).files
  directory = resolve(directory)
  let entries = 0, total = 0, verified = 0
  async function walk(path, prefix, depth) {
    await regularPath(path, true)
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (++entries > maxEntries || depth > 8 || !validPart(entry.name)) throw new Error('Native candidate resource tree exceeds its limits.')
      const full = join(path, entry.name)
      const key = prefix + entry.name
      if (entry.isDirectory()) {
        if (!Object.keys(files).some(name => name.startsWith(`${key}/`))) throw new Error(`Unexpected native candidate directory: ${key}`)
        await walk(full, `${key}/`, depth + 1)
      } else {
        const stat = await regularPath(full, false)
        if (!Object.hasOwn(files, key)) throw new Error(`Unexpected native candidate resource: ${key}`)
        if (stat.size > maxFileBytes || (total += stat.size) > maxTotalBytes) throw new Error('Native candidate resource bytes exceed their limits.')
        const digest = createHash('sha256')
        let read = 0
        for await (const chunk of createReadStream(full)) {
          if ((read += chunk.length) > stat.size) throw new Error(`Native candidate resource changed during read: ${key}`)
          digest.update(chunk)
        }
        if (read !== stat.size || digest.digest('hex') !== files[key]) throw new Error(`Native candidate resource hash mismatch: ${key}`)
        verified++
      }
    }
  }
  await walk(directory, '', 1)
  if (verified !== Object.keys(files).length) throw new Error('Native candidate resource is missing.')
  return verified
}

export async function stageCandidateResources(source, destination, pins) {
  const expected = parseCandidatePins(pins)
  await verifyCandidateResources(source, expected)
  await regularPath(dirname(destination), true)
  await mkdir(destination)
  for (const name of Object.keys(expected.files)) {
    const target = join(destination, name)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(join(source, name), target, constants.COPYFILE_EXCL)
  }
  return verifyCandidateResources(destination, expected)
}

export function candidatePackConfig(base, outputDirectory, afterPack, internalStartup = false) {
  const build = structuredClone(base)
  const { name, productName, appId } = internalStartup ? internalIdentity : blockedIdentity
  return {
    ...build,
    appId,
    productName,
    protocols: [],
    publish: null,
    extraMetadata: { ...build.extraMetadata, name, productName,
      main: internalStartup ? internalEntry : blockedEntry },
    directories: { ...build.directories, output: outputDirectory },
    files: ['package.json', 'out/**/*', '!out/**/*.map'],
    win: { icon: build.win.icon, target: ['dir'], signAndEditExecutable: false },
    npmRebuild: false,
    forceCodeSigning: false,
    afterPack,
    afterSign: undefined,
  }
}

export function standardProbePackConfig(base, outputDirectory, afterPack) {
  const build = structuredClone(base)
  return {
    ...build,
    publish: null,
    directories: { ...build.directories, output: outputDirectory },
    win: { icon: build.win.icon, target: ['dir'], signAndEditExecutable: false },
    npmRebuild: false,
    forceCodeSigning: false,
    afterPack,
    afterSign: undefined,
  }
}

function within(parent, path) {
  const rel = relative(parent, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

export async function candidateBuilderProject(output, alias) {
  if (alias === undefined) return join(output, 'builder-project')
  if (!isAbsolute(alias) || !/^[\x20-\x7e]+$/.test(alias) || await realpath(alias) !== await realpath(output)) {
    throw new Error('Candidate builder alias must be an absolute ASCII path to the same output directory.')
  }
  return join(alias, 'builder-project')
}

async function packageCandidate(input, manifest, output, mode) {
  const standardProbe = mode === '--standard-probe'
  const scheduledSmoke = mode === '--internal-scheduled-smoke'
  const internalStartup = mode === '--internal-startup' || scheduledSmoke
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Native chat candidate packaging requires Windows x64.')
  if (![input, manifest, output].every(isAbsolute)) throw new Error('Specify absolute resource, manifest and new output paths.')
  input = resolve(input)
  manifest = resolve(manifest)
  output = resolve(output)
  if (within(root, output) || within(input, output)) throw new Error('Candidate output must be outside the repository and resource input.')
  await regularPath(dirname(output), true)
  await regularPath(manifest, false)
  const pins = parseCandidatePins(JSON.parse(await readFile(manifest, 'utf8')))
  await verifyCandidateResources(input, pins)
  const standardResources = process.env.SEP_NATIVE_CHAT_CANDIDATE_APP_RESOURCES ?? join(root, 'resources')
  if (!isAbsolute(standardResources)) throw new Error('Specify an absolute standard application resource path.')
  await regularPath(resolve(standardResources), true)
  if (within(standardResources, output)) throw new Error('Candidate output must be outside the standard resources.')
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const metadataInput = { ...pkg }
  const base = metadataInput.build
  delete metadataInput.build
  delete metadataInput.scripts
  await mkdir(output)
  const pinsPath = join(output, 'native-chat-sandbox.images.json')
  await writeFile(pinsPath, JSON.stringify(pins), { flag: 'wx' })
  const packProject = join(output, 'builder-project')
  const projectDir = await candidateBuilderProject(output, process.env.SEP_NATIVE_CHAT_CANDIDATE_BUILDER_ALIAS)
  await mkdir(packProject)
  const bundle = join(packProject, 'out')
  const dist = join(output, 'package')
  process.chdir(root)
  const require = createRequire(import.meta.url)
  const configFile = join(output, 'electron.vite.config.mjs')
  // electron-vite writes its bundled ESM config under the supplied root.
  const moduleLink = join(output, 'node_modules')
  await symlink(join(root, 'node_modules'), moduleLink, 'junction')
  try {
    await require('esbuild').build({
      entryPoints: [join(root, 'electron.vite.config.ts')], outfile: join(output, 'repo-config.mjs'),
      bundle: true, format: 'esm', platform: 'node', packages: 'external',
      define: {
        __dirname: JSON.stringify(root),
        'process.env.SEP_INTERNAL_NATIVE_CHAT_BUILD': standardProbe ? 'undefined' : '"1"',
        'process.env.SEP_STANDARD_SCRIPT_STAGE': 'undefined',
        'process.env.SEP_NATIVE_CHAT_CANDIDATE_PINS': standardProbe ? 'undefined' : JSON.stringify(pinsPath),
        'process.env.SEP_NATIVE_CHAT_CANDIDATE_SCHEDULED_SMOKE': scheduledSmoke ? '"1"' : 'undefined',
      },
    })
    await writeFile(configFile, `import config from './repo-config.mjs';\n` +
      (standardProbe ? `config.main.define.__SEP_STANDARD_SCRIPT_IMAGES__ = ${JSON.stringify(JSON.stringify(pins))};\n` : '') +
      // The packaged-runtime probe locates this chunk by name. A shared chunk can contain the worker
      // even when Rollup picks a different name; preserve the actual worker chunk's name here.
      `config.main.build.rollupOptions.output = { ...config.main.build.rollupOptions.output,\n` +
      String.raw`  chunkFileNames: chunk => chunk.moduleIds.some(id => id.replaceAll('\\', '/').endsWith('/electron/pi/sdk/pi-task-worker.ts'))` +
      ` ? 'chunks/pi-task-worker-[hash].js' : 'chunks/[name]-[hash].js' };\n` +
      `config.renderer.cacheDir = ${JSON.stringify(join(output, 'vite-cache'))};\nexport default config;\n`, { flag: 'wx' })
    const electronVite = await import('electron-vite')
    await electronVite.build({ root: output, configFile, build: { outDir: bundle }, logLevel: 'warn' })
  } finally {
    await unlink(moduleLink)
  }
  const entry = internalStartup ? internalEntry : blockedEntry
  if (!standardProbe) await writeFile(join(packProject, entry), scheduledSmoke ? scheduledSmokeSource : internalStartup ? internalSource : blockedSource, { flag: 'wx' })
  const baseHook = (await import(pathToFileURL(join(root, base.afterPack)).href)).default
  const { build, Platform, Arch } = await import('electron-builder')
  const afterPack = async context => {
    if (context.electronPlatformName !== 'win32') throw new Error('Unexpected candidate packaging platform.')
    await baseHook(context, {})
    // afterPack avoids electron-builder's extraResources EXE signing transformer.
    await stageCandidateResources(input, join(context.appOutDir, 'resources', resourceName), pins)
  }
  const config = standardProbe ? standardProbePackConfig(base, dist, afterPack) : candidatePackConfig(base, dist, afterPack, internalStartup)
  config.beforePack = join(root, base.beforePack)
  config.win.icon = join(root, base.win.icon)
  config.electronDist = join(dirname(require.resolve('electron/package.json')), 'dist')
  const projectResources = join(packProject, 'resources')
  const projectModules = join(packProject, 'node_modules')
  await writeFile(join(packProject, 'package.json'), JSON.stringify(metadataInput), { flag: 'wx' })
  await symlink(standardResources, projectResources, 'junction')
  try {
    await symlink(join(root, 'node_modules'), projectModules, 'junction')
    try {
      await build({ targets: Platform.WINDOWS.createTarget(['dir'], Arch.x64), config, publish: 'never', projectDir })
    } finally {
      await unlink(projectModules)
    }
  } finally {
    await unlink(projectResources)
  }
  const resources = join(dist, 'win-unpacked', 'resources')
  const verified = standardProbe ? await verifyStandardProbePackage(resources, pins, pkg)
    : await verifyCandidatePackage(resources, pins, pkg.main, internalStartup, scheduledSmoke)
  const receipt = {
    kind: standardProbe ? 'unsigned-standard-entry-probe' : scheduledSmoke ? 'unsigned-internal-scheduled-smoke' : internalStartup ? 'unsigned-internal-unpacked' : 'unsigned-unpacked',
    runnable: standardProbe || internalStartup, verified,
    ...(standardProbe ? { identity: { name: pkg.name, productName: base.productName, appId: base.appId }, releaseEligible: false }
      : internalStartup ? { identity: internalIdentity } : {}),
  }
  await writeFile(join(output, 'candidate-receipt.json'), `${JSON.stringify(receipt)}\n`, { flag: 'wx' })
  console.log(`Verified ${verified} native resources in the ${standardProbe ? 'standard-entry probe' : 'unpacked Windows candidate'}.`)
}

export async function verifyStandardProbePackage(resources, pins, pkg) {
  const { extractFile, listPackage } = await import('@electron/asar')
  const verified = await verifyCandidateResources(join(resources, resourceName), pins)
  const asar = join(resources, 'app.asar')
  const metadata = JSON.parse(extractFile(asar, 'package.json').toString())
  const productName = pkg.build.productName
  if (metadata.main !== pkg.main || metadata.name !== pkg.name ||
      (metadata.productName !== undefined && metadata.productName !== productName)) {
    throw new Error('Standard probe must preserve the application identity and main entry.')
  }
  // electron-builder uses build.productName for the executable, not necessarily ASAR metadata.
  await regularPath(join(dirname(resources), `${productName}.exe`), false)
  const entries = listPackage(asar)
  if ([internalEntry, blockedEntry, scheduledSmokeMain].some(entry => entries.includes(sep + resolveAsarEntry(entry)))) {
    throw new Error('Standard probe contains a candidate startup entry.')
  }
  const main = extractFile(asar, resolveAsarEntry(pkg.main)).toString()
  if ([internalIdentity.profileDirectory, internalIdentity.appId].some(marker => main.includes(marker))) {
    throw new Error('Standard probe must not configure the candidate profile or app ID.')
  }
  if (!Object.entries(pins.files).every(([name, hash]) => main.includes(`"${name}": "${hash}"`))) {
    throw new Error('Standard probe is missing its embedded native resource pins.')
  }
  return verified
}

export async function verifyCandidatePackage(resources, pins, mainEntry, internalStartup = false, scheduledSmoke = false) {
  const { extractFile, listPackage } = await import('@electron/asar')
  const verified = await verifyCandidateResources(join(resources, resourceName), pins)
  const asar = join(resources, 'app.asar')
  const metadata = JSON.parse(extractFile(asar, 'package.json').toString())
  const expectedEntry = internalStartup ? internalEntry : blockedEntry
  const { name, productName } = internalStartup ? internalIdentity : blockedIdentity
  const expectedSource = scheduledSmoke ? scheduledSmokeSource : internalStartup ? internalSource : blockedSource
  if (metadata.main !== expectedEntry || extractFile(asar, resolveAsarEntry(expectedEntry)).toString() !== expectedSource) {
    throw new Error('Packaged candidate must not start the production entry point directly or use an unexpected startup entry.')
  }
  if (metadata.name !== name || metadata.productName !== productName) {
    throw new Error('Packaged candidate is missing its independent application identity.')
  }
  const main = extractFile(asar, resolveAsarEntry(mainEntry)).toString()
  if (!main.includes('SEP_NATIVE_CHAT_SANDBOX') || !Object.entries(pins.files).every(([name, hash]) => main.includes(`"${name}": "${hash}"`))) {
    throw new Error('Packaged main process is missing the native candidate pins.')
  }
  if (internalStartup && (!main.includes(internalIdentity.profileDirectory) || !main.includes(internalIdentity.appId))) {
    throw new Error('Packaged main process is missing the candidate profile or app ID.')
  }
  const hasSmoke = listPackage(asar).includes(sep + resolveAsarEntry(scheduledSmokeMain))
  if (hasSmoke !== scheduledSmoke) throw new Error('Packaged scheduled smoke entry does not match the build mode.')
  if (hasSmoke) {
    const smoke = extractFile(asar, resolveAsarEntry(scheduledSmokeMain)).toString()
    if (!Object.entries(pins.files).every(([name, hash]) => smoke.includes(`"${name}": "${hash}"`))) {
      throw new Error('Packaged scheduled smoke entry is missing the native candidate pins.')
    }
  }
  return verified
}

function resolveAsarEntry(name) {
  return name.split('/').join(sep)
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const [input, manifest, output, mode, ...extra] = process.argv.slice(2)
    if (!input || !manifest || !output || extra.length || (mode !== undefined && !['--internal-startup', '--internal-scheduled-smoke', '--standard-probe'].includes(mode))) {
      throw new Error('Usage: node scripts/package-native-chat-candidate.mjs <resources> <pins.json> <new-output> [--internal-startup|--internal-scheduled-smoke|--standard-probe]')
    }
    await packageCandidate(input, manifest, output, mode)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
