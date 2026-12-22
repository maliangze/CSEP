import { execFile } from 'node:child_process'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const exec = promisify(execFile)
const extensionName = 'YutongWechatShare'
const extensionBundle = `${extensionName}.appex`
const sourceDirectory = fileURLToPath(new URL('./mac-wechat-share/', import.meta.url))

export async function afterMacWechatSharePack(context, { runner = exec } = {}) {
  if (context.electronPlatformName !== 'darwin') return
  if (process.platform !== 'darwin') throw new Error('macOS Share Extension must be compiled on macOS')
  const arch = { 1: 'x86_64', 3: 'arm64' }[context.arch]
  if (!arch) throw new Error(`Unsupported macOS share extension architecture: ${context.arch}`)
  const appName = `${context.packager.appInfo.productFilename}.app`
  const appContents = join(context.appOutDir, appName, 'Contents')
  const sourceRoot = resolve(context.packager.projectDir, 'scripts/mac-wechat-share')
  const temporary = await mkdtemp(join(tmpdir(), 'yutong-mac-share-'))
  const executable = join(temporary, extensionName)
  const extensionPath = join(appContents, 'PlugIns', extensionBundle)
  try {
    await runner('/usr/bin/xcrun', ['swiftc',
      '-target', `${arch}-apple-macosx12.0`, '-swift-version', '5', '-application-extension',
      '-Xlinker', '-e', '-Xlinker', '_NSExtensionMain',
      '-framework', 'AppKit', '-framework', 'UniformTypeIdentifiers',
      join(sourceRoot, 'ShareViewController.swift'), '-o', executable,
    ], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true })
    if (!(await stat(executable)).isFile()) throw new Error('Swift compiler did not produce the Share Extension executable')
    await mkdir(join(extensionPath, 'Contents', 'MacOS'), { recursive: true })
    await copyFile(executable, join(extensionPath, 'Contents', 'MacOS', extensionName))
    await chmod(join(extensionPath, 'Contents', 'MacOS', extensionName), 0o755)
    await copyFile(join(sourceRoot, 'Info.plist'), join(extensionPath, 'Contents', 'Info.plist'))
    console.log(`Embedded macOS WeChat Share Extension (${arch})`)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

export async function verifyMacWechatShareBundle(appPath, { optional = false } = {}) {
  const extensionPath = join(appPath, 'Contents', 'PlugIns', extensionBundle)
  const bundle = await lstat(extensionPath).catch(error => {
    if (optional && error.code === 'ENOENT') return null
    throw error
  })
  if (!bundle) return null
  if (!bundle.isDirectory()) throw new Error('Invalid macOS Share Extension bundle')
  const executable = join(extensionPath, 'Contents', 'MacOS', extensionName)
  const info = await readFile(join(extensionPath, 'Contents', 'Info.plist'), 'utf8')
  if (!info.includes('<string>com.apple.share-services</string>') || !info.includes('<string>YutongWechatShareViewController</string>')) {
    throw new Error('Invalid macOS WeChat Share Extension manifest')
  }
  if (!(await stat(executable)).isFile()) throw new Error('Missing macOS WeChat Share Extension executable')
  return extensionPath
}

export async function signMacWechatShareBundle(extensionPath, { identity, keychain, adhoc, runner = exec }) {
  if (!identity || (identity === '-') !== adhoc) throw new Error('Invalid macOS Share Extension signing identity')
  await runner('/usr/bin/codesign', ['--force', '--sign', identity,
    ...(keychain ? ['--keychain', keychain] : []),
    ...(adhoc ? ['--timestamp=none'] : ['--timestamp', '--options', 'runtime']),
    '--entitlements', join(sourceDirectory, 'entitlements.plist'), extensionPath,
  ])
  await runner('/usr/bin/codesign', ['--verify', '--strict', extensionPath])
}

export async function verifyMacWechatShareSignatures(extensionPath, appPath, { adhoc = false, runner = exec } = {}) {
  const inspect = async path => {
    const result = await runner('/usr/bin/codesign', ['-dv', '--verbose=4', path])
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    const rawTeam = /^TeamIdentifier=(.+)$/m.exec(output)?.[1]
    const team = rawTeam === 'not set' ? undefined : rawTeam
    const identifier = /^Identifier=(.+)$/m.exec(output)?.[1]
    if ((!team && !adhoc) || !identifier) throw new Error('Unable to read macOS application signature identity')
    return { team, identifier }
  }
  const [extension, app] = await Promise.all([inspect(extensionPath), inspect(appPath)])
  if ((!adhoc && !app.team) || extension.team !== app.team || extension.identifier !== 'com.yuutong.ai.WechatShare') {
    throw new Error('macOS Share Extension signature does not match the containing CSEP application')
  }
  return { teamIdentifier: app.team ?? null, extensionIdentifier: extension.identifier }
}
