import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createPackage } from '@electron/asar'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { finished } from 'node:stream/promises'
import { test } from 'node:test'
import { afterStandardScriptPack, checkWindowsInstall, releaseDigest, stableBuildEnvironment, stableBuildTarget, verifyStandardScriptPack } from './stable-native-script-build.mjs'

test('stable builds reject unsupported and mixed targets before preparing any artifacts', () => {
  for (const [platform, arch, target] of [['win32', 'x64', 'win'], ['darwin', 'arm64', 'mac'], ['darwin', 'x64', 'mac']]) {
    assert.equal(stableBuildTarget('native', ['--publish', 'never'], platform, arch), target)
    assert.equal(stableBuildTarget(target, [`--${target}`], platform, arch), target)
    assert.throws(() => stableBuildTarget('native', ['--mac', '--win'], platform, arch))
    assert.throws(() => stableBuildTarget(target, ['--win', '--mac'], platform, arch))
  }
  assert.throws(() => stableBuildTarget('win', ['--win'], 'darwin', 'x64'))
  assert.throws(() => stableBuildTarget('native', [], 'win32', 'arm64'))
  assert.throws(() => stableBuildTarget('native', [], 'linux', 'x64'))
})

test('stable Windows builds clear candidate-only state before injecting the standard stage', () => {
  const env = stableBuildEnvironment({
    SEP_STANDARD_SCRIPT_STAGE: 'stale-stage',
    SEP_INTERNAL_NATIVE_CHAT_BUILD: '1',
    SEP_NATIVE_CHAT_CANDIDATE_PINS: 'candidate-pins',
    SEP_NATIVE_CHAT_CANDIDATE_SCHEDULED_SMOKE: '1',
    SEP_NATIVE_CHAT_SANDBOX: '1',
    SEP_NATIVE_SCRIPT_DEV_RESOURCES: 'untrusted-dev-dir',
    sep_standard_script_stage: 'shadow-stage',
    SEP_INTERNAL_SCRIPT_JOBS: '1',
    KEEP_THIS: 'yes',
  }, 'C:/canonical/stage')

  assert.equal(env.SEP_STANDARD_SCRIPT_STAGE, 'C:/canonical/stage')
  assert.equal(env.KEEP_THIS, 'yes')
  assert.deepEqual(Object.keys(env).sort(), ['KEEP_THIS', 'SEP_STANDARD_SCRIPT_STAGE'])
  for (const key of ['SEP_INTERNAL_NATIVE_CHAT_BUILD', 'SEP_NATIVE_CHAT_CANDIDATE_PINS',
    'SEP_NATIVE_CHAT_CANDIDATE_SCHEDULED_SMOKE', 'SEP_NATIVE_CHAT_SANDBOX']) {
    assert.equal(env[key], undefined)
  }
})

test('non-Windows stable builds keep the standard stage unset', () => {
  const env = stableBuildEnvironment({ SEP_STANDARD_SCRIPT_STAGE: 'stale-stage', KEEP_THIS: 'yes' }, undefined)
  assert.equal(env.SEP_STANDARD_SCRIPT_STAGE, undefined)
  assert.equal(env.KEEP_THIS, 'yes')
})

test('standard afterPack copies pinned resources and afterSign re-verifies the packaged bytes', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'csep-standard-script-hook-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const stage = join(root, 'stage')
  const source = join(stage, 'native-chat-sandbox')
  const appOutDir = join(root, 'win-unpacked')
  const resources = join(appOutDir, 'resources')
  const app = join(root, 'app')
  const files = {
    'csep-script-broker.exe': 'synthetic broker',
    'python/python.exe': 'synthetic interpreter',
    'python/LICENSE.txt': 'synthetic license',
  }
  const pins = { version: 3, files: Object.fromEntries(Object.entries(files).map(([name, content]) => [
    name, createHash('sha256').update(content).digest('hex'),
  ])) }
  for (const [name, content] of Object.entries(files)) {
    const path = join(source, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content)
  }
  await writeFile(join(stage, 'native-chat-sandbox.images.json'), JSON.stringify(pins))
  await mkdir(resources, { recursive: true })
  await mkdir(join(app, dirname(pkg.main)), { recursive: true })
  await writeFile(join(app, 'package.json'), JSON.stringify({ name: pkg.name, main: pkg.main }))
  await writeFile(join(app, pkg.main), `const __SEP_STANDARD_SCRIPT_IMAGES__ = ${JSON.stringify(pins, null, 2)};`)
  await writeFile(join(appOutDir, `${pkg.build.productName}.exe`), 'synthetic Electron')
  await finished(await createPackage(app, join(resources, 'app.asar')))

  const context = { electronPlatformName: 'win32', arch: 1, appOutDir }
  const env = { SEP_STANDARD_SCRIPT_STAGE: stage }
  await assert.rejects(afterStandardScriptPack(context, { SEP_STANDARD_SCRIPT_STAGE: join(root, 'missing') }), { code: 'ENOENT' })
  await afterStandardScriptPack(context, env)
  assert.equal(await readFile(join(resources, 'native-chat-sandbox/csep-script-broker.exe'), 'utf8'), files['csep-script-broker.exe'])
  await verifyStandardScriptPack(context, env)

  const receipt = {
    version: pkg.version,
    pins,
    executable: await releaseDigest(join(appOutDir, `${pkg.build.productName}.exe`)),
    asar: await releaseDigest(join(resources, 'app.asar')),
  }
  assert.deepEqual(await checkWindowsInstall(appOutDir, pkg, receipt), { resourcesPath: resources, imagePins: pins })
  for (const change of [{ version: 'stale' }, { pins: { ...pins, version: 1 } }, { executable: 'stale' }, { asar: 'stale' }]) {
    await assert.rejects(checkWindowsInstall(appOutDir, pkg, { ...receipt, ...change }), /does not match|digest mismatch/)
  }

  await writeFile(join(resources, 'native-chat-sandbox/csep-script-broker.exe'), 'changed')
  await assert.rejects(verifyStandardScriptPack(context, env), /hash mismatch/)
  await assert.rejects(checkWindowsInstall(appOutDir, pkg, receipt), /hash mismatch/)
})
