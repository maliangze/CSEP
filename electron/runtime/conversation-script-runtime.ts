import { realpath } from 'node:fs/promises'
import { release } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { boundedScriptTimeout } from './script-run-limits'
import { logger } from '../common/logger'
import { redactText } from '../common/redact'
import type { TaskToolPolicy } from './run-types'
import { PYTHON_FILE_LIMIT, pythonGuestFilename, readPythonFile, type runPython } from './python-runtime'
import { prepareStagedScript, runStagedScript, type StagedScriptLaunch } from './staged-script-runtime'
import { readDevelopmentWindowsScriptPins, supportsWindowsScriptLifecycle, windowsScriptBroker, type ScriptEngine, type ScriptFileAccess, type StagedScriptBroker } from './windows-script-broker'
import type { ScriptJobExecutionContext } from './script-job-manager'
import type { TaskManager } from './task-manager'
import { allowsScheduledNativeScripts } from './file-tool-policy'
import { macPowerShellSupported, macScriptBroker, verifyMacScript } from './mac-script-broker'

const log = logger.child('script-runtime')

interface ConversationScriptTurn {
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
export type ConversationScriptBackend = (turn: ConversationScriptTurn) => ConversationScriptExecution | undefined
export type ConversationPythonBackend = ConversationScriptBackend

type ScriptStagingAuthority = Pick<TaskManager, 'allocateActiveScriptStaging'>
const directExecutions = new WeakMap<ScriptStagingAuthority, 'running' | 'unknown'>()

// Direct scripts can address the same files even when their workspaces differ. Serialize
// their interpreters, not their conversations or the managed publication that follows.
function withDirectScriptLease(manager: ScriptStagingAuthority, launch: StagedScriptBroker): StagedScriptBroker {
  return async (...args) => {
    const [, , , assertActive, signal, access] = args
    if (access !== 'full-local') return launch(...args)
    try {
      while (directExecutions.get(manager) === 'running') await delay(100, undefined, { signal })
      signal?.throwIfAborted()
      assertActive()
      if (directExecutions.get(manager) === 'unknown') {
        throw new Error('An earlier full-local script could not be confirmed stopped. Restart the client before running another full-local script.')
      }
    } catch (error) { return { state: 'not-started', error } }
    directExecutions.set(manager, 'running')
    let reaped = false
    try {
      const reply = await launch(...args)
      reaped = reply.state !== 'reap-unknown'
      return reply
    } finally {
      if (reaped) directExecutions.delete(manager)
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

export function bindConversationScriptBackend(manager: Pick<TaskManager, 'allocateActiveScriptStaging'>, launch: StagedScriptBroker, engine: ScriptEngine,
  lifecycle = false): ConversationScriptBackend {
  return bindStagedScriptBackend(manager, launch, engine, false, lifecycle)
}

export function bindScheduledScriptBackends(manager: Pick<TaskManager, 'allocateActiveScriptStaging'>, launch: StagedScriptBroker): Record<ScriptEngine, ConversationScriptBackend> {
  return { python: bindStagedScriptBackend(manager, launch, 'python', true), powershell: bindStagedScriptBackend(manager, launch, 'powershell', true) }
}

function bindStagedScriptBackend(manager: ScriptStagingAuthority, broker: StagedScriptBroker, engine: ScriptEngine,
  scheduled: boolean, lifecycle = false): ConversationScriptBackend {
  return ({ policy, assertCurrent, signal: turnSignal, onReapUnknown, remainingScheduledTime }) => {
    // Native direct I/O cannot enforce managed allow/deny paths. Select the existing backend before execution.
    if (!assertCurrent || !policy?.fileAccess || (scheduled ? !allowsScheduledNativeScripts(policy) : policy.unattended)) return undefined
    if (policy.allowedPaths.length || policy.deniedPaths.length) return undefined
    // `local` is the effective permission, not the persisted preset or a tool argument.
    const access: ScriptFileAccess = policy.fileAccess === 'local' ? 'full-local' : 'staged'
    if (access === 'full-local' && (policy.preset === 'read-only' || policy.confirmFileWrites ||
        !policy.allowedTools.includes('read') || !policy.allowedTools.includes('write'))) return undefined
    if (scheduled && !onReapUnknown) return undefined
    const launch = withDirectScriptLease(manager, (kind, code, layout, assertActive, signal, mode, timeout, lifecycle) => {
      try { if (timeout !== undefined) timeout = boundedScriptTimeout(timeout, remainingScheduledTime) }
      catch (error) { return Promise.resolve({ state: 'not-started', error }) }
      return broker(kind, code, layout, assertActive, signal, mode, timeout, lifecycle)
    })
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
      return managedStagedExecution(stage, launch, engine, access, staging.assertActive, input)
    }
    return execute
  }
}

function managedStagedExecution(stage: Awaited<ReturnType<typeof prepareStagedScript>>, launch: StagedScriptBroker, engine: ScriptEngine, access: ScriptFileAccess,
  assertScope: () => void, { code, assertJobCurrent, visitOutputs }: ConversationScriptJobInput): PreparedConversationScript {
  const assertActive = () => { assertScope(); assertJobCurrent() }
  return { discard: stage.discard, async run(context) {
    const { execution } = await stage.execute({ assertActive, signal: context.signal, async launch(layout, signal) {
      let reply: StagedScriptLaunch
      try { reply = await launch(engine, code, layout, assertActive, signal, access, context.timeoutMs, context) }
      catch (error) { context.reapUnknown(); throw error }
      if (reply.state === 'reap-unknown') context.reapUnknown()
      if (reply.state === 'reaped') context.reaped(reply.execution)
      return reply
    }, collect: ({ outputs }) => visitOutputs?.(outputs, context) ?? Promise.resolve() })
    return execution
  } }
}

export function bindConversationPythonBackend(manager: Pick<TaskManager, 'allocateActiveScriptStaging'>, launch: StagedScriptBroker): ConversationPythonBackend {
  return bindConversationScriptBackend(manager, launch, 'python')
}

export function macScriptBackends(manager: Pick<TaskManager, 'allocateActiveScriptStaging'>, resourcesPath: string,
  powershell = macPowerShellSupported(release())) {
  const launch = macScriptBroker(resourcesPath)
  const staged = (backend: ConversationScriptBackend): ConversationScriptBackend => turn =>
    turn.policy?.fileAccess === 'workspace' ? backend(turn) : undefined
  const conversation = { python: staged(bindConversationPythonBackend(manager, launch)),
    powershell: powershell ? staged(bindConversationScriptBackend(manager, launch, 'powershell')) : undefined }
  const scheduled = {
    python: staged(bindStagedScriptBackend(manager, launch, 'python', true)),
    powershell: powershell ? staged(bindStagedScriptBackend(manager, launch, 'powershell', true)) : undefined,
  }
  return { conversation, scheduled }
}

type AvailableScripts = Partial<Record<ScriptEngine, ConversationScriptBackend>>

export async function verifiedMacScriptBackends(manager: Pick<TaskManager, 'allocateActiveScriptStaging'>, resourcesPath: string,
  supported = macPowerShellSupported(release()), verify = verifyMacScript): Promise<{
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
    conversation[engine] = backends.conversation[engine]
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
  manager: Pick<TaskManager, 'allocateActiveScriptStaging'>, scheduled: boolean) {
  const launch = windowsScriptBroker(options)
  return { conversation: bindConversationScriptBackends(manager, launch, supportsWindowsScriptLifecycle(options.imagePins)),
    scheduled: scheduled ? bindScheduledScriptBackends(manager, launch) : undefined }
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
