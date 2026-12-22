import { execFile } from 'node:child_process'
import { lstat, readFile } from 'node:fs/promises'
import { X509Certificate } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { App } from 'electron'
import type { WindowsWechatShareInstallerPort } from '../service/windows-wechat-share-service'
import type { WindowsWechatShareStatus } from '../../src/shared/windows-wechat-share-contracts'
import { prepareLocallySignedShare, shareDigest, sharePackageName, sharePublisher, ShareSigningDownloadError, type PreparedShare, type SharePowerShell } from './windows-wechat-share-local-signing'
import { isStableWindowsShareCommand } from './windows-share-protocol-client'
import * as identity from '../common/client-identity.json'

const execFileAsync = promisify(execFile)
const packageName = sharePackageName
const publisher = sharePublisher
const protocol = identity.wechatShareProtocol
const getPackage = `$p = Get-AppxPackage -Name '${packageName}' -Publisher '${publisher}' | Where-Object { -not $_.IsResourcePackage }`
const appxVersion = /^\d{1,5}(\.\d{1,5}){3}$/

function newerVersion(candidate: string, installed: string): boolean {
  const current = installed.split('.').map(Number)
  for (const [index, segment] of candidate.split('.').map(Number).entries()) {
    if (segment !== current[index]) return segment > current[index]
  }
  return false
}

type ProtocolClient = Pick<App, 'isDefaultProtocolClient' | 'setAsDefaultProtocolClient' | 'removeAsDefaultProtocolClient'>
type InstallerMode = 'manage' | 'develop' | 'inspect' | 'unsupported'
const messages: Record<WindowsWechatShareStatus['status'], string> = {
  enabled: '微信分享入口已启用。', disabled: '微信分享入口尚未启用。', unavailable: '当前客户端未包含可选的微信分享组件。',
  external: 'Windows 已安装分享组件；此开发版仅查看安装状态，不管理分享入口。',
  repair: '微信分享组件已安装，但入口注册未完成，请重试。', busy: '正在处理微信分享入口，请稍候。', error: '微信分享入口操作失败，主客户端不受影响。',
  update: '客户端包含新版微信分享组件，可在此处更新。',
  untrusted: 'Windows 尚未信任分享组件的签名证书。请确认信任后重试；取消不会影响主客户端。', conflict: '检测到其他程序已注册微信分享唤起入口，未覆盖原注册。',
}
const result = (status: WindowsWechatShareStatus['status'], installed = false, packageVersion?: string, certificateAvailable = false): WindowsWechatShareStatus => ({ status, installed, certificateAvailable, message: messages[status], ...(packageVersion ? { packageVersion } : {}) })

export const runWindowsSharePowerShell: SharePowerShell = async (script, msix, environment) => {
  const root = process.env.SystemRoot
  if (!root || !isAbsolute(root)) throw new Error('Windows system directory not available')
  const executable = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'))
  const { stdout } = await execFileAsync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; ${script}`], {
    env: { ...childEnv, ...environment, YUTONG_WECHAT_SHARE_MSIX: msix }, windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024,
  })
  return stdout.trim()
}

export function createWindowsWechatShareInstaller(application: ProtocolClient, resourcesRoot: string, mode: InstallerMode, openPath: (path: string) => Promise<string>, runPowerShell = runWindowsSharePowerShell, prepareShare = prepareLocallySignedShare): WindowsWechatShareInstallerPort {
  const canManage = mode === 'manage' || mode === 'develop'
  const msix = join(resourcesRoot, 'windows-share-target', 'Yutong.ShareTarget.msix')
  const certificate = join(resourcesRoot, 'windows-share-target', 'Yutong.ShareTarget.cer')
  const unsigned = join(resourcesRoot, 'windows-share-target', 'Yutong.ShareTarget.unsigned.msix')
  const checksum = join(resourcesRoot, 'windows-share-target', 'unsigned-sha256.txt')
  type Candidate = { version: string; local: boolean }
  let pending: PreparedShare | undefined
  let pendingTimeout: ReturnType<typeof setTimeout> | undefined
  const discard = async (share = pending) => {
    if (!share) return
    if (share === pending) {
      pending = undefined
      clearTimeout(pendingTimeout)
    }
    await share.dispose()
  }
  const localStatus = (status: WindowsWechatShareStatus, local: boolean): WindowsWechatShareStatus => local ? { ...status, localSigning: true } : status
  const trustStatus = (version?: string, trust?: 'user-only' | 'missing'): WindowsWechatShareStatus => ({
    ...localStatus(result('untrusted', !!version, version, true), true),
    message: trust === 'user-only'
      ? '证书已导入「当前用户」，但安装组件需要「本地计算机」信任。请重新打开证书，在向导第一页改选「本地计算机」，无需重新生成签名。'
      : trust === 'missing'
        ? '尚未在「本地计算机 → 受信任的人」找到本次证书。请确认已完成导入，再重试安装。'
        : '临时签名已生成。请先在 Windows 中导入证书。',
  })
  const bundledVersion = async () => {
    if (!(await lstat(msix).catch(() => undefined))?.isFile()) return ''
    const version = (await readFile(join(resourcesRoot, 'windows-share-target', 'version.txt'), 'utf8').catch(() => '')).trim()
    return appxVersion.test(version) ? version : ''
  }
  const bundledCandidate = async (): Promise<Candidate | undefined> => {
    const signedVersion = await bundledVersion()
    if (signedVersion) return { version: signedVersion, local: false }
    if (!(await lstat(unsigned).catch(() => undefined))?.isFile()) return
    const version = (await readFile(join(resourcesRoot, 'windows-share-target', 'version.txt'), 'utf8')).trim()
    if (!appxVersion.test(version)) throw new Error('Invalid unsigned share target version')
    return { version, local: true }
  }
  const hasCertificate = async () => (await lstat(certificate).catch(() => undefined))?.isFile() === true
  const run = (script: string) => runPowerShell(script, msix)
  const certificateMatches = async () => {
    if (mode !== 'manage' || !await bundledVersion() || !await hasCertificate()) return false
    const bytes = await readFile(certificate)
    const cert = new X509Certificate(bytes)
    if (cert.ca || !cert.raw.equals(bytes)) return false
    const signer = await run(`$c = (Get-AuthenticodeSignature -LiteralPath $env:YUTONG_WECHAT_SHARE_MSIX).SignerCertificate; if ($c -and $c.Subject -ceq '${publisher}') { $c.Thumbprint }`)
    return cert.fingerprint.replaceAll(':', '') === signer.toUpperCase()
  }
  const packageVersion = async () => {
    const version = await run(`${getPackage}; if ($p) { $p.Version.ToString() }`)
    if (version && !appxVersion.test(version)) throw new Error('Invalid installed share target version')
    return version
  }
  const userChoice = `Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\${protocol}\\UserChoice`
  // Verify ownership using this product's NSIS record, not the executable name alone.
  const stableInstallKey = 'Software\\' + identity.windowsInstallGuid
  const readProtocol = async (): Promise<'missing' | 'own' | 'stable' | 'foreign'> => {
    const registration = await run(`
      if ([Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${userChoice}')) { 'override' }
      elseif ($entry = [Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey('${protocol}')) {
        ${mode !== 'develop' ? "'present'" : `
          $commandKey = $entry.OpenSubKey('shell\\open\\command')
          $command = if ($commandKey) { $commandKey.GetValue('', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }
          $locations = @(foreach ($hive in @([Microsoft.Win32.Registry]::CurrentUser, [Microsoft.Win32.Registry]::LocalMachine)) {
            $key = $hive.OpenSubKey('${stableInstallKey}')
            $directory = if ($key) { $key.GetValue('InstallLocation') }
            if ($directory -is [string] -and [IO.Path]::IsPathRooted($directory) -and
                [IO.File]::Exists([IO.Path]::Combine($directory, '${identity.windowsExecutable}'))) { $directory }
          })
          [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
          @{ command = $command; locations = $locations } | ConvertTo-Json -Compress
        `}
      }
    `)
    if (!registration) return 'missing'
    if (registration === 'override') return 'foreign'
    if (application.isDefaultProtocolClient(protocol)) return 'own'
    if (mode === 'develop') {
      const data: { command?: unknown; locations?: unknown } | null = JSON.parse(registration)
      const { command, locations } = data ?? {}
      if (typeof command === 'string' && Array.isArray(locations) && locations.some(location =>
        typeof location === 'string' && isStableWindowsShareCommand(command, location))) return 'stable'
    }
    return 'foreign'
  }
  const blockedProtocol = async (version?: string): Promise<WindowsWechatShareStatus | undefined> => {
    const owner = await readProtocol()
    if (owner === 'foreign') return result('conflict', !!version, version)
    if (owner === 'stable') return {
      ...result('external', !!version, version),
      message: version ? '微信分享入口由正式版管理，转发将打开正式版。' : '微信分享入口指向正式版，但组件未安装。请在正式版中管理。',
    }
  }
  const inspect = async () => {
    if (mode === 'unsupported') return result('unavailable')
    try {
      const version = await packageVersion()
      if (mode === 'inspect') return version ? result('external', true, version) : result('unavailable')
      const candidate = await bundledCandidate()
      const blocked = (version || candidate || mode === 'develop') && await blockedProtocol(version)
      if (blocked) return blocked
      if (candidate?.local && pending && (!version || newerVersion(candidate.version, version))) return trustStatus(version)
      if (version) {
        const status = candidate && newerVersion(candidate.version, version) ? 'update' : application.isDefaultProtocolClient(protocol) ? 'enabled' : 'repair'
        return localStatus(result(status, true, version), !!candidate?.local && status === 'update')
      }
      return localStatus(result(candidate ? 'disabled' : 'unavailable'), !!candidate?.local)
    } catch { return result('error') }
  }
  return {
    inspect,
    async install(finishLocalSigning = false, report) {
      if (!canManage) return inspect()
      let installed = false
      let version: string | undefined
      let local = false
      let installingShare: PreparedShare | undefined
      try {
        version = await packageVersion()
        installed = !!version
        const candidate = await bundledCandidate()
        local = !!candidate?.local
        const blocked = (version || candidate || mode === 'develop') && await blockedProtocol(version)
        if (blocked) {
          await discard()
          return blocked
        }
        if (finishLocalSigning && (!candidate?.local || !pending)) {
          return { ...localStatus(result('error', installed, version), local), message: '没有待安装的临时签名，请重新启用微信分享。' }
        }
        if (!version && !candidate) return result('unavailable')
        if (candidate && (!version || newerVersion(candidate.version, version))) {
          let installPath = msix
          if (local) {
            const prepared = pending
            if (prepared && (!await prepared.intact().catch(() => false) || pending !== prepared)) {
              if (pending === prepared) await discard(prepared)
              return { ...localStatus(result('error', installed, version), true), message: '临时签名已失效，请重新启用微信分享。' }
            }
            if (!prepared) {
              if (finishLocalSigning) return { ...localStatus(result('error', installed, version), true), message: '临时签名已失效，请重新启用微信分享。' }
              const expected = (await readFile(checksum, 'utf8')).trim()
              if (!/^[0-9a-f]{64}$/.test(expected) || (await lstat(unsigned)).size > 2 * 1024 * 1024) throw new Error('Invalid unsigned share target metadata')
              const bytes = await readFile(unsigned)
              if (shareDigest(bytes) !== expected) throw new Error('Unsigned share target checksum mismatch')
              pending = await prepareShare(bytes, candidate.version, runPowerShell, report)
              pendingTimeout = setTimeout(() => { void discard().catch(() => {}) }, 15 * 60_000)
              pendingTimeout.unref()
              return trustStatus(version)
            }
            if (!finishLocalSigning) return trustStatus(version)
            installingShare = prepared
            report?.({ phase: 'checking-trust' })
            const trust = await runPowerShell(String.raw`
              $thumbprint = $env:YUTONG_WECHAT_SHARE_THUMBPRINT
              if (Test-Path -LiteralPath ('Cert:\LocalMachine\TrustedPeople\' + $thumbprint)) { 'trusted' }
              elseif (Test-Path -LiteralPath ('Cert:\CurrentUser\TrustedPeople\' + $thumbprint)) { 'user-only' }
              else { 'missing' }
            `, prepared.msix, { YUTONG_WECHAT_SHARE_THUMBPRINT: prepared.certificateFingerprint })
            if (pending !== prepared) return { ...localStatus(result('error', installed, version), true), message: '临时签名已失效，请重新启用微信分享。' }
            if (trust !== 'trusted') return trustStatus(version, trust === 'user-only' ? 'user-only' : 'missing')
            clearTimeout(pendingTimeout)
            installPath = installingShare.msix
          }
          const blockedBeforeInstall = await blockedProtocol(version)
          if (blockedBeforeInstall) {
            await discard()
            return blockedBeforeInstall
          }
          report?.({ phase: 'installing' })
          await runPowerShell('Add-AppxPackage -Path $env:YUTONG_WECHAT_SHARE_MSIX', installPath)
          if (installingShare) await discard(installingShare)
          version = await packageVersion()
          installed = !!version
          if (!version || newerVersion(candidate.version, version)) return localStatus(result('error', installed, version), local)
        }
        const blockedBeforeRegistration = await blockedProtocol(version)
        if (blockedBeforeRegistration) return blockedBeforeRegistration
        if (!application.isDefaultProtocolClient(protocol)) {
          report?.({ phase: 'registering' })
          if (!application.setAsDefaultProtocolClient(protocol) || !application.isDefaultProtocolClient(protocol)) return result('repair', true, version)
        }
        return result('enabled', true, version)
      } catch (error) {
        if (local) {
          await discard(installingShare).catch(() => {})
          return { ...localStatus(result('error', installed, version), true), ...(error instanceof ShareSigningDownloadError ? { message: '下载或校验签名工具失败，请检查网络后重试。宇彤枢云的其他功能不受影响。' } : {}) }
        }
        const failure = error as { stderr?: unknown; stdout?: unknown } | null
        const untrusted = [failure?.stderr, failure?.stdout].some(text => typeof text === 'string' && /\b0x800b010[9a]\b/i.test(text))
        return result(untrusted ? 'untrusted' : 'error', installed, version, untrusted && await certificateMatches().catch(() => false))
      }
    },
    async uninstall() {
      if (!canManage) return inspect()
      try {
        await discard()
        if (mode === 'develop') {
          const blocked = await blockedProtocol(await packageVersion())
          if (blocked) return blocked
        }
        await run(`${getPackage}; foreach ($package in $p) { Remove-AppxPackage -Package $package.PackageFullName }`)
        const remaining = await packageVersion()
        if (remaining) return result('error', true, remaining)
        if (application.isDefaultProtocolClient(protocol) && !application.removeAsDefaultProtocolClient(protocol)) return result('error')
        const candidate = await bundledCandidate()
        return localStatus(result(candidate ? 'disabled' : 'unavailable'), !!candidate?.local)
      } catch { return result('error', !!await packageVersion().catch(() => '')) }
    },
    async openCertificate() {
      try {
        const prepared = pending
        if (canManage && prepared) return await prepared.intact() && pending === prepared && (await openPath(prepared.certificate)) === ''
        return await certificateMatches() && (await openPath(certificate)) === ''
      }
      catch { return false }
    },
    async cancelSigning() {
      if (canManage) await discard()
      return inspect()
    },
  }
}
