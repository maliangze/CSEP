import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, mkdir, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { PYTHON_TIMEOUT_SECONDS, readPythonFile, runPythonProcess } from './python-runtime'
import type { StagedScriptBroker } from './windows-script-broker'
import * as lock from './mac-native-python.lock.json'

const exec = promisify(execFile)
export const macPythonProfile = `
(version 1)
(deny default)
(deny process-fork)
(allow process-exec (literal (param "PYTHON")))
(allow file-read-metadata)
; dyld opens the root directory during startup, not its descendants.
(allow file-read-data (literal "/"))
; CPython ctypes imports call Darwin uname(3), which requires all five queries.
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

const launcher = '/usr/bin/sandbox-exec'

async function readLockedMacPython(resources: string, arch: keyof typeof lock.targets): Promise<Buffer> {
  const spec = lock.targets[arch]
  const archive = await readPythonFile(join(resources, lock.resource), spec.size)
  if (archive.length !== spec.size || createHash('sha256').update(archive).digest('hex') !== spec.sha256) {
    throw new Error('The bundled macOS Python archive does not match its lock.')
  }
  return archive
}

export async function verifyDevelopmentMacPython(resources: string): Promise<void> {
  const arch = process.arch
  if (process.platform !== 'darwin' || (arch !== 'arm64' && arch !== 'x64')) throw new Error('Unsupported macOS Python host.')
  await access(launcher, constants.X_OK)
  await readLockedMacPython(resources, arch)
}

export function macPythonBroker(resourcesPath: string, timeoutMs = PYTHON_TIMEOUT_SECONDS * 1_000): StagedScriptBroker {
  return async (engine, code, layout, assertActive, signal, access = 'staged') => {
    const arch = process.arch
    if (process.platform !== 'darwin' || (arch !== 'arm64' && arch !== 'x64') ||
        engine !== 'python' || access !== 'staged' || !isAbsolute(resourcesPath)) {
      return { state: 'not-started', error: new Error('The macOS native runner only supports staged Python on macOS arm64/x64.') }
    }
    const runtime = join(layout.root, 'runtime')
    const python = join(runtime, lock.executable)
    const env = { PATH: '', LC_ALL: 'C', HOME: layout.scratch, TMPDIR: layout.scratch }
    try {
      assertActive()
      signal?.throwIfAborted()
      const archive = await readLockedMacPython(await realpath(resourcesPath), arch)
      const tar = join(layout.root, lock.resource)
      await mkdir(runtime, { mode: 0o700 })
      await writeFile(tar, archive, { flag: 'wx', mode: 0o600 })
      await exec('/usr/bin/tar', ['-xzf', tar, '-C', runtime, '--no-same-owner', '--no-same-permissions'], {
        cwd: layout.root, env: { PATH: '/usr/bin:/bin', COPYFILE_DISABLE: '1' }, timeout: 30_000, killSignal: 'SIGKILL',
      })
      if (await realpath(python) !== python || !(await lstat(python)).isFile()) throw new Error('Invalid native Python executable.')
      assertActive()
      signal?.throwIfAborted()
    } catch (error) { return { state: 'not-started', error } }
    try {
      // Only the bundled image can exec, and fork is denied. Do not publish until the launcher exits.
      const execution = await runPythonProcess(launcher, ['-p', macPythonProfile,
        '-D', `PYTHON=${python}`, '-D', `RUNTIME=${runtime}`, '-D', `WORK=${layout.work}`,
        '-D', `INPUTS=${layout.inputs}`, '-D', `OUTPUTS=${layout.outputs}`, '-D', `SCRATCH=${layout.scratch}`,
        python, '-I', '-S', '-B', '-X', 'utf8', '-'], { cwd: layout.work, env, signal, timeoutMs, input: code })
      return { state: 'reaped', execution }
    } catch (error) { return { state: 'reap-unknown', error } }
  }
}
