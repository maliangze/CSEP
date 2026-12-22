import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { createRequire } from 'node:module'
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseCandidatePins, stageCandidateResources, verifyStandardProbePackage } from './package-native-chat-candidate.mjs'
import { prepareStandardWindowsScriptResources } from './prepare-windows-script-resources.mjs'

const root = resolve(import.meta.dirname, '..')
const stageKey = 'SEP_STANDARD_SCRIPT_STAGE'
const require = createRequire(import.meta.url)

export function stableBuildEnvironment(env, stage) {
  const buildEnv = { ...env }
  const excluded = new Set([stageKey, 'SEP_INTERNAL_NATIVE_CHAT_BUILD', 'SEP_NATIVE_CHAT_CANDIDATE_PINS',
    'SEP_NATIVE_CHAT_CANDIDATE_SCHEDULED_SMOKE', 'SEP_NATIVE_CHAT_SANDBOX', 'SEP_NATIVE_SCRIPT_DEV_RESOURCES',
    'SEP_WINDOWS_NATIVE_SCRIPT_TEST_RESOURCES', 'SEP_MAC_NATIVE_PYTHON_TEST_RESOURCES', 'SEP_INTERNAL_SCRIPT_JOBS'])
  for (const key of Object.keys(buildEnv)) if (excluded.has(key.toUpperCase())) delete buildEnv[key]
  if (stage !== undefined) buildEnv[stageKey] = stage
  return buildEnv
}

async function standardPackInput(context, env) {
  const stage = env[stageKey]
  if (stage === undefined || context.electronPlatformName !== 'win32') return undefined
  if (context.arch !== 1 || !isAbsolute(stage) || await realpath(stage) !== stage) throw new Error('Expected Windows x64 and an absolute, canonical script staging path.')
  const file = join(stage, 'native-chat-sandbox.images.json')
  const info = await lstat(file)
  if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024) throw new Error('Invalid Windows script manifest file.')
  const pins = parseCandidatePins(JSON.parse(await readFile(file, 'utf8')))
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  return { source: join(stage, 'native-chat-sandbox'), resources: join(await realpath(context.appOutDir), 'resources'), pins, pkg }
}

export async function afterStandardScriptPack(context, env = process.env) {
  const input = await standardPackInput(context, env)
  if (!input) return
  const { source, resources, pins, pkg } = input
  // Copy after all other afterPack resource transforms, then verify the exact bytes
  // that the main bundle pins. The afterSign hook repeats this check for signed builds.
  await stageCandidateResources(source, join(resources, 'native-chat-sandbox'), pins)
  const verified = await verifyStandardProbePackage(resources, pins, pkg)
  console.log(`Verified ${verified} pinned Windows script resources in the standard package.`)
}

export async function verifyStandardScriptPack(context, env = process.env) {
  const input = await standardPackInput(context, env)
  if (input) await verifyStandardProbePackage(input.resources, input.pins, input.pkg)
}

export function stableBuildTarget(mode, args, platform = process.platform, arch = process.arch) {
  const windows = platform === 'win32' && arch === 'x64'
  const mac = platform === 'darwin' && ['x64', 'arm64'].includes(arch)
  const target = windows ? 'win' : mac ? 'mac' : undefined
  if (!target || (mode !== 'native' && mode !== target)) throw new Error('Build on Windows x64 or macOS arm64/x64 for the matching target.')
  const switches = args.filter(arg => /^--?(?:mac|win|windows|macos|linux|platform|[mwl]+)(?:=|$)/i.test(arg))
  if (switches.length !== (mode === 'native' ? 0 : 1) || switches.some(arg => arg !== `--${target}`)) {
    throw new Error('Cross-platform packaging is not supported by the native script build.')
  }
  return target
}

export async function releaseDigest(file) {
  const stat = await lstat(file)
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size) throw new Error('Expected a regular release file.')
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  return digest.digest('hex')
}

export async function checkWindowsInstall(app, pkg, receipt) {
  if (!isAbsolute(app) || await realpath(app) !== app || receipt.version !== pkg.version || receipt.pins?.version !== 3) {
    throw new Error('Windows installation or release receipt does not match this build.')
  }
  const resources = join(app, 'resources')
  if (await releaseDigest(join(app, `${pkg.build.productName}.exe`)) !== receipt.executable ||
      await releaseDigest(join(resources, 'app.asar')) !== receipt.asar) throw new Error('Installed application digest mismatch.')
  const pins = parseCandidatePins(receipt.pins)
  await verifyStandardProbePackage(resources, pins, pkg)
  return { resourcesPath: resources, imagePins: pins }
}

// The receipt is CI evidence, not a manifest trusted by the installed application.
async function recordWindowsBuild(stage, output) {
  if (!isAbsolute(output)) throw new Error('Expected an absolute receipt path.')
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const dist = join(root, 'dist/local/stable')
  const app = await realpath(join(dist, 'win-unpacked'))
  const receipt = {
    version: pkg.version,
    installer: await releaseDigest(join(dist, `SEP-Client-${pkg.version}-win-x64.exe`)),
    executable: await releaseDigest(join(app, `${pkg.build.productName}.exe`)),
    asar: await releaseDigest(join(app, 'resources/app.asar')),
    pins: parseCandidatePins(JSON.parse(await readFile(join(stage, 'native-chat-sandbox.images.json'), 'utf8'))),
  }
  await checkWindowsInstall(app, pkg, receipt)
  await writeFile(output, JSON.stringify(receipt), { flag: 'wx' })
}

async function buildStable(mode, args) {
  const windows = stableBuildTarget(mode, args) === 'win'
  const temporary = windows ? await realpath(tmpdir()) : undefined
  const buildRoot = temporary ? await mkdtemp(join(temporary, 'csep-stable-script-')) : undefined
  const stage = buildRoot ? join(buildRoot, 'images') : undefined
  const buildEnv = stableBuildEnvironment(process.env, stage)
  try {
    if (stage) await prepareStandardWindowsScriptResources(stage, process.env.SEP_WINDOWS_SCRIPT_ARCHIVE_DIR)
    const electronVite = join(dirname(require.resolve('electron-vite/package.json')), 'bin/electron-vite.js')
    const electronBuilder = join(dirname(require.resolve('electron-builder/package.json')), 'cli.js')
    const options = { cwd: root, env: buildEnv, stdio: 'inherit', windowsHide: true }
    execFileSync(process.execPath, [electronVite, 'build'], options)
    execFileSync(process.execPath, [electronBuilder, ...args], options)
    if (mode === 'win' && process.env.SEP_WINDOWS_BUILD_RECEIPT) {
      await recordWindowsBuild(stage, process.env.SEP_WINDOWS_BUILD_RECEIPT)
    }
  } finally {
    if (buildRoot && await realpath(buildRoot) === buildRoot && dirname(buildRoot) === temporary) {
      await rm(buildRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
    }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [mode, ...args] = process.argv.slice(2)
    if (!args.length) throw new Error('Usage: node scripts/stable-native-script-build.mjs <native|win|mac> <electron-builder options>')
    await buildStable(mode, args)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
