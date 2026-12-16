import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { verifyMacWechatShareBundle, afterMacWechatSharePack, signMacWechatShareBundle, verifyMacWechatShareSignatures } from './mac-wechat-share.mjs'

test('Mac Share Extension packaging is opt-in to macOS and exposes the WeChat share point', async t => {
  let called = false
  await afterMacWechatSharePack({ electronPlatformName: 'win32' }, { runner: async () => { called = true } })
  assert.equal(called, false)

  const root = await mkdtemp(join(tmpdir(), 'csep-mac-share-pack-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = join(root, '宇彤枢云.app')
  const extension = join(app, 'Contents', 'PlugIns', 'YuanjiAIWechatShare.appex')
  await mkdir(join(extension, 'Contents', 'MacOS'), { recursive: true })
  await writeFile(join(extension, 'Contents', 'MacOS', 'YuanjiAIWechatShare'), 'binary')
  await writeFile(join(extension, 'Contents', 'Info.plist'), `<?xml version="1.0"?><plist><dict><key>NSExtensionPointIdentifier</key><string>com.apple.share-services</string><key>NSExtensionPrincipalClass</key><string>YuanjiAIWechatShareViewController</string></dict></plist>`)
  assert.equal(await verifyMacWechatShareBundle(app), extension)
  assert.match(await readFile(join(extension, 'Contents', 'Info.plist'), 'utf8'), /com\.apple\.share-services/)
})

test('nested extension receives its own sandbox entitlements before host signing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-mac-share-sign-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls = []
  await signMacWechatShareBundle(root, { identity: '-', adhoc: true, runner: async (file, args) => { calls.push([file, args]) } })
  assert.equal(calls.length, 2)
  assert.ok(calls[0][1].includes('-'))
  assert.ok(calls[0][1].some(value => value.endsWith('entitlements.plist')))
  assert.deepEqual(calls[1][1], ['--verify', '--strict', root])
  await assert.rejects(signMacWechatShareBundle(root, { identity: 'Developer ID Application: mismatch', adhoc: true, runner: async () => {} }), /identity/)
})

test('macOS signature verification requires the CSEP extension identifier and matching team', async () => {
  const signatures = new Map([
    ['app', 'Identifier=cn.longdao.longsilicon\nTeamIdentifier=ABCDE12345'],
    ['extension', 'Identifier=cn.longdao.longsilicon.WechatShare\nTeamIdentifier=ABCDE12345'],
  ])
  const runner = async (_command, args) => ({ stderr: signatures.get(args.at(-1)) ?? '' })
  assert.deepEqual(await verifyMacWechatShareSignatures('extension', 'app', { runner }), {
    teamIdentifier: 'ABCDE12345', extensionIdentifier: 'cn.longdao.longsilicon.WechatShare',
  })
  signatures.set('extension', 'Identifier=cn.longdao.longsilicon.WechatShare\nTeamIdentifier=OTHER12345')
  await assert.rejects(verifyMacWechatShareSignatures('extension', 'app', { runner }), /does not match/)
})

test('ad hoc signatures require matching bundle identities but do not invent a Team ID', async () => {
  const signatures = new Map([
    ['app', 'Identifier=cn.longdao.longsilicon\nTeamIdentifier=not set'],
    ['extension', 'Identifier=cn.longdao.longsilicon.WechatShare\nTeamIdentifier=not set'],
  ])
  const runner = async (_command, args) => ({ stderr: signatures.get(args.at(-1)) ?? '' })
  assert.deepEqual(await verifyMacWechatShareSignatures('extension', 'app', { adhoc: true, runner }), {
    teamIdentifier: null, extensionIdentifier: 'cn.longdao.longsilicon.WechatShare',
  })
  await assert.rejects(verifyMacWechatShareSignatures('extension', 'app', { runner }), /Unable to read/)
  signatures.set('extension', 'Identifier=cn.longdao.longsilicon.WechatShare\nTeamIdentifier=OTHER12345')
  await assert.rejects(verifyMacWechatShareSignatures('extension', 'app', { adhoc: true, runner }), /does not match/)
})
