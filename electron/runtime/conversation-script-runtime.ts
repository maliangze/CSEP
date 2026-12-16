import { realpath } from 'node:fs/promises'
import { release } from 'node:os'
import { join } from 'node:path'
import { logger } from '../common/logger'
import { redactText } from '../common/redact'
import type { TaskToolPolicy } from './run-types'
import { PYTHON_FILE_LIMIT, pythonGuestFilename, readPythonFile, type runPython } from './python-runtime'
import { runStagedScript } from './staged-script-runtime'
import { readDevelopmentWindowsScriptPins, windowsScriptBroker, type ScriptEngine, type ScriptFileAccess, type StagedScriptBroker } from './windows-script-broker'
import type { TaskManager } from './task-manager'
import { allowsScheduledNativeScripts } from './file-tool-policy'
import { macPowerShellSupported, macScriptBroker, verifyMacScript } from './mac-script-broker'

const log = logger.child('script-runtime')

interface ConversationScriptTurn {
  readonly policy?: TaskToolPolicy
  readonly assertCurrent?: () => void
  readonly signal: AbortSignal
  readonly onReapUnknown?: () => void
}

export type ConversationScriptBackend = (turn: ConversationScriptTurn) => typeof runPython | undefined
export type ConversationPythonBackend = ConversationScriptBackend

export function internalScheduledScriptBackends(options: InternalScriptOptions, isolatedCandidate: boolean,
  manager: Pick<TaskManager, 'allocateActiveScriptStaging'>) {
  if (!isolatedCandidate) return undefined
  const launch = internalScriptBroker(options)
  return launch && bindScheduledScriptBackends(manager, launch)
}

export function bindConversationScriptBackend(manager: Pick<TaskManager, 'allocateActiveScriptStaging'>, launch: StagedScriptBroker, engine: ScriptEngine): ConversationScriptBackend {
  return bindStagedScriptBackend(manager, launch, engine, false)
}

export function bindScheduledScriptBackends(manager: Pick<TaskManager, 'allocateActiveScriptStaging'>, launch: StagedScriptBroker): Record<ScriptEngine, ConversationScriptBackend> {
  return { python: bindStagedScriptBackend(manager, launch, 'python', true), powershell: bindStagedScriptBackend(manager, launch, 'powershell', true) }
}

function bindStagedScriptBackend(manager: Pick<TaskManager, 'allocateActiveScriptStaging'>, launch: StagedScriptBroker, engine: ScriptEngine, scheduled: boolean): ConversationScriptBackend {
  return ({ policy, assertCurrent, signal: turnSignal, onReapUnknown }) => {
    // Native direct I/O cannot enforce managed allow/deny paths. Select the existing backend before execution.
    if (!assertCurrent || !policy?.fileAccess || (scheduled ? !allowsScheduledNativeScripts(policy) : policy.unattended)) return undefined
    if (policy.allowedPaths.length || policy.deniedPaths.length) return undefined
    // `local` is the effective permission, not the persisted preset or a tool argument.
    const access: ScriptFileAccess = policy.fileAccess === 'local' ? 'full-local' : 'staged'
    if (access === 'full-local' && (policy.preset === 'read-only' || policy.confirmFileWrites)) return undefined
    if (scheduled && !onReapUnknown) return undefined
    return async (_executable, code, toolSignal, { inputs, inputDirectories, visitOutputs, binaryOutput, outputs } = {}) => {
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
            const result = await launch(engine, code, layout, assertActive, runSignal, access)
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
  }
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
  const scheduled = powershell ? {
    python: staged(bindStagedScriptBackend(manager, launch, 'python', true)),
    powershell: staged(bindStagedScriptBackend(manager, launch, 'powershell', true)),
  } : undefined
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
    if (backends.scheduled) scheduled[engine] = backends.scheduled[engine]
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

function bindConversationScriptBackends(manager: Pick<TaskManager, 'allocateActiveScriptStaging'>, launch: StagedScriptBroker) {
  return { python: bindConversationPythonBackend(manager, launch), powershell: bindConversationScriptBackend(manager, launch, 'powershell') }
}

/** Called only after the bootstrap admits the Windows native runtime. */
export function windowsScriptBackends(options: Parameters<typeof windowsScriptBroker>[0],
  manager: Pick<TaskManager, 'allocateActiveScriptStaging'>, scheduled: boolean) {
  const launch = windowsScriptBroker(options)
  return { conversation: bindConversationScriptBackends(manager, launch), scheduled: scheduled ? bindScheduledScriptBackends(manager, launch) : undefined }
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
  return launch && bindConversationScriptBackends(manager, launch)
}

export function internalConversationPythonBackend(options: Parameters<typeof internalConversationScriptBackends>[0],
  manager: Pick<TaskManager, 'allocateActiveScriptStaging'>): ConversationPythonBackend | undefined {
  return internalConversationScriptBackends(options, manager)?.python
}
