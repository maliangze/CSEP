import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createWindowsWechatShareInstaller } from './create-windows-wechat-share-installer'
import { shareDigest, ShareSigningDownloadError } from './windows-wechat-share-local-signing'
import type { WindowsWechatShareProgress } from '../../src/shared/windows-wechat-share-contracts'

async function fixture(t: TestContext, bundled = '1.10.0.0', mode: Parameters<typeof createWindowsWechatShareInstaller>[2] = 'manage', local = false) {
  const parent = resolve(tmpdir())
  const root = await mkdtemp(join(parent, 'csep-share-installer-'))
  t.after(async () => {
    assert.ok(root.startsWith(join(parent, 'csep-share-installer-')))
    await rm(root, { recursive: true, force: true })
  })
  const dir = join(root, 'windows-share-target')
  await mkdir(dir)
  const msix = join(dir, local ? 'YuanjiAI.ShareTarget.unsigned.msix' : 'YuanjiAI.ShareTarget.msix')
  await writeFile(msix, 'fixture')
  if (local) await writeFile(join(dir, 'unsigned-sha256.txt'), shareDigest(Buffer.from('fixture')))
  await writeFile(join(dir, 'version.txt'), bundled)
  const state = { installed: '', protocol: 'missing', command: '', stableInstall: '', installs: 0, removes: 0, registrations: 0, failure: '', removeFailure: false, views: 0, reads: 0, preparations: 0, disposals: 0, trusted: false, userTrusted: false, intact: true, downloadFails: false }
  const staged = join(dir, 'signed.msix')
  const app = {
    isDefaultProtocolClient: () => state.protocol === 'own',
    setAsDefaultProtocolClient: () => { state.registrations++; state.protocol = 'own'; return true },
    removeAsDefaultProtocolClient: () => { state.protocol = 'missing'; return true },
  }
  const installer = createWindowsWechatShareInstaller(app, root, mode, async () => { state.views++; return '' }, async (script, path, environment) => {
    if (script.includes('TrustedPeople')) {
      assert.ok(script.includes('Cert:\\LocalMachine\\TrustedPeople\\'))
      assert.match(script, /Cert:\\CurrentUser\\TrustedPeople/)
      assert.equal(environment?.YUANJI_WECHAT_SHARE_THUMBPRINT, 'A'.repeat(40))
      return state.trusted ? 'trusted' : state.userTrusted ? 'user-only' : 'missing'
    }
    if (script.includes('UserChoice')) {
      if (state.protocol === 'override') return 'override'
      if (state.protocol === 'missing') return ''
      return mode === 'develop' ? JSON.stringify({ command: state.command, locations: [state.stableInstall] }) : 'present'
    }
    if (script.includes('Remove-AppxPackage')) {
      state.removes++
      if (state.removeFailure) throw new Error('fixture removal failure')
      state.installed = ''
      return ''
    }
    if (script.includes('Get-AppxPackage')) { state.reads++; return state.installed }
    if (script.includes('Add-AppxPackage')) {
      if (local) assert.equal(path, staged)
      state.installs++
      if (state.failure) throw { stderr: state.failure }
      state.installed = bundled
      return ''
    }
    assert.fail('unexpected PowerShell command')
  }, async (bytes, version, _run, report) => {
    assert.ok(local)
    assert.equal(version, bundled)
    assert.equal(bytes.toString(), 'fixture')
    state.preparations++
    report?.({ phase: 'downloading', receivedBytes: 3, totalBytes: 10 })
    if (state.downloadFails) throw new ShareSigningDownloadError()
    report?.({ phase: 'signing' })
    return { msix: staged, certificate: join(dir, 'local.cer'), certificateFingerprint: 'A'.repeat(40), intact: async () => state.intact, dispose: async () => { state.disposals++ } }
  })
  return { installer, state, msix }
}

test('reports download and signing before trust, then installation and registration only after trust', async t => {
  const { installer, state } = await fixture(t, '1.0.0.0', 'manage', true)
  const progress: WindowsWechatShareProgress[] = []
  const report = (update: WindowsWechatShareProgress) => { progress.push(update) }

  assert.equal((await installer.install(false, report)).status, 'untrusted')
  assert.deepEqual(progress.splice(0), [{ phase: 'downloading', receivedBytes: 3, totalBytes: 10 }, { phase: 'signing' }])
  assert.equal((await installer.install(true, report)).status, 'untrusted')
  assert.deepEqual(progress.splice(0), [{ phase: 'checking-trust' }])
  assert.equal(state.installs, 0)

  state.trusted = true
  assert.equal((await installer.install(true, report)).status, 'enabled')
  assert.deepEqual(progress, [{ phase: 'checking-trust' }, { phase: 'installing' }, { phase: 'registering' }])
})

test('an unconfigured desktop dev build reports installed packages without taking ownership', async t => {
  const { installer, state } = await fixture(t, '', 'inspect')
  assert.equal((await installer.inspect()).status, 'unavailable')
  state.installed = '1.0.0.0'
  state.protocol = 'foreign'
  const status = await installer.inspect()
  assert.equal(status.status, 'external')
  assert.equal(status.installed, true)
  assert.equal(status.packageVersion, '1.0.0.0')
  assert.equal(status.certificateAvailable, false)
  assert.deepEqual(await installer.install(), status)
  assert.deepEqual(await installer.uninstall(), status)
  assert.equal(await installer.openCertificate(), false)
  assert.equal(state.protocol, 'foreign')
  assert.equal(state.installs + state.removes + state.registrations + state.views, 0)
})

test('desktop development defers to the registered stable installation without changing its component or protocol', async t => {
  const { installer, state } = await fixture(t, '1.10.0.0', 'develop', true)
  state.protocol = 'stable'
  state.stableInstall = 'D:\\Programs\\longsilicon'
  state.command = '"D:\\Programs\\longsilicon\\元机AI.exe" "--user-data-dir=D:\\元机AI\\本地数据" "%1"'
  for (const version of ['', '1.0.0.0']) {
    state.installed = version
    const status = await installer.inspect()
    assert.equal(status.status, 'external')
    assert.equal(status.installed, !!version)
    assert.match(status.message, version ? /由正式版管理/ : /组件未安装/)
    assert.deepEqual(await installer.install(), status)
    assert.deepEqual(await installer.install(true), status)
    assert.deepEqual(await installer.uninstall(), status)
  }
  assert.equal(state.protocol, 'stable')
  assert.equal(state.installs + state.removes + state.registrations + state.preparations, 0)
})

test('desktop development blocks unrelated handlers and can manage its own registration', async t => {
  const { installer, state } = await fixture(t, '1.10.0.0', 'develop')
  state.installed = '1.10.0.0'
  state.stableInstall = 'D:\\Programs\\longsilicon'
  state.command = '"D:\\Other\\元机AI.exe" "%1"'
  for (const protocol of ['foreign', 'override']) {
    state.protocol = protocol
    assert.equal((await installer.inspect()).status, 'conflict')
    assert.equal((await installer.install()).status, 'conflict')
    assert.equal((await installer.uninstall()).status, 'conflict')
  }
  assert.equal(state.installs + state.removes + state.registrations, 0)
  state.protocol = 'missing'
  assert.equal((await installer.install()).status, 'enabled')
  assert.equal((await installer.inspect()).status, 'enabled')
  assert.equal((await installer.uninstall()).status, 'disabled')
  assert.equal(state.registrations, 1)
  assert.equal(state.removes, 1)
  assert.equal(state.protocol, 'missing')
})

test('unsupported platforms never query or change Windows', async t => {
  const { installer, state } = await fixture(t, '', 'unsupported')
  assert.equal((await installer.inspect()).status, 'unavailable')
  assert.equal((await installer.install()).status, 'unavailable')
  assert.equal((await installer.uninstall()).status, 'unavailable')
  assert.equal(await installer.openCertificate(), false)
  assert.equal(state.reads + state.installs + state.removes + state.registrations + state.views, 0)
})

test('inspects, enables, and removes only the optional installed component', async t => {
  const { installer, state } = await fixture(t)
  assert.equal((await installer.inspect()).status, 'disabled')
  assert.equal(state.installs + state.removes + state.registrations, 0)
  assert.equal((await installer.install()).status, 'enabled')
  assert.equal(state.installs, 1)
  assert.equal(state.registrations, 1)
  assert.equal((await installer.uninstall()).status, 'disabled')
  assert.equal(state.removes, 1)
  assert.equal(state.protocol, 'missing')
})

test('offers a numeric upgrade without touching Windows until explicit install; never downgrades', async t => {
  const { installer, state } = await fixture(t)
  state.installed = '1.9.0.0'
  state.protocol = 'own'
  assert.equal((await installer.inspect()).status, 'update')
  assert.equal(state.installs, 0)
  assert.equal((await installer.install()).packageVersion, '1.10.0.0')
  state.installed = '2.0.0.0'
  assert.equal((await installer.inspect()).status, 'enabled')
  assert.equal((await installer.install()).packageVersion, '2.0.0.0')
  assert.equal(state.installs, 1)
  assert.equal(state.registrations, 0)
})

test('an unsuccessful package removal preserves its protocol and can be retried', async t => {
  const { installer, state } = await fixture(t)
  state.installed = '1.10.0.0'
  state.protocol = 'own'
  state.removeFailure = true
  const failed = await installer.uninstall()
  assert.equal(failed.status, 'error')
  assert.equal(failed.installed, true)
  assert.equal(state.protocol, 'own')
  state.removeFailure = false
  assert.equal((await installer.uninstall()).status, 'disabled')
  assert.equal(state.protocol, 'missing')
})

test('blocks conflicts and classifies an untrusted signer without opening a certificate or registering', async t => {
  const { installer, state } = await fixture(t)
  for (const protocol of ['foreign', 'override']) {
    state.protocol = protocol
    assert.equal((await installer.inspect()).status, 'conflict')
    assert.equal((await installer.install()).status, 'conflict')
  }
  assert.equal(state.installs, 0)
  state.protocol = 'missing'
  state.failure = 'HRESULT: 0x800B0109'
  const failed = await installer.install()
  assert.equal(failed.status, 'untrusted')
  assert.equal(failed.certificateAvailable, false)
  assert.equal(state.registrations + state.views, 0)
  assert.equal(await installer.openCertificate(), false)
  state.failure = ''
  assert.equal((await installer.install()).status, 'enabled')
})

test('local signing starts only after opt-in and installs only after explicit continuation and trust', async t => {
  const { installer, state } = await fixture(t, '1.10.0.0', 'manage', true)
  assert.equal((await installer.inspect()).localSigning, true)
  assert.equal((await installer.install(true)).status, 'error')
  assert.equal(state.preparations, 0)
  assert.equal((await installer.install()).status, 'untrusted')
  assert.equal((await installer.inspect()).certificateAvailable, true)
  assert.equal(await installer.openCertificate(), true)
  const missing = await installer.install(true)
  assert.equal(missing.status, 'untrusted')
  assert.match(missing.message, /尚未在「本地计算机 → 受信任的人」找到本次证书/)
  state.userTrusted = true
  const wrongStore = await installer.install(true)
  assert.equal(wrongStore.status, 'untrusted')
  assert.equal(wrongStore.certificateAvailable, true)
  assert.match(wrongStore.message, /向导第一页改选「本地计算机」/)
  assert.equal(state.installs + state.registrations + state.disposals, 0)
  state.trusted = true
  assert.equal((await installer.install()).status, 'untrusted')
  assert.equal(state.preparations, 1)
  assert.equal(state.installs + state.registrations, 0)
  assert.equal((await installer.install(true)).status, 'enabled')
  assert.equal(state.installs, 1)
  assert.equal(state.disposals, 1)
  assert.equal((await installer.inspect()).status, 'enabled')
})

test('canceling local signing preserves an existing installation and drops the pending copy', async t => {
  const { installer, state } = await fixture(t, '1.10.0.0', 'manage', true)
  state.installed = '1.9.0.0'
  state.protocol = 'own'
  assert.equal((await installer.install()).status, 'untrusted')
  assert.equal((await installer.cancelSigning?.())?.status, 'update')
  assert.equal(await installer.openCertificate(), false)
  assert.equal(state.disposals, 1)
  assert.equal(state.installed, '1.9.0.0')
  assert.equal(state.installs + state.removes, 0)
})

test('local signing rejects changed resources and changed pending files; download failure can be retried', async t => {
  const { installer, state, msix } = await fixture(t, '1.10.0.0', 'manage', true)
  await writeFile(msix, 'changed')
  assert.equal((await installer.install()).status, 'error')
  assert.equal(state.preparations, 0)
  await writeFile(msix, 'fixture')
  state.downloadFails = true
  assert.match((await installer.install()).message, /下载或校验/)
  state.downloadFails = false
  assert.equal((await installer.install()).status, 'untrusted')
  state.intact = false
  state.trusted = true
  assert.equal(await installer.openCertificate(), false)
  assert.equal((await installer.install(true)).status, 'error')
  assert.equal(state.disposals, 1)
  assert.equal(state.installs + state.registrations + state.views, 0)
})

test('local signing clears a failed install and leaves the existing package and protocol unchanged', async t => {
  const { installer, state } = await fixture(t, '1.10.0.0', 'manage', true)
  state.installed = '1.9.0.0'
  state.protocol = 'own'
  assert.equal((await installer.install()).status, 'untrusted')
  state.trusted = true
  state.failure = 'package policy denied installation'
  const failed = await installer.install(true)
  assert.equal(failed.status, 'error')
  assert.equal(failed.packageVersion, '1.9.0.0')
  assert.equal(state.protocol, 'own')
  assert.equal(state.disposals, 1)
  assert.equal(state.removes + state.registrations, 0)
  assert.equal((await installer.install()).status, 'untrusted')
  state.protocol = 'foreign'
  assert.equal((await installer.install(true)).status, 'conflict')
  assert.equal(state.disposals, 2)
  assert.equal(state.installs, 1)
})
