import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, mkdir, realpath, writeFile } from 'node:fs/promises'
import { release } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { PYTHON_TIMEOUT_SECONDS, readPythonFile, runPythonProcess } from './python-runtime'
import type { StagedScriptLayout } from './staged-script-runtime'
import type { ScriptEngine, StagedScriptBroker } from './windows-script-broker'
import * as pythonLock from './mac-native-python.lock.json'
import * as powershellLock from './mac-native-powershell.lock.json'

const exec = promisify(execFile)
const profile = `
(version 1)
(deny default)
(deny process-fork)
(allow process-exec (literal (param "IMAGE")))
; Scripts may initiate IP connections. Keep listeners and unrelated local IPC denied.
(allow network-outbound (remote tcp) (remote udp) (control-name "com.apple.netsrc")
  (literal "/private/var/run/mDNSResponder"))
(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)) (socket-domain AF_ROUTE))
(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.dnssd.service")
  (global-name "com.apple.SystemConfiguration.DNSConfiguration")
  (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent"))
(allow file-read-data (literal "/private/etc/hosts") (literal "/private/etc/services")
  (literal "/private/etc/ssl/cert.pem") (literal "/private/var/run/resolv.conf"))
(allow file-read-metadata)
; dyld/libignition opens the root directory during startup. Never grant its descendants.
(allow file-read-data (literal "/"))
; Darwin uname(3) fails if any of these queries is denied. CPython ctypes calls it at import.
(allow sysctl-read (sysctl-name "kern.ostype") (sysctl-name "kern.hostname")
  (sysctl-name "kern.osrelease") (sysctl-name "kern.version") (sysctl-name "hw.machine"))
(allow file-read* file-map-executable
  (subpath (param "RUNTIME"))
  (subpath "/usr/lib")
  (subpath "/System/Library")
  (subpath "/System/Volumes/Preboot/Cryptexes/OS/System/Library/dyld"))
(allow file-read* (literal (param "WORK")) (subpath (param "INPUTS"))
  (subpath (param "OUTPUTS")) (subpath (param "SCRATCH"))
  (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))
(allow file-write* (subpath (param "OUTPUTS")) (subpath (param "SCRATCH")))
`

const powerShellRules = `
(allow file-read* (literal (param "PROGRAM")) (literal "/private/etc/localtime"))
; CoreCLR checks CLDR before entering the script. Apple installs versioned ICU data here.
(allow file-read-data (subpath "/usr/share/icu"))
(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name-prefix "kern.os"))
`

export function macScriptProfile(engine: ScriptEngine): string {
  return engine === 'powershell' ? profile + powerShellRules : profile
}

export function macScriptCommand(engine: ScriptEngine, layout: Pick<StagedScriptLayout, 'root' | 'scratch'>): {
  runtime: string; image: string; program: string; env: NodeJS.ProcessEnv; args: string[]
} {
  const runtime = join(layout.root, 'runtime')
  const image = join(runtime, locks[engine].executable)
  const program = join(layout.root, 'program.ps1')
  const env: NodeJS.ProcessEnv = { PATH: '', LC_ALL: 'C', HOME: layout.scratch, TMPDIR: layout.scratch }
  if (engine === 'python') return { runtime, image, program, env, args: [image, '-I', '-S', '-B', '-X', 'utf8', '-'] }
  return { runtime, image, program, args: [image, '-NoLogo', '-NoProfile', '-NonInteractive', '-File', program],
    env: { ...env, LC_ALL: 'en_US.UTF-8',
      // This fixed -File invocation is never a login shell. PowerShell 7.6.11 consumes this
      // marker before startup instead of querying kern.argmax and kern.procargs2 for argv[0].
      __PWSH_LOGIN_CHECKED: '1',
      // PowerShell starts its own IPC listener independently of the .NET diagnostic port.
      DOTNET_EnableDiagnostics: '0', POWERSHELL_DIAGNOSTICS_OPTOUT: '1',
      POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off',
      PSModulePath: join(runtime, 'Modules'), TERM: 'dumb' } }
}

const launcher = '/usr/bin/sandbox-exec'
const locks = { python: pythonLock, powershell: powershellLock }

export function macPowerShellSupported(darwinRelease: string): boolean {
  const major = darwinRelease.split('.')[0]
  return /^\d+$/.test(major) && Number(major) >= powershellLock.minimumDarwinMajor
}

async function readLockedArchive(resources: string, arch: keyof typeof pythonLock.targets, engine: ScriptEngine): Promise<Buffer> {
  const lock = locks[engine]
  const spec = lock.targets[arch]
  const archive = await readPythonFile(join(resources, lock.resource), spec.size)
  if (archive.length !== spec.size || createHash('sha256').update(archive).digest('hex') !== spec.sha256) {
    throw new Error(`The bundled macOS ${engine} archive does not match its lock.`)
  }
  return archive
}

export async function verifyMacScript(resources: string, engine: ScriptEngine): Promise<void> {
  const arch = process.arch
  if (process.platform !== 'darwin' || (arch !== 'arm64' && arch !== 'x64')) throw new Error('Unsupported macOS script host.')
  await access(launcher, constants.X_OK)
  await readLockedArchive(resources, arch, engine)
}

export function macScriptBroker(resourcesPath: string, timeoutMs = PYTHON_TIMEOUT_SECONDS * 1_000): StagedScriptBroker {
  return async (engine, code, layout, assertActive, signal, access = 'staged', launchTimeout) => {
    const arch = process.arch
    if (process.platform !== 'darwin' || (arch !== 'arm64' && arch !== 'x64') ||
        access !== 'staged' || !isAbsolute(resourcesPath) || (engine === 'powershell' && !macPowerShellSupported(release()))) {
      return { state: 'not-started', error: new Error('This macOS host does not support the requested native script mode.') }
    }
    const lock = locks[engine]
    const { runtime, image, program, env, args } = macScriptCommand(engine, layout)
    const isPowerShell = engine === 'powershell'
    try {
      assertActive()
      signal?.throwIfAborted()
      const archive = await readLockedArchive(await realpath(resourcesPath), arch, engine)
      const tar = join(layout.root, lock.resource)
      await mkdir(runtime, { mode: 0o700 })
      await writeFile(tar, archive, { flag: 'wx', mode: 0o600 })
      await exec('/usr/bin/tar', ['-xzf', tar, '-C', runtime, '--no-same-owner', '--no-same-permissions'], {
        cwd: layout.root, env: { PATH: '/usr/bin:/bin', COPYFILE_DISABLE: '1' }, timeout: 30_000, killSignal: 'SIGKILL',
      })
      if (await realpath(image) !== image || !(await lstat(image)).isFile()) throw new Error('Invalid macOS script executable.')
      if (isPowerShell) await writeFile(program, code, { flag: 'wx', mode: 0o600 })
      assertActive()
      signal?.throwIfAborted()
    } catch (error) { return { state: 'not-started', error } }
    try {
      // Only the bundled image can exec, and fork is denied. Do not publish until the launcher exits.
      const execution = await runPythonProcess(launcher, ['-p', macScriptProfile(engine),
        '-D', `IMAGE=${image}`, '-D', `RUNTIME=${runtime}`, '-D', `WORK=${layout.work}`,
        '-D', `INPUTS=${layout.inputs}`, '-D', `OUTPUTS=${layout.outputs}`, '-D', `SCRATCH=${layout.scratch}`,
        ...(isPowerShell ? ['-D', `PROGRAM=${program}`] : []), ...args],
      { cwd: layout.work, env, signal, timeoutMs: launchTimeout ?? timeoutMs, input: isPowerShell ? undefined : code })
      return { state: 'reaped', execution }
    } catch (error) { return { state: 'reap-unknown', error } }
  }
}
