import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { afterWindowsSharePack, verifyBundledWindowsShareTarget } from './windows-share-assets.mjs'
import { buildWindowsWechatShareTarget } from './build-windows-wechat-share-target.mjs'

const publisher = 'CN=Yutong Share Target Local Integration'
const manifest = await readFile(new URL('./windows-share-target/AppxManifest.xml', import.meta.url), 'utf8')
const manifestVersion = manifest.match(/<Identity\b[^>]*\bVersion="([\d.]+)"/)?.[1]
assert.ok(manifestVersion)
const msixName = 'Yutong.ShareTarget.msix'
const signedFixture = (xml = manifest) => zipSync({ 'AppxManifest.xml': strToU8(xml), 'AppxSignature.p7x': strToU8('signature placeholder') })
const signer = { manifest, status: 'Valid', code: '', subject: publisher, thumbprint: 'A'.repeat(40) }

async function fixture(t, bytes = signedFixture()) {
  const parent = resolve(tmpdir())
  const root = await mkdtemp(join(parent, 'csep-share-assets-'))
  t.after(async () => {
    assert.ok(root.startsWith(join(parent, 'csep-share-assets-')))
    await rm(root, { recursive: true, force: true })
  })
  const source = join(root, 'source')
  const output = join(root, 'app')
  await mkdir(source)
  await writeFile(join(source, msixName), bytes)
  return {
    source, output, bytes,
    context: { electronPlatformName: 'win32', arch: 1, appOutDir: output },
    env: { SEP_WINDOWS_SHARE_TARGET_DIR: source },
  }
}

const unexpectedBuild = async () => assert.fail('unexpected SDK download or build')

test('non-Windows and unsupported architectures never build or stage Windows assets', async t => {
  const { context, env, output } = await fixture(t)
  const inspect = async () => assert.fail('unexpected signature inspection')
  for (const target of [{ electronPlatformName: 'darwin' }, { electronPlatformName: 'linux' }, { arch: 3 }, { arch: 0 }]) {
    await afterWindowsSharePack({ ...context, ...target }, { env: {}, inspect, build: unexpectedBuild })
    await afterWindowsSharePack({ ...context, ...target }, { env, inspect, build: unexpectedBuild })
  }
  await assert.rejects(readdir(join(output, 'resources')), { code: 'ENOENT' })
})

test('copies exact signed bytes without a certificate for a trusted package', async t => {
  const { context, env, output, bytes } = await fixture(t)
  const options = { env, inspect: async () => signer, build: unexpectedBuild }
  await afterWindowsSharePack(context, options)
  assert.equal((await verifyBundledWindowsShareTarget(join(output, 'resources'), options)).signed, true)
  const dest = join(output, 'resources', 'windows-share-target')
  assert.deepEqual(await readFile(join(dest, msixName)), Buffer.from(bytes))
  assert.equal(await readFile(join(dest, 'version.txt'), 'utf8'), `${manifestVersion}\n`)
  await assert.rejects(readFile(join(dest, 'Yutong.ShareTarget.cer')), { code: 'ENOENT' })
})

test('rejects a real unsigned ZIP fixture through Windows inspection', { skip: process.platform !== 'win32' }, async t => {
  const { context, env } = await fixture(t, zipSync({ 'AppxManifest.xml': strToU8(manifest) }))
  await assert.rejects(afterWindowsSharePack(context, { env: { ...process.env, ...env } }), /own signature/)
})

test('rejects a different package identity reported by Windows inspection', async t => {
  const { context, env } = await fixture(t)
  await assert.rejects(afterWindowsSharePack(context, { env, inspect: async () => ({ ...signer, manifest: manifest.replace('Yutong.ShareTarget.Dev', 'Other.ShareTarget') }) }), /identity/)
})

test('never ships a digest mismatch or an untrusted signer without the matching certificate', async t => {
  const { context, env } = await fixture(t)
  for (const code of ['80096010', '800B0109']) {
    await assert.rejects(afterWindowsSharePack(context, { env, inspect: async () => ({ ...signer, status: 'UnknownError', code }) }), /signature verification failed/)
  }
  await assert.rejects(afterWindowsSharePack(context, { env, inspect: async () => ({ ...signer, subject: 'CN=Other' }) }), /unexpected.*signer/)
})

const unsignedFixture = (xml = manifest) => zipSync(Object.fromEntries([
  ['AppxManifest.xml', xml], ['AppxBlockMap.xml', 'blockmap'], ['[Content_Types].xml', 'types'], ['Yutong.ShareTarget.exe', 'receiver'],
].map(([name, text]) => [name, strToU8(text)])))

const inspectUnsigned = async (_file, _env, unsigned) => {
  assert.equal(unsigned, true)
  return { manifest, status: 'NotSigned' }
}

test('default Windows x64 build stages only the local signing inputs and verifies the bundle', async t => {
  const { context, output, bytes } = await fixture(t, unsignedFixture())
  let work
  const build = async directory => {
    work = directory
    const file = join(directory, 'candidate.msix')
    await writeFile(file, bytes)
    return file
  }
  const options = { env: {}, inspect: inspectUnsigned, build }
  await afterWindowsSharePack(context, options)
  await assert.rejects(readdir(work), { code: 'ENOENT' })
  const resources = join(output, 'resources')
  const dest = join(resources, 'windows-share-target')
  assert.deepEqual((await readdir(dest)).sort(), ['Yutong.ShareTarget.unsigned.msix', 'unsigned-sha256.txt', 'version.txt'])
  assert.deepEqual(await verifyBundledWindowsShareTarget(resources, options), {
    signed: false, version: manifestVersion, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
  })
  await writeFile(join(dest, msixName), signedFixture())
  await assert.rejects(verifyBundledWindowsShareTarget(resources, options), /Unexpected Windows share target resource/)
  await unlink(join(dest, msixName))
  await writeFile(join(dest, 'version.txt'), '0.0.0.0')
  await assert.rejects(verifyBundledWindowsShareTarget(resources, options), /version mismatch/)
  await writeFile(join(dest, 'version.txt'), manifestVersion)
  await writeFile(join(dest, 'unsigned-sha256.txt'), 'a'.repeat(64))
  await assert.rejects(verifyBundledWindowsShareTarget(resources, options), /SHA-256 mismatch/)
  await unlink(join(dest, 'Yutong.ShareTarget.unsigned.msix'))
  await assert.rejects(verifyBundledWindowsShareTarget(resources, options), { code: 'ENOENT' })
})

test('a failed default build aborts packaging and cleans the temporary SDK directory', async t => {
  const { context, output } = await fixture(t)
  let work
  const build = async directory => {
    work = directory
    await mkdir(join(directory, 'tools'))
    throw new Error('SDK download failed')
  }
  await assert.rejects(afterWindowsSharePack(context, { env: {}, build }), /SDK download failed/)
  await assert.rejects(readdir(work), { code: 'ENOENT' })
  await assert.rejects(readdir(join(output, 'resources')), { code: 'ENOENT' })
})

test('an unverified SDK archive is never extracted', { skip: process.platform !== 'win32' || process.arch !== 'x64' }, async t => {
  const { source } = await fixture(t)
  await assert.rejects(buildWindowsWechatShareTarget(source, { fetcher: async () => new Response('bad archive') }), /SHA-256 mismatch/)
  assert.deepEqual(await readdir(source), [msixName])
})

test('the packaging hook and the Windows release check both include the share target', async () => {
  const hook = await readFile(new URL('./speech-after-pack.cjs', import.meta.url), 'utf8')
  assert.match(hook, /windows-share-assets\.mjs.*afterWindowsSharePack\(context\)/)
  const workflow = await readFile(new URL('../.github/workflows/client-release.yml', import.meta.url), 'utf8')
  const pack = workflow.indexOf('npm run package:ci:stable:win')
  const verify = workflow.indexOf('node scripts/windows-share-assets.mjs --verify', pack)
  const upload = workflow.indexOf('actions/upload-artifact', pack)
  assert.ok(pack >= 0 && pack < verify && verify < upload)
})

test('the Windows share receiver embeds the same ICO as the main executable', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const compiler = await readFile(new URL('./build-windows-wechat-share-target.mjs', import.meta.url), 'utf8')
  assert.ok(compiler.includes("`/win32icon:${join(root, '" + pkg.build.win.icon + "')}`"))
})

test('Electron Builder stages the real Windows receiver without an MSIX override', {
  skip: process.platform !== 'win32' || process.arch !== 'x64' || process.env.CSEP_TEST_WINDOWS_SHARE_BUILDER !== '1',
}, async t => {
  const { source, output } = await fixture(t)
  const projectDir = join(source, 'project')
  await mkdir(projectDir)
  await writeFile(join(projectDir, 'package.json'), JSON.stringify({ name: 'share-fixture', version: '1.0.0', main: 'index.js' }))
  await writeFile(join(projectDir, 'index.js'), '/* packaging fixture */')
  const { Arch, build, Platform } = await import('electron-builder')
  const require = createRequire(import.meta.url)
  const env = { ...process.env, SEP_WINDOWS_SHARE_TARGET_DIR: '', SEP_WINDOWS_SHARE_TARGET_UNSIGNED_MSIX: '' }
  await build({ projectDir, targets: Platform.WINDOWS.createTarget('dir', Arch.x64), publish: 'never', config: {
    directories: { output }, npmRebuild: false, win: { signAndEditExecutable: false },
    electronDist: resolve(require.resolve('electron/package.json'), '../dist'),
    electronVersion: require('electron/package.json').version,
    afterPack: context => afterWindowsSharePack(context, { env }),
  } })
  const result = await verifyBundledWindowsShareTarget(join(output, 'win-unpacked', 'resources'))
  assert.equal(result.signed, false)
  assert.equal(result.version, manifestVersion)
  assert.ok(result.bytes > 0)
})

test('explicit local signing mode copies the unsigned candidate and its digest, not a certificate', async t => {
  const { context, output, source, bytes } = await fixture(t, unsignedFixture())
  await afterWindowsSharePack(context, { env: { SEP_WINDOWS_SHARE_TARGET_UNSIGNED_MSIX: join(source, msixName) }, inspect: inspectUnsigned, build: unexpectedBuild })
  const dest = join(output, 'resources', 'windows-share-target')
  assert.deepEqual(await readFile(join(dest, 'Yutong.ShareTarget.unsigned.msix')), Buffer.from(bytes))
  assert.equal((await readFile(join(dest, 'unsigned-sha256.txt'), 'utf8')).trim(), createHash('sha256').update(bytes).digest('hex'))
  assert.equal((await readFile(join(dest, 'version.txt'), 'utf8')).trim(), manifestVersion)
  await assert.rejects(readFile(join(dest, msixName)), { code: 'ENOENT' })
  await assert.rejects(readFile(join(dest, 'Yutong.ShareTarget.cer')), { code: 'ENOENT' })
})

test('local signing refuses a signed candidate, a mismatched identity and conflicting configuration', async t => {
  const { context, source, env } = await fixture(t)
  const localEnv = { SEP_WINDOWS_SHARE_TARGET_UNSIGNED_MSIX: join(source, msixName) }
  await assert.rejects(afterWindowsSharePack(context, { env: { ...env, ...localEnv } }), /exactly one/)
  await assert.rejects(afterWindowsSharePack(context, { env: localEnv, inspect: async () => signer }), /genuinely unsigned/)
  await assert.rejects(afterWindowsSharePack(context, { env: localEnv, inspect: async () => ({ status: 'NotSigned', manifest: manifest.replace(publisher, 'CN=Other') }) }), /identity/)
  if (process.platform === 'win32') {
    await assert.rejects(afterWindowsSharePack(context, { env: { ...process.env, ...localEnv } }), /Expected an unsigned MSIX/)
  }
})
