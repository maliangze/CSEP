import { lstat, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { pythonArchiveBytes, verifyPythonArchive } from './python-runtime-packaging.mjs'
import lock from '../electron/runtime/mac-native-python.lock.json' with { type: 'json' }
import powershellLock from '../electron/runtime/mac-native-powershell.lock.json' with { type: 'json' }

export async function stageMacNativePython(resources, arch) {
  if (!isAbsolute(resources) || !Object.hasOwn(lock.targets, arch)) throw new Error('Expected absolute macOS resources and arm64/x64.')
  const target = lock.targets[arch]
  const archive = `cpython-${lock.version}+${lock.release}-${target.triple}-install_only_stripped.tar.gz`
  const spec = { ...target, archive, url: `https://github.com/astral-sh/python-build-standalone/releases/download/${lock.release}/${encodeURIComponent(archive)}` }
  const bytes = await pythonArchiveBytes(spec)
  verifyPythonArchive(spec, bytes)
  // Keep the verified archive opaque to builder signing; the launcher verifies it again before extraction.
  await writeFile(join(resources, lock.resource), bytes, { flag: 'wx' })
}

export async function stageMacNativePowerShell(resources, arch) {
  if (!isAbsolute(resources) || !Object.hasOwn(powershellLock.targets, arch)) throw new Error('Expected absolute macOS resources and arm64/x64.')
  const { version, resource, targets } = powershellLock
  const archive = `powershell-${version}-osx-${arch}.tar.gz`
  const spec = { ...targets[arch], archive, url: `https://github.com/PowerShell/PowerShell/releases/download/v${version}/${archive}` }
  const bytes = await pythonArchiveBytes(spec)
  verifyPythonArchive(spec, bytes)
  await writeFile(join(resources, resource), bytes, { flag: 'wx' })
}

function macPackageTarget(context) {
  if (context.electronPlatformName !== 'darwin') return
  const arch = context.arch === 1 ? 'x64' : context.arch === 3 ? 'arm64' : undefined
  if (!arch) throw new Error('The macOS native script runtimes require a single arm64 or x64 package.')
  const resources = resolve(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
  return { arch, resources }
}

export async function afterMacNativePythonPack(context) {
  const target = macPackageTarget(context)
  if (target) await Promise.all([stageMacNativePython(target.resources, target.arch), stageMacNativePowerShell(target.resources, target.arch)])
}

export async function verifyMacNativePythonPack(context) {
  const target = macPackageTarget(context)
  if (!target) return
  await verifyMacScriptArchives(target, lock, powershellLock)
}

export async function verifyMacScriptArchives(target, python, powershell) {
  const archives = [[python, 'Python'], [powershell, 'PowerShell']].map(([pin, engine]) => ({
    file: join(target.resources, pin.resource), spec: { ...pin.targets[target.arch], archive: pin.resource }, engine,
  }))
  for (const { file, spec, engine } of archives) {
    const info = await lstat(file)
    if (!info.isFile() || info.nlink !== 1 || info.size !== spec.size) throw new Error(`Invalid packaged macOS ${engine} archive.`)
  }
  for (const { file, spec } of archives) verifyPythonArchive(spec, await readFile(file))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await Promise.all([stageMacNativePython(process.argv[2], process.arch), stageMacNativePowerShell(process.argv[2], process.arch)])
}
