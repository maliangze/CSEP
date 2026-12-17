import { createHash, X509Certificate } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { ReportWindowsWechatShareProgress } from '../service/windows-wechat-share-service'

const javaDistribution = 'zulu17.70.201-ca-jre17.0.21.1-win_x64'
const java = { url: `https://cdn.azul.com/zulu/bin/${javaDistribution}.zip`, size: 43879601, digest: '7ac4b62ed405c724dfd5731442f77a655d0bfc8dd3e92921702292280aa75f55' }
const jsign = { url: 'https://repo.maven.apache.org/maven2/net/jsign/jsign/7.6/jsign-7.6.jar', size: 2551899, digest: '6cf58aa080e7ff82656f320cff8d4a3bff30408df8766806dcba3740dd839fa5' }
export const shareDigest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export type SharePowerShell = (script: string, msix: string, environment?: Record<string, string>) => Promise<string>
export const sharePublisher = 'CN=YuanjiAI Share Target Local Integration'
export const sharePackageName = 'YuanjiAI.ShareTarget.Dev'

export class ShareSigningDownloadError extends Error {}

type ReportDownload = (bytes: number, retrying?: boolean) => void

async function downloadTool(tool: typeof java, signal: AbortSignal, report: ReportDownload): Promise<Buffer> {
  try {
    for (let attempt = 0; ; attempt++) {
      try { return await fetchTool(tool, signal, report) }
      catch (error) {
        if (attempt > 0 || signal.aborted || error instanceof ShareSigningDownloadError) throw error
        report(0, true)
        await delay(600, undefined, { signal })
      }
    }
  } catch { throw new ShareSigningDownloadError() }
}

async function fetchTool({ url, size: expectedSize, digest }: typeof java, signal: AbortSignal, report: ReportDownload): Promise<Buffer> {
  const options: RequestInit = {
    redirect: 'error', credentials: 'omit', signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
  }
  const response = process.type === 'browser'
    ? await (await import('electron')).net.fetch(url, options)
    : await fetch(url, options)
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    if (response.status === 429 || response.status >= 500) throw new Error('Signing tool temporarily unavailable')
    throw new ShareSigningDownloadError()
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > expectedSize) throw new ShareSigningDownloadError()
      chunks.push(value)
      report(size)
    }
  } finally { await reader.cancel().catch(() => {}) }
  const bytes = Buffer.concat(chunks, size)
  if (size !== expectedSize || shareDigest(bytes) !== digest) throw new ShareSigningDownloadError()
  return bytes
}

const signScript = String.raw`
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $dir = $env:YUANJI_WECHAT_SHARE_WORK
  $msix = $env:YUANJI_WECHAT_SHARE_MSIX
  $archive = [IO.Compression.ZipFile]::OpenRead($msix)
  try {
    $entries = @($archive.Entries | Where-Object FullName -IEQ 'AppxManifest.xml')
    if ($entries.Count -ne 1 -or $entries[0].Length -gt 65536 -or @($archive.Entries | Where-Object FullName -IEQ 'AppxSignature.p7x').Count) { throw 'Unexpected unsigned MSIX' }
    $stream = $entries[0].Open()
    $settings = [Xml.XmlReaderSettings]::new()
    $settings.MaxCharactersInDocument = 65536
    $settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit
    try {
      $reader = [Xml.XmlReader]::Create($stream, $settings)
      try { $doc = [Xml.XmlDocument]::new(); $doc.Load($reader) } finally { $reader.Dispose() }
    } finally { $stream.Dispose() }
    $ns = [Xml.XmlNamespaceManager]::new($doc.NameTable)
    $ns.AddNamespace('a', 'http://schemas.microsoft.com/appx/manifest/foundation/windows10')
    $ids = $doc.SelectNodes('/a:Package/a:Identity', $ns)
    if ($ids.Count -ne 1 -or $ids[0].GetAttribute('Name') -cne '${sharePackageName}' -or
      $ids[0].GetAttribute('Publisher') -cne '${sharePublisher}' -or $ids[0].GetAttribute('ProcessorArchitecture') -cne 'x64' -or
      $ids[0].GetAttribute('Version') -cne $env:YUANJI_WECHAT_SHARE_VERSION) { throw 'MSIX identity mismatch' }
  } finally { $archive.Dispose() }
  $tools = Join-Path $dir 'tools'
  [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $tools 'java.zip'), $tools)
  $tool = Join-Path $tools '${javaDistribution}/bin/java.exe'
  $jar = Join-Path $tools 'jsign.jar'
  foreach ($variable in @('JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS', 'CLASSPATH')) {
    [Environment]::SetEnvironmentVariable($variable, $null, 'Process')
  }
  $pfx = Join-Path $dir 'ephemeral.pfx'
  $key = [Security.Cryptography.RSACng]::new(3072)
  $cert = $null
  $random = [Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $secret = New-Object 'byte[]' 32
    $random.GetBytes($secret)
    $password = [Convert]::ToBase64String($secret)
    $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new('${sharePublisher}', $key, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $oids = [Security.Cryptography.OidCollection]::new()
    [void]$oids.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.3'))
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($oids, $true))
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new('DigitalSignature', $true))
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true))
    $now = [DateTimeOffset]::UtcNow
    $cert = $request.CreateSelfSigned($now.AddMinutes(-5), $now.AddDays(14))
    [IO.File]::WriteAllBytes($pfx, $cert.Export('Pfx', $password))
    $env:YUANJI_WECHAT_SHARE_PFX_PASSWORD = $password
    & $tool '-XX:-UsePerfData' '-jar' $jar sign --storetype PKCS12 --keystore $pfx --storepass env:YUANJI_WECHAT_SHARE_PFX_PASSWORD --alg SHA-256 $msix | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'MSIX signing failed' }
    $s = Get-AuthenticodeSignature -LiteralPath $msix
    $field = $s.GetType().GetField('win32Error', [Reflection.BindingFlags]'Instance,NonPublic')
    if ($s.SignerCertificate.Thumbprint -cne $cert.Thumbprint -or ($s.Status -ne 'Valid' -and
      (-not $field -or ('{0:X8}' -f $field.GetValue($s)) -cne '800B0109'))) { throw 'MSIX signature verification failed' }
    [IO.File]::WriteAllBytes((Join-Path $dir 'YuanjiAI.ShareTarget.cer'), $cert.Export('Cert'))
  } finally {
    Remove-Item Env:YUANJI_WECHAT_SHARE_PFX_PASSWORD -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $pfx) { Remove-Item -LiteralPath $pfx -Force }
    if ($cert) { $cert.Dispose() }
    $random.Dispose()
    $key.Dispose()
  }
`

export interface PreparedShare {
  msix: string
  certificate: string
  certificateFingerprint: string
  intact(): Promise<boolean>
  dispose(): Promise<void>
}

export async function prepareLocallySignedShare(bytes: Buffer, version: string, run: SharePowerShell, report?: ReportWindowsWechatShareProgress, download = downloadTool): Promise<PreparedShare> {
  const downloads = new AbortController()
  const totalBytes = java.size + jsign.size
  let javaReceived = 0
  let jsignReceived = 0
  let javaRetrying = false
  let jsignRetrying = false
  const reportDownload = () => {
    if (!downloads.signal.aborted) report?.({ phase: 'downloading', receivedBytes: javaReceived + jsignReceived, totalBytes, ...(javaRetrying || jsignRetrying ? { retrying: true } : {}) })
  }
  reportDownload()
  const [javaBytes, jarBytes] = await Promise.all([
    download(java, downloads.signal, (received, retry) => { javaReceived = received; javaRetrying = retry === true; reportDownload() }),
    download(jsign, downloads.signal, (received, retry) => { jsignReceived = received; jsignRetrying = retry === true; reportDownload() }),
  ])
    .finally(() => downloads.abort())
  report?.({ phase: 'signing' })
  const prefix = join(resolve(tmpdir()), 'csep-share-sign-')
  const dir = await mkdtemp(prefix)
  const disposeOnExit = () => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* OS cleanup fallback */ } }
  const dispose = async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    process.off('exit', disposeOnExit)
  }
  process.once('exit', disposeOnExit)
  try {
    const msix = join(dir, 'YuanjiAI.ShareTarget.msix')
    const certificate = join(dir, 'YuanjiAI.ShareTarget.cer')
    const toolsDir = join(dir, 'tools')
    await mkdir(toolsDir)
    await writeFile(msix, bytes, { flag: 'wx' })
    await writeFile(join(toolsDir, 'java.zip'), javaBytes, { flag: 'wx' })
    await writeFile(join(toolsDir, 'jsign.jar'), jarBytes, { flag: 'wx' })
    await run(signScript, msix, { YUANJI_WECHAT_SHARE_WORK: dir, YUANJI_WECHAT_SHARE_VERSION: version })
    const cert = new X509Certificate(await readFile(certificate))
    const packageHash = shareDigest(await readFile(msix))
    const certificateHash = shareDigest(cert.raw)
    await rm(join(dir, 'ephemeral.pfx'), { force: true, maxRetries: 3 })
    await rm(toolsDir, { recursive: true, force: true, maxRetries: 3 })
    return {
      msix, certificate, certificateFingerprint: cert.fingerprint.replaceAll(':', ''), dispose,
      async intact() {
        if (Date.parse(cert.validTo) <= Date.now() || cert.ca) return false
        return (await lstat(msix)).isFile() && (await lstat(certificate)).isFile()
          && shareDigest(await readFile(msix)) === packageHash && shareDigest(await readFile(certificate)) === certificateHash
      },
    }
  } catch (error) {
    await dispose()
    throw error
  }
}
