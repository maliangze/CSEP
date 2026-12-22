import { execFile } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { SaxesParser } from 'saxes'
import { buildWindowsWechatShareTarget } from './build-windows-wechat-share-target.mjs'

const exec = promisify(execFile)
const msixName = 'Yutong.ShareTarget.msix'
const unsignedName = 'Yutong.ShareTarget.unsigned.msix'
const certificateName = 'Yutong.ShareTarget.cer'
const publisher = 'CN=Yutong Share Target Local Integration'
const foundation = 'http://schemas.microsoft.com/appx/manifest/foundation/windows10'

function validateWindowsShareManifest(manifest) {
  const parser = new SaxesParser({ xmlns: true })
  let depth = 0
  let packageRoot = false
  let identity
  parser.on('doctype', () => { throw new Error('Unexpected Windows share target manifest DTD') })
  parser.on('opentag', tag => {
    depth++
    if (depth === 1) packageRoot = tag.uri === foundation && tag.local === 'Package'
    if (depth !== 2 || tag.uri !== foundation || tag.local !== 'Identity') return
    if (identity) throw new Error('Duplicate Windows share target package identity')
    identity = tag.attributes
  })
  parser.on('closetag', () => { depth-- })
  parser.write(manifest).close()
  const version = identity?.Version?.value
  if (!packageRoot || identity?.Name?.value !== 'Yutong.ShareTarget.Dev' || identity.Publisher?.value !== publisher
    || identity.ProcessorArchitecture?.value !== 'x64' || !/^\d{1,5}(\.\d{1,5}){3}$/.test(version ?? '')) {
    throw new Error('Windows share target package identity, publisher or architecture does not match CSEP')
  }
  return version
}

async function inspectPackage(file, env, unsigned = false) {
  if (process.platform !== 'win32' || !env.SystemRoot || !isAbsolute(env.SystemRoot)) throw new Error('Windows share target package must be verified on Windows')
  const powershell = join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'))
  const command = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($env:SEP_WECHAT_VERIFY_FILE)
    try {
      $manifests = @($archive.Entries | Where-Object FullName -CEQ 'AppxManifest.xml')
      $signatures = @($archive.Entries | Where-Object FullName -CEQ 'AppxSignature.p7x')
      if ($manifests.Count -ne 1 -or $manifests[0].Length -gt 65536 -or
        ${unsigned ? `$signatures.Count -ne 0 -or @($archive.Entries | Where-Object FullName -IEQ 'AppxSignature.p7x').Count -ne 0` : '$signatures.Count -ne 1 -or $signatures[0].Length -le 0'}) {
        throw '${unsigned ? 'Expected an unsigned MSIX with exactly one manifest' : 'MSIX must contain a manifest and its own signature'}'
      }
      ${unsigned ? `foreach ($name in @('AppxBlockMap.xml', '[Content_Types].xml', 'Yutong.ShareTarget.exe')) {
        if (@($archive.Entries | Where-Object { $_.FullName -ceq $name -and $_.Length -gt 0 }).Count -ne 1) { throw 'Missing unsigned share target package part' }
      }` : ''}
      $reader = [IO.StreamReader]::new($manifests[0].Open())
      try {
        $buffer = New-Object 'char[]' 65537
        $count = $reader.ReadBlock($buffer, 0, $buffer.Length)
        if ($count -ge $buffer.Length) { throw 'MSIX manifest is too large' }
        $manifest = [string]::new($buffer, 0, $count)
      } finally { $reader.Dispose() }
    } finally { $archive.Dispose() }
    $s = Get-AuthenticodeSignature -LiteralPath $env:SEP_WECHAT_VERIFY_FILE
    $field = $s.GetType().GetField('win32Error', [Reflection.BindingFlags]'Instance,NonPublic')
    $code = if ($field) { '{0:X8}' -f $field.GetValue($s) } else { '' }
    $subject = if ($s.SignerCertificate) { $s.SignerCertificate.Subject } else { $null }
    $thumbprint = if ($s.SignerCertificate) { $s.SignerCertificate.Thumbprint } else { $null }
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    @{ manifest = $manifest; status = $s.Status.ToString(); code = $code; subject = $subject; thumbprint = $thumbprint } | ConvertTo-Json -Compress
  `
  const { stdout } = await exec(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
    env: { ...childEnv, SEP_WECHAT_VERIFY_FILE: file }, windowsHide: true, timeout: 30_000, maxBuffer: 512 * 1024,
  })
  return JSON.parse(stdout)
}

export async function afterWindowsSharePack(context, { env = process.env, inspect = inspectPackage, build = buildWindowsWechatShareTarget } = {}) {
  const source = env.SEP_WINDOWS_SHARE_TARGET_DIR?.trim()
  const unsigned = env.SEP_WINDOWS_SHARE_TARGET_UNSIGNED_MSIX?.trim()
  if (context.electronPlatformName !== 'win32' || context.arch !== 1) return
  if (source && unsigned) throw new Error('Choose exactly one Windows share target signing mode')
  const destination = join(context.appOutDir, 'resources', 'windows-share-target')
  if (source) return stageSigned(source, destination, env, inspect)
  if (unsigned) return stageUnsigned(unsigned, destination, env, inspect)

  const parent = await realpath(tmpdir())
  const work = await mkdtemp(join(parent, 'csep-share-'))
  try {
    await stageUnsigned(await build(work, { env }), destination, env, inspect)
  } finally {
    if (dirname(work) !== parent || await realpath(work) !== work) throw new Error('Windows share build cleanup path changed')
    await rm(work, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
  }
}

async function inspectUnsigned(unsigned, env, inspect) {
  if (!isAbsolute(unsigned) || !unsigned.toLowerCase().endsWith('.msix')) throw new Error('Unsigned Windows share target must be an absolute MSIX path')
  const msix = await readFile(unsigned)
  if (!msix.length || msix.length > 2 * 1024 * 1024) throw new Error('Unexpected unsigned Windows share target size')
  const details = await inspect(unsigned, env, true)
  if (details.status !== 'NotSigned' || details.subject) throw new Error('Local signing requires a genuinely unsigned Windows share target')
  const version = validateWindowsShareManifest(details.manifest)
  if (!(await readFile(unsigned)).equals(msix)) throw new Error('Windows share target changed during verification')
  return { msix, version }
}

async function stageUnsigned(unsigned, destination, env, inspect) {
  const { msix, version } = await inspectUnsigned(unsigned, env, inspect)
  await mkdir(destination, { recursive: true })
  await writeFile(join(destination, unsignedName), msix, { flag: 'wx' })
  await writeFile(join(destination, 'unsigned-sha256.txt'), `${createHash('sha256').update(msix).digest('hex')}\n`, { flag: 'wx' })
  await writeFile(join(destination, 'version.txt'), `${version}\n`, { flag: 'wx' })
}

async function inspectSigned(source, env, inspect) {
  if (!isAbsolute(source)) throw new Error('SEP_WINDOWS_SHARE_TARGET_DIR must be absolute')
  const sourceMsix = join(source, msixName)
  const msix = await readFile(sourceMsix)
  const signer = await inspect(sourceMsix, env)
  const version = validateWindowsShareManifest(signer.manifest)
  const certificate = await readFile(join(source, certificateName)).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (signer.subject !== publisher || !/^[0-9A-F]{40}$/.test(signer.thumbprint ?? '')) throw new Error('Missing or unexpected Windows share target signer')
  const leaf = certificate && new X509Certificate(certificate)
  if (leaf && (!leaf.raw.equals(certificate) || leaf.ca || leaf.fingerprint.replaceAll(':', '') !== signer.thumbprint)) {
    throw new Error('Windows share target certificate must be the DER public leaf used to sign the MSIX')
  }
  // Allow only the Windows untrusted-root result for a documented internal cert, never a bad digest or an unsigned file.
  if (signer.status !== 'Valid' && !(leaf && signer.code === '800B0109')) throw new Error('Windows share target signature verification failed')
  if (!(await readFile(sourceMsix)).equals(msix)) throw new Error('Windows share target changed during verification')
  return { msix, certificate, version }
}

async function stageSigned(source, destination, env, inspect) {
  const { msix, certificate, version } = await inspectSigned(source, env, inspect)
  await mkdir(destination, { recursive: true })
  await writeFile(join(destination, msixName), msix, { flag: 'wx' })
  if (certificate) await writeFile(join(destination, certificateName), certificate, { flag: 'wx' })
  await writeFile(join(destination, 'version.txt'), `${version}\n`, { flag: 'wx' })
}

export async function verifyBundledWindowsShareTarget(resourcesRoot, { env = process.env, inspect = inspectPackage } = {}) {
  if (!isAbsolute(resourcesRoot)) throw new Error('Specify an absolute packaged resources directory')
  const directory = join(resourcesRoot, 'windows-share-target')
  const entries = await readdir(directory, { withFileTypes: true })
  const signed = entries.some(entry => entry.name === msixName)
  const allowed = signed ? [msixName, certificateName, 'version.txt'] : [unsignedName, 'unsigned-sha256.txt', 'version.txt']
  if (entries.some(entry => !entry.isFile() || !allowed.includes(entry.name))) throw new Error('Unexpected Windows share target resource')
  const { msix, version } = signed ? await inspectSigned(directory, env, inspect) : await inspectUnsigned(join(directory, unsignedName), env, inspect)
  const sha256 = createHash('sha256').update(msix).digest('hex')
  if (!signed && (await readFile(join(directory, 'unsigned-sha256.txt'), 'utf8')).trim() !== sha256) throw new Error('Bundled Windows share target SHA-256 mismatch')
  if ((await readFile(join(directory, 'version.txt'), 'utf8')).trim() !== version) throw new Error('Bundled Windows share target version mismatch')
  return { signed, version, bytes: msix.length, sha256 }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [action, resourcesRoot, ...extra] = process.argv.slice(2)
    if (action !== '--verify' || !resourcesRoot || extra.length) throw new Error('Usage: node scripts/windows-share-assets.mjs --verify <absolute-resources-directory>')
    console.log(JSON.stringify(await verifyBundledWindowsShareTarget(resourcesRoot)))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
