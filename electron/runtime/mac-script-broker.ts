import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, mkdir, realpath, writeFile } from 'node:fs/promises'
import { release } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { logger } from '../common/logger'
import { PythonFileError, pythonDirectory, pythonFileIdentity, pythonTreeBudget, scanPythonTree } from '../data/python-file-tree'
import { ScopePath, type TaskOwnerScope } from '../data/scope-path'
import { macDirectJournalDirectory } from '../data/mac-direct-account'
import { readMacProfiles } from '../data/mac-direct-profiles'
import { verifyMacStorage } from '../data/mac-direct-storage'
import { macDirectJournal, withMacDirectLease } from './mac-direct-lease'
import { checkMacPreparationSpace, waitForMacExtraction, withMacPreparation } from './mac-script-preparation'
import { PYTHON_TIMEOUT_SECONDS, readPythonFile, ReapedWorkspaceError, runPythonProcess, ScriptNotStartedError } from './python-runtime'
import { boundedScriptTimeout, validScriptJobTimeout } from './script-run-limits'
import type { ScriptExecutionResult } from './script-execution'
import type { StagedScriptLaunch, StagedScriptLayout } from './staged-script-runtime'
import type { ScriptEngine, StagedScriptBroker } from './windows-script-broker'
import * as pythonLock from './mac-native-python.lock.json'
import * as powershellLock from './mac-native-powershell.lock.json'

const log = logger.child('mac-script-broker')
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

// Only the host supplies this root. Keep the staging tree, app data and resources
// completely outside it, so direct I/O never broadens the base profile there.
const directoryProfile = `
(allow file-read-data file-write-data file-write-create file-write-unlink
  (require-all (subpath (param "FILES"))
    (require-not (literal (param "FILES")))
    (require-not (regex #"/[.]"))
    (require-not (regex #"/[Ll][Ii][Bb][Rr][Aa][Rr][Yy](/|$)"))))
`

// File operations only. Keep the default process, executable mapping and IPC restrictions.
// The base profile still grants this run its own scratch and output directories.
const fullLocalProfile = `
(allow file-read-data (require-all (subpath "/") (require-not (subpath "/dev"))))
(allow file-write-data file-write-create file-write-unlink
  (require-all (subpath "/")
    (require-not (subpath "/dev"))
    (require-not (subpath "/System"))
    (require-not (subpath "/bin"))
    (require-not (subpath "/sbin"))
    (require-not (subpath "/private/etc"))
    (require-not (subpath (param "STAGING")))
    (require-not (subpath (param "JOURNAL")))
    (require-not (subpath (param "RESOURCES")))))
`

export interface MacDirectRoots {
  readonly userDataDir: string
  readonly owner: Readonly<TaskOwnerScope>
  readonly filesRoot: string
  readonly filesIdentity: string
  readonly resources: string
  readonly resourcesIdentity: string
  readonly registryProof: string
  /** Only isolated host fixtures provide a separate account directory. */
  readonly journalDirectory: string
}

function macDirectRootAllowed(path: string): boolean {
  return path.split(/[\\/]/).every(part => !part.startsWith('.') && part.normalize('NFC').toLowerCase() !== 'library')
}

const invalidScope = () => new PythonFileError('PATH_DENIED', 'Invalid macOS direct file scope.')

// Never expose host paths from stat, access or directory enumeration to the script caller.
async function checkedScope<T>(signal: AbortSignal | undefined, check: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted()
  try {
    const result = await check()
    signal?.throwIfAborted()
    return result
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof PythonFileError && error.code === 'INPUT_LIMIT_EXCEEDED') throw error
    throw invalidScope()
  }
}

async function checkDirectDirectory(filesRoot: string, expected: string | undefined, signal?: AbortSignal): Promise<string> {
  if (!macDirectRootAllowed(filesRoot) || !isAbsolute(filesRoot) || dirname(filesRoot) === filesRoot) throw invalidScope()
  const identity = pythonFileIdentity(await pythonDirectory(filesRoot))
  if (expected !== undefined && identity !== expected) throw invalidScope()
  signal?.throwIfAborted()
  // A host-side prerequisite only. Seatbelt, privacy controls and individual file permissions still apply.
  await access(filesRoot, constants.R_OK | constants.W_OK | constants.X_OK)
  return identity
}

async function verifyDirectScope(roots: MacDirectRoots, inventory: Awaited<ReturnType<typeof readMacProfiles>>,
  signal?: AbortSignal): Promise<void> {
  if (inventory.proof !== roots.registryProof) throw invalidScope()
  await verifyMacStorage(inventory.profiles, roots.filesRoot, [roots.journalDirectory, roots.resources], signal)
  await scanPythonTree(roots.filesRoot, { account: pythonTreeBudget('input'), signal })
  await checkDirectDirectory(roots.filesRoot, roots.filesIdentity, signal)
  if (pythonFileIdentity(await pythonDirectory(roots.resources)) !== roots.resourcesIdentity) throw invalidScope()
  // A registration may arrive while walking a large tree.
  const after = await readMacProfiles(roots.journalDirectory, roots.userDataDir, signal)
  if (after.proof !== roots.registryProof) throw invalidScope()
}

export async function captureMacDirectRoots(userDataDir: string, filesRoot: string, owner: TaskOwnerScope, resources: string,
  journalDirectory = macDirectJournalDirectory(), signal?: AbortSignal): Promise<MacDirectRoots> {
  const scope = Object.freeze({ ...owner })
  return checkedScope(signal, async () => {
    if (!isAbsolute(resources) || dirname(resources) === resources) throw invalidScope()
    const resourcesIdentity = pythonFileIdentity(await pythonDirectory(resources))
    const inventory = await readMacProfiles(journalDirectory, userDataDir, signal)
    const filesIdentity = await checkDirectDirectory(filesRoot, undefined, signal)
    const roots = Object.freeze({ userDataDir, journalDirectory, registryProof: inventory.proof,
      filesRoot, owner: scope, filesIdentity, resources, resourcesIdentity })
    await verifyDirectScope(roots, inventory, signal)
    return roots
  })
}

export async function macDirectParameters(roots: MacDirectRoots, resources: string, stage: string, signal?: AbortSignal): Promise<string[]> {
  return checkedScope(signal, async () => {
    const { filesRoot, userDataDir } = roots
    const paths = new ScopePath(userDataDir)
    if (!/^[a-f0-9]{32}$/u.test(basename(stage)) || dirname(stage) !== join(paths.scriptStagingScopeDir(roots.owner), 'active')) throw invalidScope()
    if (resources !== roots.resources) throw invalidScope()
    for (const path of [userDataDir, stage]) {
      if (!isAbsolute(path) || dirname(path) === path) throw invalidScope()
      await pythonDirectory(path)
    }
    await checkDirectDirectory(filesRoot, roots.filesIdentity, signal)
    const inventory = await readMacProfiles(roots.journalDirectory, userDataDir, signal)
    await verifyDirectScope(roots, inventory, signal)
    return ['-D', `FILES=${filesRoot}`]
  })
}

/** Sample only while the interpreter owns the lease. Never infer process exit from a failed check. */
export async function runGuardedMacDirect(signal: AbortSignal | undefined, verify: () => Promise<void>,
  run: (signal: AbortSignal) => Promise<ScriptExecutionResult>): Promise<StagedScriptLaunch> {
  const invalid = new AbortController()
  const active = signal ? AbortSignal.any([signal, invalid.signal]) : invalid.signal
  const failure = (): StagedScriptLaunch => ({ state: 'reaped-failed',
    error: new PythonFileError('PATH_DENIED', 'The direct script file scope changed or could not be verified.') })
  let pending: Promise<void> | undefined
  let stopped = false, overdue = false
  const sample = () => {
    if (stopped || active.aborted) return
    if (pending) { overdue = true; return }
    overdue = false
    timer = setTimeout(sample, 250)
    pending = Promise.resolve().then(verify).catch(() => {
      if (!active.aborted) invalid.abort()
    }).finally(() => {
      pending = undefined
      if (overdue) sample()
    })
  }
  let timer = setTimeout(sample, 250)
  let execution: ScriptExecutionResult
  try {
    execution = await run(active)
  } catch (error) {
    return macScriptExecutionFailure(error)
  } finally {
    stopped = true
    clearTimeout(timer)
    await pending
  }
  if (invalid.signal.aborted) return failure()
  // Short scripts may finish before the first sample. Drain checks before releasing either record.
  if (execution.status === 'finished' && execution.exitCode === 0) {
    try { await verify() } catch { return failure() }
  }
  return { state: 'reaped', execution }
}

const powerShellRules = `
(allow file-read* (literal (param "PROGRAM")) (literal "/private/etc/localtime"))
; CoreCLR checks CLDR before entering the script. Apple installs versioned ICU data here.
(allow file-read-data (subpath "/usr/share/icu"))
(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name-prefix "kern.os"))
`

export function macScriptProfile(engine: ScriptEngine, access: 'staged' | 'full-local' | 'directory' = 'staged'): string {
  const base = engine === 'powershell' ? profile + powerShellRules : profile
  return access === 'directory' ? base + directoryProfile : access === 'full-local' ? base + fullLocalProfile : base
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

async function readLockedArchive(resources: string, arch: keyof typeof pythonLock.targets, engine: ScriptEngine,
  beforeDigest?: () => void): Promise<Buffer> {
  const lock = locks[engine]
  const spec = lock.targets[arch]
  const archive = await readPythonFile(join(resources, lock.resource), spec.size)
  beforeDigest?.()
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

type MacDirectHost = MacDirectRoots | { userDataDir: string; journalDirectory?: string }

export function macScriptBroker(resourcesPath: string, timeoutMs = PYTHON_TIMEOUT_SECONDS * 1_000, direct?: MacDirectHost): StagedScriptBroker {
  const staged = prepareMacScript(resourcesPath, timeoutMs)
  return async (...args) => {
    const [, , layout, , , access, , lifecycle, remainingScheduledTime] = args
    if (access !== 'full-local' || !direct) return staged(...args)
    // Only interactive full-local conversation jobs can hand off.
    if (process.platform !== 'darwin' || (lifecycle && ('filesRoot' in direct || remainingScheduledTime))) {
      return { state: 'not-started', error: new Error('Unsupported direct script host.') }
    }
    let journal: ReturnType<typeof macDirectJournal>
    try { journal = macDirectJournal(direct.journalDirectory) }
    catch { return { state: 'not-started', error: new Error('Cannot locate the macOS direct script journal.') } }
    return withMacDirectLease(journal, direct.userDataDir, layout.root, verify =>
      prepareMacScript(resourcesPath, timeoutMs, { ...direct, journalDirectory: journal.directory, verify })(...args))
  }
}

function prepareMacScript(resourcesPath: string, timeoutMs: number,
  direct?: MacDirectHost & { journalDirectory: string; verify(): Promise<void> }): StagedScriptBroker {
  return async (engine, code, layout, assertActive, signal, access = 'staged', launchTimeout, lifecycle, remainingScheduledTime) => {
    const arch = process.arch
    if (!validScriptJobTimeout(launchTimeout ?? timeoutMs)) {
      return { state: 'not-started', error: new Error('Invalid script execution deadline.') }
    }
    const directory = direct && 'filesRoot' in direct ? direct : undefined
    if (process.platform !== 'darwin' || (arch !== 'arm64' && arch !== 'x64') ||
        (access !== 'staged' && !(access === 'full-local' && direct && (!lifecycle || !directory && !remainingScheduledTime) &&
          (process.geteuid?.() ?? 0) > 0)) || !isAbsolute(resourcesPath) ||
        (engine === 'powershell' && !macPowerShellSupported(release()))) {
      return { state: 'not-started', error: new Error('This macOS host does not support the requested native script mode.') }
    }
    let parameters: string[] = []
    const lock = locks[engine]
    const { runtime, image, program, env, args } = macScriptCommand(engine, layout)
    const isPowerShell = engine === 'powershell'
    let phase = 'queue', started = performance.now()
    const advance = (next: string) => {
      const now = performance.now()
      try {
        log.info('Native script timing', { engine, arch, phase, elapsedMs: Math.round(now - started), failed: next === 'failed' })
      } catch { /* Diagnostics must not affect launch or cleanup. */ }
      phase = next
      started = now
    }
    try {
      const deadline = AbortSignal.timeout(boundedScriptTimeout(60_000, remainingScheduledTime))
      const preparation = signal ? AbortSignal.any([deadline, signal]) : deadline
      await withMacPreparation(preparation, async () => {
        assertActive()
        advance('read')
        const archive = await readLockedArchive(await realpath(resourcesPath), arch, engine, () => {
          preparation.throwIfAborted()
          advance('digest')
        })
        preparation.throwIfAborted()
        advance('capacity')
        await checkMacPreparationSpace(layout.root, archive)
        preparation.throwIfAborted()
        advance('write')
        const tar = join(layout.root, lock.resource)
        await mkdir(runtime, { mode: 0o700 })
        await writeFile(tar, archive, { flag: 'wx', mode: 0o600, signal: preparation })
        assertActive()
        preparation.throwIfAborted()
        advance('extract')
        const extraction = AbortSignal.any([preparation, AbortSignal.timeout(boundedScriptTimeout(30_000, remainingScheduledTime))])
        const child = spawn('/usr/bin/tar', ['-xzf', tar, '-C', runtime, '--no-same-owner', '--no-same-permissions'], {
          cwd: layout.root, env: { PATH: '/usr/bin:/bin', COPYFILE_DISABLE: '1' }, stdio: 'ignore',
        })
        await waitForMacExtraction(child, extraction)
        advance('validate')
        if (await realpath(image) !== image || !(await lstat(image)).isFile()) throw new Error('Invalid macOS script executable.')
        if (isPowerShell) await writeFile(program, code, { flag: 'wx', mode: 0o600, signal: preparation })
      })
      if (access === 'full-local' && direct) {
        await direct.verify()
        parameters = directory ? await macDirectParameters(directory, resourcesPath, layout.root, preparation)
          : ['-D', `STAGING=${await realpath(join(direct.userDataDir, 'script-staging'))}`,
            '-D', `JOURNAL=${await realpath(direct.journalDirectory)}`, '-D', `RESOURCES=${await realpath(resourcesPath)}`]
      }
      launchTimeout = boundedScriptTimeout(launchTimeout ?? timeoutMs, remainingScheduledTime)
      assertActive()
      preparation.throwIfAborted()
    } catch (error) {
      advance('failed')
      return { state: 'not-started', error }
    }
    try {
      advance('execute')
      // Only the bundled image can exec, and fork is denied. Do not publish until the launcher exits.
      const run = (runSignal?: AbortSignal) => runPythonProcess(launcher, ['-p', macScriptProfile(engine, directory ? 'directory' : access),
        '-D', `IMAGE=${image}`, '-D', `RUNTIME=${runtime}`, '-D', `WORK=${layout.work}`,
        '-D', `INPUTS=${layout.inputs}`, '-D', `OUTPUTS=${layout.outputs}`, '-D', `SCRATCH=${layout.scratch}`,
        ...parameters, ...(isPowerShell ? ['-D', `PROGRAM=${program}`] : []), ...args],
      { cwd: layout.work, env, signal: runSignal, timeoutMs: launchTimeout!, input: isPowerShell ? undefined : code, lifecycle })
      const result: StagedScriptLaunch = access === 'full-local' && direct
        ? await runGuardedMacDirect(signal, async () => {
          assertActive()
          if (directory) await macDirectParameters(directory, resourcesPath, layout.root, signal)
          await direct.verify()
          assertActive()
        }, run)
        : { state: 'reaped', execution: await run(signal) }
      advance(result.state === 'reaped' ? 'done' : 'failed')
      return result
    } catch (error) {
      advance('failed')
      return macScriptExecutionFailure(error)
    }
  }
}

export function macScriptExecutionFailure(error: unknown): { state: 'not-started' | 'reaped-failed' | 'reap-unknown'; error: unknown } {
  if (error instanceof ScriptNotStartedError) return { state: 'not-started', error }
  return { state: error instanceof ReapedWorkspaceError ? 'reaped-failed' : 'reap-unknown', error }
}
