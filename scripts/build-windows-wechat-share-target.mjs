import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { unzipSync } from 'fflate'

const exec = promisify(execFile)
const sdkVersion = '10.0.26100.3916'
const archives = [
  {
    prefix: 'bin/10.0.26100.0/x64/',
    url: `https://api.nuget.org/v3-flatcontainer/microsoft.windows.sdk.buildtools/${sdkVersion}/microsoft.windows.sdk.buildtools.${sdkVersion}.nupkg`,
    size: 22_500_671,
    sha256: '9cb064e5815cd3f3ae89ee223c82f7091be0caa07507e38b871137e4ea3d5d33',
  },
  {
    prefix: 'ref/netstandard2.0/',
    url: `https://api.nuget.org/v3-flatcontainer/microsoft.windows.sdk.contracts/${sdkVersion}/microsoft.windows.sdk.contracts.${sdkVersion}.nupkg`,
    size: 3_729_418,
    sha256: '3b30cfcca11e5c9c36bcefe5ed79da651b1c60fa838c18cd1165a4b1b399b63f',
  },
]
const root = resolve(import.meta.dirname, '..')
const frameworkRelative = 'Microsoft.NET/Framework64/v4.0.30319'
const targetSource = join(root, 'scripts/windows-share-target')

const digest = bytes => createHash('sha256').update(bytes).digest('hex')

async function fetchArchive(archive, fetcher) {
  const response = await fetcher(archive.url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) })
  if (!response.ok || !response.body) throw new Error(`Cannot download pinned Windows SDK archive: ${archive.url}`)
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > archive.size) throw new Error(`Windows SDK archive exceeds pinned size: ${archive.url}`)
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks, size)
  if (size !== archive.size || digest(bytes) !== archive.sha256) throw new Error(`Windows SDK archive SHA-256 mismatch: ${archive.url}`)
  return bytes
}

async function extractArchive(bytes, prefix, destination, pattern) {
  const files = unzipSync(bytes, { filter: ({ name }) => name.startsWith(prefix) && pattern.test(name.slice(prefix.length)) })
  await mkdir(destination)
  const names = []
  for (const [path, content] of Object.entries(files)) {
    const name = path.slice(prefix.length)
    await writeFile(join(destination, name), content, { flag: 'wx' })
    names.push(name)
  }
  return names.sort()
}

async function buildIconAssets(directory, env) {
  const source = join(root, 'build/desktop-icon.png')
  const assets = join(directory, 'Assets')
  await mkdir(assets)
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Drawing
    $source = [Drawing.Image]::FromFile($env:YUTONG_SHARE_ICON_SOURCE)
    try {
      foreach ($size in 44, 150, 50) {
        $name = if ($size -eq 50) { 'StoreLogo.png' } else { 'Square{0}x{0}Logo.png' -f $size }
        $bitmap = [Drawing.Bitmap]::new($size, $size)
        try {
          $graphics = [Drawing.Graphics]::FromImage($bitmap)
          try {
            $graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $graphics.DrawImage($source, 0, 0, $size, $size)
          } finally { $graphics.Dispose() }
          $bitmap.Save((Join-Path $env:YUTONG_SHARE_ASSETS $name), [Drawing.Imaging.ImageFormat]::Png)
        } finally { $bitmap.Dispose() }
      }
    } finally { $source.Dispose() }
  `
  const powershell = join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'))
  await exec(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...childEnv, YUTONG_SHARE_ICON_SOURCE: source, YUTONG_SHARE_ASSETS: assets }, windowsHide: true, timeout: 30_000,
  })
  for (const file of ['StoreLogo.png', 'Square44x44Logo.png', 'Square150x150Logo.png']) {
    const content = await readFile(join(assets, file))
    if (content.length < 64 || content.length > 2 * 1024 * 1024 || content.readUInt32BE(0) !== 0x89504e47) {
      throw new Error(`Invalid Windows share target icon: ${file}`)
    }
  }
}

export async function buildWindowsWechatShareTarget(work, { env = process.env, fetcher = fetch } = {}) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows share target build requires a Windows x64 host')
  if (!isAbsolute(work)) throw new Error('Windows share target build directory must be absolute')
  if (!env.SystemRoot || !isAbsolute(env.SystemRoot)) throw new Error('Windows SystemRoot is required to build the share target')

  const [buildTools, contracts] = await Promise.all(archives.map(archive => fetchArchive(archive, fetcher)))
  const tools = join(work, 'tools')
  const contractsDirectory = join(work, 'contracts')
  const binaries = await extractArchive(buildTools, archives[0].prefix, tools, /^(?:makeappx\.exe|[\w.-]+\.(?:dll|manifest))$/i)
  const contractFiles = await extractArchive(contracts, archives[1].prefix, contractsDirectory, /^[\w.-]+\.winmd$/i)
  if (!binaries.includes('makeappx.exe') || !contractFiles.includes('Windows.Foundation.UniversalApiContract.winmd')) {
    throw new Error('Incomplete Windows SDK share target tools')
  }
  const framework = join(env.SystemRoot, frameworkRelative)

  const stage = join(work, 'stage')
  await mkdir(stage)
  await buildIconAssets(stage, env)
  const executable = join(stage, 'Yutong.ShareTarget.exe')
  const compiler = join(framework, 'csc.exe')
  const references = [
    join(framework, 'WPF/WindowsBase.dll'),
    join(framework, 'System.Runtime.WindowsRuntime.dll'),
    join(framework, 'System.Runtime.dll'),
    ...contractFiles,
  ]
  await exec(compiler, [
    '/nologo', '/utf8output', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001',
    `/out:${executable}`, `/win32icon:${join(root, 'build/desktop-icon.ico')}`,
    ...references.map(path => `/reference:${path}`), join(targetSource, 'ShareTarget.cs'),
  ], { cwd: contractsDirectory, env, windowsHide: true, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 })
  await copyFile(join(targetSource, 'AppxManifest.xml'), join(stage, 'AppxManifest.xml'))
  const output = join(work, 'Yutong.ShareTarget.unsigned.msix')
  await exec(join(tools, 'makeappx.exe'), ['pack', '/d', stage, '/p', output], {
    cwd: tools, env, windowsHide: true, timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
  })
  return output
}
