import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { finished } from 'node:stream/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  blockedEntry, blockedSource, candidateBuilderProject, candidatePackConfig, parseCandidatePins, stageCandidateResources,
  internalEntry, internalSource, scheduledSmokeSource, verifyCandidatePackage, verifyCandidateResources,
  standardProbePackConfig, verifyStandardProbePackage,
} from './native-chat-candidate.mjs'
import { prepareWindowsScriptResources } from './prepare-windows-script-resources.mjs'

const files = {
  'csep-script-broker.exe': 'synthetic broker',
  'python/python.exe': 'synthetic interpreter',
  'python/LICENSE.txt': 'synthetic license',
}
const pins = { version: 1, files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [
  name, createHash('sha256').update(bytes).digest('hex'),
])) }

test('candidate CLI reports invalid arguments with a failure status', async () => {
  const cli = fileURLToPath(new URL('./package-native-chat-candidate.mjs', import.meta.url))
  await assert.rejects(promisify(execFile)(process.execPath, [cli]), { code: 1, stderr: /Usage: node scripts\/package-native-chat-candidate\.mjs/ })
})

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'csep-native-candidate-test-'))
  t.after(() => rm(root, { recursive: true }))
  const source = join(root, 'source')
  for (const [name, bytes] of Object.entries(files)) {
    const path = join(source, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, bytes)
  }
  return { root, source, destination: join(root, 'destination') }
}

test('validates and copies the exact pinned tree, without replacing an existing destination', async t => {
  const { source, destination } = await fixture(t)
  assert.equal(await stageCandidateResources(source, destination, pins), 3)
  await assert.rejects(stageCandidateResources(source, destination, pins), { code: 'EEXIST' })
  assert.equal(await verifyCandidateResources(destination, pins), 3)
})

test('rejects missing, unexpected or modified resources before staging', async t => {
  for (const [kind, alter, message] of [
    ['missing', root => rm(join(root, 'python/LICENSE.txt')), /resource is missing/],
    ['unexpected', root => writeFile(join(root, 'extra.txt'), 'extra'), /Unexpected native candidate/],
    ['modified', root => writeFile(join(root, 'python/python.exe'), 'modified interpreter'), /hash mismatch/],
  ]) {
    await t.test(kind, async t => {
      const { source, destination } = await fixture(t)
      await alter(source)
      await assert.rejects(stageCandidateResources(source, destination, pins), message)
      await assert.rejects(readFile(destination), { code: 'ENOENT' })
    })
  }
})

test('source preparation rejects missing or unpinned archives before creating output', { skip: process.platform !== 'win32' || process.arch !== 'x64' }, async t => {
  const { root, destination } = await fixture(t)
  const archive = join(root, 'python-3.14.0-embed-amd64.zip')
  await assert.rejects(prepareWindowsScriptResources(destination, archive), { code: 'ENOENT' })
  await writeFile(archive, 'not the official archive')
  await assert.rejects(prepareWindowsScriptResources(destination, archive), /Archive SHA-256 mismatch/)
  await assert.rejects(prepareWindowsScriptResources(destination, 'relative.zip'), /absolute input/)
  await assert.rejects(readFile(destination), { code: 'ENOENT' })
})

test('rejects directory junctions even when their target contains the correct bytes', async t => {
  const { root, source } = await fixture(t)
  const alias = join(root, 'alias')
  await symlink(source, alias, 'junction')
  await assert.rejects(verifyCandidateResources(alias, pins), /not links or aliases/)
})

test('rejects hard-linked resource files in line with the runtime verifier', async t => {
  const { root, source } = await fixture(t)
  await link(join(source, 'python/LICENSE.txt'), join(root, 'shared.txt'))
  await assert.rejects(verifyCandidateResources(source, pins), /must not be hard-linked/)
})

test('rejects manifest traversal, ambiguous names, and case collisions', () => {
  for (const name of ['../outside', 'python//extra', 'python\\extra', 'python/extra:stream', 'python/NUL.txt', 'python/file.', 'python/PYTHON.exe']) {
    assert.throws(() => parseCandidatePins({ ...pins, files: { ...pins.files, [name]: '0'.repeat(64) } }), /Invalid native candidate pin entry/)
  }
  assert.throws(() => parseCandidatePins({ ...pins, files: { 'python/python.exe': '0'.repeat(64) } }), /Missing/)
})

test('candidate packaging keeps the standard configuration and its startup entry separate', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const original = structuredClone(pkg.build)
  const hook = () => {}
  const config = candidatePackConfig(pkg.build, 'package', hook)
  assert.deepEqual(pkg.build, original)
  assert.notEqual(config.appId, original.appId)
  assert.notEqual(config.extraMetadata.name, pkg.name)
  assert.notEqual(config.extraMetadata.productName, original.productName)
  assert.equal(config.extraMetadata.productName, config.productName)
  assert.notEqual(config.extraMetadata.main, pkg.main)
  assert.deepEqual(config.protocols, [])
  assert.deepEqual(config.files, ['package.json', ...pkg.build.files])
  assert.deepEqual(candidatePackConfig(pkg.build, 'package', hook, true).files, config.files)
  for (const name of ['call-bind-apply-helpers', 'es-abstract-get', 'micromark-extension-cjk-friendly-util', 'micromark-util-subtokenize']) {
    const path = 'node_modules/' + name
    assert.ok(config.files.some(rule => rule.from === path && rule.to === path), path)
  }
  assert.deepEqual(candidatePackConfig({ win: {} }, 'package').files, ['package.json', 'out/**/*', '!out/**/*.map'])
  assert.deepEqual(config.win.target, ['dir'])
  assert.deepEqual(config.extraResources, original.extraResources)
  assert.equal(config.win.signAndEditExecutable, false)
  assert.equal(config.forceCodeSigning, false)
  assert.equal(config.publish, null)
  assert.equal(config.afterSign, undefined)
  assert.equal(config.afterPack, hook)
})

test('builder alias cannot redirect the packager into a different directory', async t => {
  const { root, source } = await fixture(t)
  const alias = join(root, 'builder-path')
  await symlink(source, alias, 'junction')
  assert.equal(await candidateBuilderProject(source), join(source, 'builder-project'))
  await assert.rejects(candidateBuilderProject(source, 'relative-alias'), /absolute ASCII/)
  await assert.rejects(candidateBuilderProject(source, join(root, '\u4e2d')), /absolute ASCII/)
  if (/^[\x20-\x7e]+$/.test(root)) {
    assert.equal(await candidateBuilderProject(source, alias), join(alias, 'builder-project'))
    await assert.rejects(candidateBuilderProject(source, root), /same output directory/)
  }
})

test('standard probe keeps the release identity and protocols without installing or publishing', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const original = structuredClone(pkg.build)
  const hook = () => {}
  const config = standardProbePackConfig(pkg.build, 'isolated-output', hook)
  assert.deepEqual(pkg.build, original)
  for (const key of ['appId', 'productName', 'protocols', 'files', 'extraMetadata']) {
    assert.deepEqual(config[key], original[key])
  }
  assert.equal(config.publish, null)
  assert.deepEqual(config.win.target, ['dir'])
  assert.equal(config.afterPack, hook)
  assert.equal(config.afterSign, undefined)
})

test('standard probe verification requires the normal entry and exact native resource pins', async t => {
  const { createPackage } = await import('@electron/asar')
  const pkg = { name: 'longsilicon', main: 'out/main/index.js', build: { productName: 'CSEP' } }
  const main = `const images = ${JSON.stringify(pins, null, 2)};\n`
  for (const [metadata, startup, message] of [
    [{}, null, undefined],
    [{ productName: undefined }, null, undefined],
    [{ productName: 'Other app' }, null, /preserve the application identity/],
    [{ main: internalEntry }, null, /preserve the application identity/],
    [{}, internalEntry, /contains a candidate startup entry/],
    [{}, 'missing-pins', /missing its embedded native resource pins/],
    [{}, 'missing-executable', { code: 'ENOENT' }],
  ]) {
    const { root, source, destination } = await fixture(t)
    const app = join(root, 'app')
    await mkdir(join(app, 'out/main'), { recursive: true })
    await mkdir(destination)
    await stageCandidateResources(source, join(destination, 'native-chat-sandbox'), pins)
    if (startup !== 'missing-executable') await writeFile(join(root, 'CSEP.exe'), 'synthetic Electron')
    await writeFile(join(app, 'package.json'), JSON.stringify({ name: pkg.name, main: pkg.main, productName: pkg.build.productName, ...metadata }))
    await writeFile(join(app, pkg.main), startup === 'missing-pins' ? 'const images = null;\n' : main)
    if (startup === internalEntry) await writeFile(join(app, internalEntry), internalSource)
    await finished(await createPackage(app, join(destination, 'app.asar')))
    if (message) await assert.rejects(verifyStandardProbePackage(destination, pins, pkg), message)
    else assert.equal(await verifyStandardProbePackage(destination, pins, pkg), 3)
  }
})

test('rejects a package with production startup, shared identity, or different embedded pins', async t => {
  const { createPackage } = await import('@electron/asar')
  const mainEntry = 'out/main/index.js'
  const candidateMetadata = candidatePackConfig({ win: {} }, 'package').extraMetadata
  const expectedHash = pins.files['python/LICENSE.txt']
  for (const [metadata, hash, message] of [
    [{ main: mainEntry }, expectedHash, /must not start the production entry/],
    [{ name: 'longsilicon' }, expectedHash, /missing its independent application identity/],
    [{ productName: undefined }, expectedHash, /missing its independent application identity/],
    [{}, 'a'.repeat(64), /missing the native candidate pins/],
  ]) {
    const { root, source, destination } = await fixture(t)
    const app = join(root, 'app')
    await mkdir(join(app, 'out/main'), { recursive: true })
    await mkdir(destination)
    await stageCandidateResources(source, join(destination, 'native-chat-sandbox'), pins)
    await writeFile(join(app, 'package.json'), JSON.stringify({ ...candidateMetadata, ...metadata }))
    await writeFile(join(app, blockedEntry), blockedSource)
    const wrongPins = { ...pins, files: { ...pins.files, 'python/LICENSE.txt': hash } }
    await writeFile(join(app, mainEntry), `const SEP_NATIVE_CHAT_SANDBOX = ${JSON.stringify(wrongPins, null, 2)};\n`)
    await finished(await createPackage(app, join(destination, 'app.asar')))
    await assert.rejects(verifyCandidatePackage(destination, pins, mainEntry), message)
  }
})

test('internal startup requires an exact wrapper, isolated profile and explicit packaging mode', async t => {
  const { createPackage } = await import('@electron/asar')
  const mainEntry = 'out/main/index.js'
  const config = candidatePackConfig({ win: {} }, 'package', undefined, true)
  const legacy = candidatePackConfig({ win: {} }, 'package')
  assert.notEqual(config.appId, legacy.appId)
  assert.notEqual(config.productName, legacy.productName)
  assert.notEqual(config.extraMetadata.name, legacy.extraMetadata.name)
  assert.equal(config.extraMetadata.main, internalEntry)
  assert.deepEqual(config.protocols, [])
  assert.equal(config.publish, null)
  const expectedProfile = 'CSEP-Native-Chat-Schedule-Candidate'
  for (const [entry, wrapper, profile, appId, error] of [
    [internalEntry, internalSource, expectedProfile, config.appId, null],
    [mainEntry, internalSource, expectedProfile, config.appId, /unexpected startup entry/],
    [internalEntry, 'module.exports = {};', expectedProfile, config.appId, /unexpected startup entry/],
    [internalEntry, internalSource, 'CSEP-Native-Chat-Candidate-v1', config.appId, /missing the candidate profile/],
    [internalEntry, internalSource, expectedProfile, legacy.appId, /missing the candidate profile or app ID/],
  ]) {
    const { root, source, destination } = await fixture(t)
    const app = join(root, 'app')
    await mkdir(join(app, 'out/main'), { recursive: true })
    await mkdir(destination)
    await stageCandidateResources(source, join(destination, 'native-chat-sandbox'), pins)
    await writeFile(join(app, 'package.json'), JSON.stringify({ ...config.extraMetadata, main: entry }))
    await writeFile(join(app, internalEntry), wrapper)
    await writeFile(join(app, mainEntry), `const SEP_NATIVE_CHAT_SANDBOX = ${JSON.stringify(pins, null, 2)};\nconst profile = '${profile}';\nconst appId = '${appId}';\n`)
    await finished(await createPackage(app, join(destination, 'app.asar')))
    if (error) await assert.rejects(verifyCandidatePackage(destination, pins, mainEntry, true), error)
    else assert.equal(await verifyCandidatePackage(destination, pins, mainEntry, true), 3)
    await assert.rejects(verifyCandidatePackage(destination, pins, mainEntry), /unexpected startup entry/)
  }
})

test('packaged scheduled fixture cannot be launched through a normal candidate entry', async t => {
  const { createPackage } = await import('@electron/asar')
  const { root, source, destination } = await fixture(t)
  const app = join(root, 'app')
  const mainEntry = 'out/main/index.js'
  const smokeEntry = 'out/main/native-scheduled-smoke.js'
  const config = candidatePackConfig({ win: {} }, 'package', undefined, true)
  await mkdir(join(app, 'out/main'), { recursive: true })
  await mkdir(destination)
  await stageCandidateResources(source, join(destination, 'native-chat-sandbox'), pins)
  await writeFile(join(app, 'package.json'), JSON.stringify(config.extraMetadata))
  const images = `const SEP_NATIVE_CHAT_SANDBOX = ${JSON.stringify(pins, null, 2)};\n`
  await writeFile(join(app, mainEntry), `${images}const profile = 'CSEP-Native-Chat-Schedule-Candidate';\nconst id = '${config.appId}';`)
  await writeFile(join(app, smokeEntry), images)
  const asar = join(destination, 'app.asar')
  await writeFile(join(app, internalEntry), internalSource)
  await finished(await createPackage(app, asar))
  await assert.rejects(verifyCandidatePackage(destination, pins, mainEntry, true), /smoke entry does not match/)
  for (const [code, expected] of [[images, true], ['const unpinned = {};', false]]) {
    const resources = join(root, expected ? 'pinned-smoke' : 'unpinned-smoke')
    await mkdir(resources)
    await stageCandidateResources(source, join(resources, 'native-chat-sandbox'), pins)
    await writeFile(join(app, internalEntry), scheduledSmokeSource)
    await writeFile(join(app, smokeEntry), code)
    await finished(await createPackage(app, join(resources, 'app.asar')))
    if (expected) assert.equal(await verifyCandidatePackage(resources, pins, mainEntry, true, true), 3)
    else await assert.rejects(verifyCandidatePackage(resources, pins, mainEntry, true, true), /smoke entry is missing.*pins/)
    await assert.rejects(verifyCandidatePackage(resources, pins, mainEntry, true), /unexpected startup entry/)
  }
})

test('Windows builder fixture exercises the afterPack copy and checks the final ASAR', {
  skip: process.platform !== 'win32' || process.arch !== 'x64' || process.env.CSEP_TEST_NATIVE_BUILDER !== '1',
}, async t => {
  const { root, source, destination } = await fixture(t)
  const app = join(root, 'project')
  const bundle = join(app, 'out')
  const mainEntry = 'out/main/index.js'
  await mkdir(app)
  await mkdir(join(bundle, 'main'), { recursive: true })
  await writeFile(join(app, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', main: mainEntry }))
  await writeFile(join(bundle, 'main/index.js'), `const SEP_NATIVE_CHAT_SANDBOX = ${JSON.stringify(pins, null, 2)};\n`)
  await writeFile(join(bundle, 'candidate-build-only.cjs'), blockedSource)
  await writeFile(join(bundle, 'main/index.js.map'), 'source map must not be packaged')
  const { Arch, build, Platform } = await import('electron-builder')
  const require = createRequire(import.meta.url)
  const config = candidatePackConfig({ win: {} }, destination, context =>
    stageCandidateResources(source, join(context.appOutDir, 'resources/native-chat-sandbox'), pins))
  config.electronDist = join(dirname(require.resolve('electron/package.json')), 'dist')
  config.electronVersion = require('electron/package.json').version
  await build({ projectDir: app, targets: Platform.WINDOWS.createTarget('dir', Arch.x64), config, publish: 'never' })
  const resources = join(destination, 'win-unpacked/resources')
  assert.equal(await verifyCandidatePackage(resources, pins, mainEntry), 3)
  const { listPackage } = await import('@electron/asar')
  assert.ok(!listPackage(join(resources, 'app.asar')).some(path => path.endsWith('.map')))
  await assert.rejects(verifyCandidatePackage(resources, { ...pins, files: { ...pins.files, 'python/LICENSE.txt': 'a'.repeat(64) } }, mainEntry), /hash mismatch/)
  assert.notEqual(blockedEntry, mainEntry)
})

test('packaged internal wrapper loads the main module before Electron ready', {
  skip: process.platform !== 'win32' || process.arch !== 'x64' || process.env.CSEP_TEST_NATIVE_DESKTOP !== '1',
}, async t => {
  const { root, source, destination } = await fixture(t)
  const projectDir = join(root, 'project')
  const mainEntry = 'out/main/index.js'
  const config = candidatePackConfig({ win: {} }, destination, context =>
    stageCandidateResources(source, join(context.appOutDir, 'resources/native-chat-sandbox'), pins), true)
  await mkdir(join(projectDir, 'out/main'), { recursive: true })
  await writeFile(join(projectDir, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module', version: '1.0.0', main: mainEntry }))
  await writeFile(join(projectDir, internalEntry), internalSource)
  await writeFile(join(projectDir, mainEntry), `import { app } from 'electron';
const SEP_NATIVE_CHAT_SANDBOX = ${JSON.stringify(pins, null, 2)};
const CSEP_PROFILE = 'CSEP-Native-Chat-Schedule-Candidate';
const CSEP_APP_ID = ${JSON.stringify(config.appId)};
if (app.isReady() || process.env.SEP_NATIVE_CHAT_SANDBOX !== '1') app.exit(19);
else app.whenReady().then(() => app.exit(0));
`)
  const { Arch, build, Platform } = await import('electron-builder')
  const require = createRequire(import.meta.url)
  config.electronDist = join(dirname(require.resolve('electron/package.json')), 'dist')
  config.electronVersion = require('electron/package.json').version
  await build({ projectDir, targets: Platform.WINDOWS.createTarget('dir', Arch.x64), config, publish: 'never' })
  const unpacked = join(destination, 'win-unpacked')
  assert.equal(await verifyCandidatePackage(join(unpacked, 'resources'), pins, mainEntry, true), 3)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.SEP_NATIVE_CHAT_SANDBOX
  const profile = join(root, 'electron-profile')
  const log = join(root, 'electron.log')
  await mkdir(profile)
  try {
    await promisify(execFile)(join(unpacked, `${config.productName}.exe`), [
      `--user-data-dir=${profile}`, '--enable-logging=file', `--log-file=${log}`, '--disable-gpu',
    ], { cwd: root, env, windowsHide: true, timeout: 20_000 })
  } catch (error) {
    throw new Error(`Packaged Electron exited with ${error.code}: ${await readFile(log, 'utf8').catch(() => error.stderr || '')}`, { cause: error })
  }
})
