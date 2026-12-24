import { realpath } from 'node:fs/promises'
import { release } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { logger } from '../common/logger'
import { redactText } from '../common/redact'
import type { TaskToolPolicy } from './run-types'
import { PYTHON_FILE_LIMIT, PYTHON_TIMEOUT_SECONDS, pythonGuestFilename, readPythonFile, type runPython } from './python-runtime'
import { prepareStagedScript, runStagedScript, type StagedScriptLaunch } from './staged-script-runtime'
import { readDevelopmentWindowsScriptPins, supportsWindowsScriptLifecycle, windowsScriptBroker, type ScriptEngine, type ScriptFileAccess, type StagedScriptBroker } from './windows-script-broker'
import type { ScriptJobExecutionContext } from './script-job-manager'
import type { TaskManager } from './task-manager'
import { allowsScheduledNativeScripts } from './file-tool-policy'
import { captureMacDirectRoots, macPowerShellSupported, macScriptBroker, verifyMacScript, type MacDirectRoots } from './mac-script-broker'
import { boundedScriptTimeout } from './script-run-limits'
import { macDirectJournal } from './mac-direct-lease'

const log = logger.child('script-runtime')

type DirectEntry = 'conversation' | 'arrangement' | 'scheduled'
interface MacDirectAdmission {
  readonly roots: MacDirectRoots
  readonly session: AbortSignal
  readonly signal: AbortSignal
}

// Host-only, one live or pending directory per entry. Never transfer an old callback to a new grant.
export class MacDirectGrants {
  private readonly entries = new Map<DirectEntry, { cancel: AbortController; admission?: MacDirectAdmission }>()

  constructor(private readonly manager: Pick<TaskManager, 'getCurrentUserScope' | 'captureCurrentScopeSignal'>,
    private readonly userDataDir: string, private readonly resources: string, private readonly journalDirectory?: string) {}

  revoke(entry: DirectEntry): void {
    const previous = this.entries.get(entry)
    this.entries.delete(entry)
    previous?.cancel.abort()
  }

  async authorize(entry: DirectEntry, filesRoot: string): Promise<void> {
    await this.select(entry, async () => filesRoot)
  }

  // Reserve before opening the host picker. A late reply must never authorize a new session.
  async select(entry: DirectEntry, choose: () => Promise<string | undefined>): Promise<boolean> {
    const session = this.manager.captureCurrentScopeSignal()
    const owner = this.manager.getCurrentUserScope()
    if (!owner) throw new Error('No active session for a direct script grant.')
    const previous = this.entries.get(entry)
    const cancel = new AbortController()
    const signal = AbortSignal.any([session, cancel.signal])
    const slot: { cancel: AbortController; admission?: MacDirectAdmission } = { cancel }
    this.entries.set(entry, slot)
    const clear = () => { if (this.entries.get(entry) === slot) this.entries.delete(entry) }
    signal.addEventListener('abort', clear, { once: true })
    previous?.cancel.abort()
    try {
      signal.throwIfAborted()
      const filesRoot = await choose()
      signal.throwIfAborted()
      if (filesRoot === undefined) {
        cancel.abort()
        return false
      }
      if (!this.matchesSession({ owner }, session)) throw new Error('The direct script session changed.')
      const roots = await captureMacDirectRoots(this.userDataDir, filesRoot, owner, this.resources, this.journalDirectory, signal)
      signal.throwIfAborted()
      if (this.entries.get(entry) !== slot || !this.matchesSession(roots, session)) throw new Error('The direct script session changed.')
      slot.admission = Object.freeze({ roots, session, signal })
      return true
    } catch (error) {
      clear()
      cancel.abort()
      throw error
    }
  }

  private matchesSession(roots: Pick<MacDirectRoots, 'owner'>, session: AbortSignal): boolean {
    const current = this.manager.getCurrentUserScope()
    return !session.aborted && !!current && current.enterpriseId === roots.owner.enterpriseId &&
      current.memberId === roots.owner.memberId && this.manager.captureCurrentScopeSignal() === session
  }

  current(entry: DirectEntry, manager: ScriptStagingAuthority, resources: string): MacDirectAdmission | undefined {
    const admission = this.entries.get(entry)?.admission
    if (!admission || admission.signal.aborted || manager !== this.manager || resources !== this.resources ||
        !this.matchesSession(admission.roots, admission.session)) return undefined
    return admission
  }
}

interface ConversationScriptTurn {
  readonly directEntry?: DirectEntry
  readonly policy?: TaskToolPolicy
  readonly assertCurrent?: () => void
  readonly signal: AbortSignal
  readonly onReapUnknown?: () => void
  readonly remainingScheduledTime?: () => number
}

interface PreparedConversationScript {
  run: (context: ScriptJobExecutionContext) => Promise<import('./script-execution').ScriptExecutionResult>
  discard: () => Promise<void>
}
type ConversationScriptOptions = NonNullable<Parameters<typeof runPython>[3]>
interface ConversationScriptJobInput extends Pick<ConversationScriptOptions, 'inputs' | 'inputDirectories'> {
  code: string
  signal?: AbortSignal
  assertJobCurrent: () => void
  visitOutputs?: (root: string, context: ScriptJobExecutionContext) => Promise<void>
}
export type ConversationScriptExecution = typeof runPython & {
  prepareJob?: (input: ConversationScriptJobInput) => Promise<PreparedConversationScript>
}
export type ConversationScriptBackend = ((turn: ConversationScriptTurn) => ConversationScriptExecution | undefined) & {
  readonly directArrangement?: boolean
}
export type ConversationPythonBackend = ConversationScriptBackend

type ScriptStagingAuthority = Pick<TaskManager, 'allocateActiveScriptStaging'> &
  Partial<Pick<TaskManager, 'acquireDirectScriptLease' | 'getCurrentUserScope' | 'captureCurrentScopeSignal'>>
const directStopUnconfirmed = () => new Error('An earlier full-local script could not be confirmed stopped. Check existing files and verify termination before retrying.')
const directExecutions = new WeakMap<ScriptStagingAuthority, 'running' | 'unknown'>()

// Direct scripts can address the same files even when their workspaces differ. Serialize
// their interpreters, not their conversations or the managed publication that follows.
function withDirectScriptLease(manager: ScriptStagingAuthority, launch: StagedScriptBroker, mac?: { journalDirectory?: string }): StagedScriptBroker {
  return async (...args) => {
    const [, , layout, assertActive, signal, access] = args
    if (access !== 'full-local') return launch(...args)
    try {
      while (directExecutions.get(manager) === 'running') await delay(100, undefined, { signal })
      signal?.throwIfAborted()
      assertActive()
      if (directExecutions.get(manager) === 'unknown') {
        throw directStopUnconfirmed()
      }
    } catch (error) { return { state: 'not-started', error } }
    directExecutions.set(manager, 'running')
    let release: (() => Promise<void>) | undefined
    let safeToRelease = true
    let reply: StagedScriptLaunch | undefined
    try {
      try {
        if (!manager.acquireDirectScriptLease) throw new Error('Direct script storage unavailable.')
        release = await manager.acquireDirectScriptLease(layout.root, mac ? macDirectJournal(mac.journalDirectory).encodeLocal : undefined)
      } catch (error) {
        return { state: 'not-started', error: (error as NodeJS.ErrnoException)?.code === 'EEXIST' ? directStopUnconfirmed()
          : new Error('Cannot reserve full-local script execution. Check application storage and permissions.') }
      }
      try { assertActive(); signal?.throwIfAborted() }
      catch (error) {
        reply = { state: 'not-started', error }
        return reply
      }
      safeToRelease = false
      reply = { ...await launch(...args) }
      safeToRelease = !reply.retainStage && (reply.state === 'not-started' || reply.state === 'reaped' || reply.state === 'reaped-failed')
      return reply
    } finally {
      if (safeToRelease && release) {
        try { await release() }
        catch {
          safeToRelease = false
          if (reply) reply.retainStage = true
          try { log.warn('Could not release the direct script lease') } catch { /* Preserve the broker result. */ }
        }
      }
      if (safeToRelease) directExecutions.delete(manager)
      else directExecutions.set(manager, 'unknown')
    }
  }
}

export function internalScheduledScriptBackends(options: InternalScriptOptions, isolatedCandidate: boolean,
  manager: Pick<TaskManager, 'allocateActiveScriptStaging'>) {
  if (!isolatedCandidate) return undefined
  const launch = internalScriptBroker(options)
  return launch && bindScheduledScriptBackends(manager, launch)
}

export function bindConversationScriptBackend(manager: ScriptStagingAuthority, launch: StagedScriptBroker, engine: ScriptEngine,
  lifecycle = false): ConversationScriptBackend {
  return bindStagedScriptBackend(manager, launch, engine, false, lifecycle)
}

export function bindScheduledScriptBackends(manager: Pick<TaskManager, 'allocateActiveScriptStaging'>, launch: StagedScriptBroker): Record<ScriptEngine, ConversationScriptBackend> {
  return { python: bindStagedScriptBackend(manager, launch, 'python', true), powershell: bindStagedScriptBackend(manager, launch, 'powershell', true) }
}

function nativeAccess(policy: TaskToolPolicy, scheduled: boolean): ScriptFileAccess | undefined {
  if (scheduled ? !allowsScheduledNativeScripts(policy) : policy.unattended) return undefined
  if (policy.allowedPaths.length || policy.deniedPaths.length) return undefined
  if (policy.fileAccess === 'workspace') return 'staged'
  if (policy.fileAccess === 'local' && policy.preset === 'workspace-edit' && !policy.confirmFileWrites &&
      policy.allowedTools.includes('read') && policy.allowedTools.includes('write')) return 'full-local'
  return undefined
}

interface ScriptJobScope {
  signal: AbortSignal
  assertCurrent(): void
}

function bindStagedScriptBackend(manager: ScriptStagingAuthority, broker: StagedScriptBroker, engine: ScriptEngine,
  scheduled: boolean, lifecycle = false, mac?: { journalDirectory?: string; jobScope?: ScriptJobScope }): ConversationScriptBackend {
  return ({ policy, assertCurrent: checkTurn, signal: turnSignal, onReapUnknown, remainingScheduledTime }) => {
    if (!checkTurn || !policy || (scheduled && !onReapUnknown)) return undefined
    const access = nativeAccess(policy, scheduled)
    if (!access) return undefined
    const assertPolicy = () => {
      if (nativeAccess(policy, scheduled) !== access) throw new Error('The script file access policy changed.')
    }
    const assertCurrent = () => { checkTurn(); assertPolicy() }
    const launch = withDirectScriptLease(manager, (kind, code, layout, assertActive, signal, mode, timeout, lifecycle) => {
      try {
        if (remainingScheduledTime) timeout = boundedScriptTimeout(timeout ?? PYTHON_TIMEOUT_SECONDS * 1000, remainingScheduledTime)
      } catch (error) { return Promise.resolve({ state: 'not-started', error }) }
      return broker(kind, code, layout, assertActive, signal, mode, timeout, lifecycle, remainingScheduledTime)
    }, mac)
    const execute: ConversationScriptExecution = async (_executable, code, toolSignal, { inputs, inputDirectories, visitOutputs, binaryOutput, outputs, timeoutMs } = {}) => {
      const signal = toolSignal ? AbortSignal.any([turnSignal, toolSignal]) : turnSignal
      if (outputs?.length || binaryOutput !== undefined && (engine !== 'python' || visitOutputs || !pythonGuestFilename(binaryOutput))) {
        throw new Error('Invalid staged script output declaration.')
      }
      assertCurrent()
      signal.throwIfAborted()
      const staging = await manager.allocateActiveScriptStaging()
      const assertActive = () => { assertCurrent(); staging.assertActive() }
      const { execution, output: binaryFile } = await runStagedScript({ ...staging, assertActive, inputs, inputDirectories, signal,
        async launch(layout, runSignal) {
          try {
            const result = await launch(engine, code, layout, assertActive, runSignal, access, timeoutMs)
            if (result.state === 'reap-unknown') onReapUnknown?.()
            return result
          } catch (error) {
            onReapUnknown?.()
            throw error
          }
        },
        async collect({ outputs: directory }) {
          await visitOutputs?.(directory)
          return binaryOutput === undefined ? undefined : readPythonFile(join(directory, binaryOutput), PYTHON_FILE_LIMIT)
        },
      })
      return { ...execution, stdout: redactText(execution.stdout, 16 * 1024), stderr: redactText(execution.stderr, 16 * 1024),
        files: new Map(), ...(binaryFile === undefined ? {} : { binaryFile }) }
    }
    if (lifecycle && !scheduled) execute.prepareJob = async input => {
      assertCurrent()
      input.signal?.throwIfAborted()
      const staging = await manager.allocateActiveScriptStaging()
      const stage = await prepareStagedScript({ root: staging.root, signal: input.signal, inputs: input.inputs,
        inputDirectories: input.inputDirectories, assertActive: () => { assertCurrent(); staging.assertActive() } })
      return managedStagedExecution(stage, launch, engine, access, () => { staging.assertActive(); assertPolicy() }, input, mac?.jobScope)
    }
    return execute
  }
}

function managedStagedExecution(stage: Awaited<ReturnType<typeof prepareStagedScript>>, launch: StagedScriptBroker, engine: ScriptEngine, access: ScriptFileAccess,
  assertScope: () => void, { code, assertJobCurrent, visitOutputs }: ConversationScriptJobInput, jobScope?: ScriptJobScope): PreparedConversationScript {
  const assertActive = () => { assertScope(); jobScope?.assertCurrent(); assertJobCurrent() }
  return { discard: stage.discard, async run(context) {
    const signal = jobScope ? AbortSignal.any([context.signal, jobScope.signal]) : context.signal
    const { execution } = await stage.execute({ assertActive, signal, async launch(layout, signal) {
      let reply: StagedScriptLaunch
      try { reply = await launch(engine, code, layout, assertActive, signal, access, context.timeoutMs, context) }
      catch (error) { context.reapUnknown(); throw error }
      if (reply.state === 'reap-unknown') context.reapUnknown()
      if (reply.state === 'reaped-failed') context.reapedFailed()
      if (reply.state === 'reaped') context.reaped(reply.execution, !!visitOutputs)
      return reply
    }, collect: ({ outputs }) => visitOutputs?.(outputs, context) ?? Promise.resolve() })
    return execution
  } }
}

export function bindConversationPythonBackend(manager: ScriptStagingAuthority, launch: StagedScriptBroker): ConversationPythonBackend {
  return bindConversationScriptBackend(manager, launch, 'python')
}

export function macScriptBackends(manager: ScriptStagingAuthority, resourcesPath: string,
  powershell = macPowerShellSupported(release()), direct?: MacDirectGrants) {
  const launch = macScriptBroker(resourcesPath)
  const currentGrant = (entry: DirectEntry) => direct?.current(entry, manager, resourcesPath)
  const backend = (engine: ScriptEngine, scheduled: boolean): ConversationScriptBackend => {
    const staged = bindStagedScriptBackend(manager, launch, engine, scheduled, !scheduled)
    const select: ConversationScriptBackend = turn => {
      if (turn.policy?.fileAccess === 'workspace') return turn.directEntry ? undefined : staged(turn)
      const entry = turn.directEntry
      const grant = entry && currentGrant(entry)
      if (!entry || !grant || scheduled !== (entry === 'scheduled') || scheduled && !turn.remainingScheduledTime ||
          !manager.acquireDirectScriptLease || !turn.assertCurrent || turn.policy?.fileAccess !== 'local' ||
          turn.policy.applicationDataRoot !== grant.roots.userDataDir || turn.signal.aborted) return undefined
      const { roots } = grant
      const current = turn.assertCurrent
      const assertCurrent = () => {
        current()
        turn.signal.throwIfAborted()
        if (currentGrant(entry) !== grant || turn.directEntry !== entry ||
            turn.policy?.fileAccess !== 'local' || turn.policy.applicationDataRoot !== roots.userDataDir ||
            (scheduled ? !allowsScheduledNativeScripts(turn.policy) : turn.policy.unattended) || turn.policy.confirmFileWrites || turn.policy.preset !== 'workspace-edit' ||
            turn.policy.allowedPaths.length || turn.policy.deniedPaths.length || !turn.policy.allowedTools.includes('read') ||
            !turn.policy.allowedTools.includes('write')) throw new Error('The direct script grant is no longer active.')
      }
      if (turn.policy.preset !== 'workspace-edit') return undefined
      // Direct grants expire with the turn and must never become background jobs.
      return bindStagedScriptBackend(manager, macScriptBroker(resourcesPath, undefined, roots), engine, scheduled, false, roots)({
        ...turn, assertCurrent, signal: AbortSignal.any([turn.signal, grant.signal]),
      })
    }
    if (!scheduled && direct) Object.defineProperty(select, 'directArrangement', { get: () => !!currentGrant('arrangement') })
    return select
  }
  const pair = (scheduled: boolean) => ({ python: backend('python', scheduled), powershell: powershell ? backend('powershell', scheduled) : undefined })
  return { conversation: pair(false), scheduled: pair(true) }
}

type AvailableScripts = Partial<Record<ScriptEngine, ConversationScriptBackend>>

function macInteractiveBackend(manager: ScriptStagingAuthority, resources: string, engine: ScriptEngine,
  staged: ConversationScriptBackend, journalDirectory?: string): ConversationScriptBackend {
  if (!manager.acquireDirectScriptLease || !manager.captureCurrentScopeSignal) return staged
  const captureSession = manager.captureCurrentScopeSignal.bind(manager)
  const select: ConversationScriptBackend = turn => {
    if (turn.policy?.fileAccess !== 'local') return staged(turn)
    const { policy, assertCurrent, directEntry } = turn
    const userDataDir = policy.applicationDataRoot
    if (!userDataDir || !isAbsolute(userDataDir) || !assertCurrent || turn.signal.aborted ||
        (directEntry !== 'conversation' && directEntry !== 'arrangement') || nativeAccess(policy, false) !== 'full-local') return undefined
    const session = captureSession()
    if (session.aborted) return undefined
    const host = { userDataDir, journalDirectory }
    const jobScope = { signal: session, assertCurrent() {
      session.throwIfAborted()
      if (policy.applicationDataRoot !== userDataDir || captureSession() !== session) throw new Error('The script session changed.')
    } }
    // Only existing conversation jobs detach. Arrangement turns stay attached.
    return bindStagedScriptBackend(manager, macScriptBroker(resources, undefined, host), engine, false,
      directEntry === 'conversation', { ...host, jobScope })({
      ...turn, signal: AbortSignal.any([turn.signal, session]), assertCurrent() {
        assertCurrent()
        jobScope.assertCurrent()
      },
    })
  }
  return Object.assign(select, { directArrangement: true })
}

export async function verifiedMacScriptBackends(manager: ScriptStagingAuthority, resourcesPath: string,
  supported = macPowerShellSupported(release()), verify = verifyMacScript, journalDirectory?: string): Promise<{
  conversation: AvailableScripts; scheduled?: AvailableScripts
}> {
  const backends = macScriptBackends(manager, resourcesPath, supported)
  const conversation: AvailableScripts = {}
  const scheduled: AvailableScripts = {}
  // Verify sequentially so two large archives need not be resident together.
  for (const engine of ['python', 'powershell'] as const) {
    if (!backends.conversation[engine]) continue
    try { await verify(resourcesPath, engine) }
    catch {
      log.warn('macOS native script resources unavailable', { engine })
      continue
    }
    conversation[engine] = macInteractiveBackend(manager, resourcesPath, engine, backends.conversation[engine], journalDirectory)
    scheduled[engine] = backends.scheduled[engine]
  }
  if (!conversation.python && !conversation.powershell) throw new Error('No verified macOS script runtime is available.')
  return { conversation, scheduled: scheduled.python || scheduled.powershell ? scheduled : undefined }
}

interface InternalScriptOptions {
  optIn?: string; platform: string; arch: string; packaged: boolean; imagePins?: unknown
  systemRoot?: string; resourcesPath: string; userDataDir: string
}

function internalScriptBroker(options: InternalScriptOptions) {
  if (options.optIn !== '1' || !options.packaged || options.platform !== 'win32' || options.arch !== 'x64' || options.imagePins == null) return undefined
  return windowsScriptBroker({ ...options, imagePins: options.imagePins })
}

function bindConversationScriptBackends(manager: Pick<TaskManager, 'allocateActiveScriptStaging'>, launch: StagedScriptBroker, lifecycle = false) {
  return { python: bindConversationScriptBackend(manager, launch, 'python', lifecycle), powershell: bindConversationScriptBackend(manager, launch, 'powershell', lifecycle) }
}

/** Called only after the bootstrap admits the Windows native runtime. */
export function windowsScriptBackends(options: Parameters<typeof windowsScriptBroker>[0],
  manager: ScriptStagingAuthority, scheduled: boolean) {
  const launch = windowsScriptBroker(options)
  const conversation = bindConversationScriptBackends(manager, launch, supportsWindowsScriptLifecycle(options.imagePins))
  if (manager.acquireDirectScriptLease) {
    for (const backend of Object.values(conversation)) Object.defineProperty(backend, 'directArrangement', { value: true })
  }
  return { conversation, scheduled: scheduled ? bindScheduledScriptBackends(manager, launch) : undefined }
}

export async function developmentScriptBackends(target: 'windows' | 'mac', options: Omit<Parameters<typeof windowsScriptBroker>[0], 'imagePins'>,
  manager: Pick<TaskManager, 'allocateActiveScriptStaging'>): Promise<{
  conversation: AvailableScripts
  scheduled?: AvailableScripts
}> {
  const resourcesPath = await realpath(options.resourcesPath)
  if (target === 'windows') {
    const imagePins = await readDevelopmentWindowsScriptPins(resourcesPath)
    return windowsScriptBackends({ ...options, resourcesPath, imagePins }, manager, true)
  }
  return verifiedMacScriptBackends(manager, resourcesPath)
}

export function internalConversationScriptBackends(options: InternalScriptOptions,
  manager: Pick<TaskManager, 'allocateActiveScriptStaging'>): Record<ScriptEngine, ConversationScriptBackend> | undefined {
  const launch = internalScriptBroker(options)
  return launch && bindConversationScriptBackends(manager, launch, supportsWindowsScriptLifecycle(options.imagePins))
}

export function internalConversationPythonBackend(options: Parameters<typeof internalConversationScriptBackends>[0],
  manager: Pick<TaskManager, 'allocateActiveScriptStaging'>): ConversationPythonBackend | undefined {
  return internalConversationScriptBackends(options, manager)?.python
}
