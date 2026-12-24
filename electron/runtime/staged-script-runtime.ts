import { mkdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { logger } from '../common/logger'
import {
  copyScriptInputDirectory, pythonDirectory, pythonPathKey, pythonPathPart, pythonSameFile, pythonTreeBudget,
  PythonFileError, type ScriptInputDirectory,
} from '../data/python-file-tree'
import { withSuccessfulScriptOutput, type ScriptExecutionResult } from './script-execution'
import type { ScriptStageRecoveryTarget, ScriptStagingLease } from '../data/script-staging-store'

export interface StagedScriptLayout {
  readonly root: string
  readonly work: string
  readonly inputs: string
  readonly scratch: string
  readonly outputs: string
}

interface StagedScriptPreparation {
  /** A new, exclusive staging root under a trusted canonical parent. Never reuse an existing path. */
  root: string
  assertActive?: () => void
  recovery?: ScriptStagingLease
  retainStage?: boolean
  inputs?: ReadonlyMap<string, Buffer>
  inputDirectories?: ReadonlyMap<string, ScriptInputDirectory>
  signal?: AbortSignal
}

interface StagedScriptExecution<Output> {
  assertActive?: () => void
  signal?: AbortSignal
  retainStage?: boolean
  launch: (layout: StagedScriptLayout, signal: AbortSignal | undefined, recovery?: ScriptStageRecoveryTarget) => Promise<StagedScriptLaunch>
  collect: (layout: StagedScriptLayout) => Promise<Output>
}

export interface PreparedStagedScript {
  execute: <Output>(request: StagedScriptExecution<Output>) => Promise<{ execution: ScriptExecutionResult; output: Output | undefined }>
  discard: () => Promise<void>
}

/** Supplied by the trusted backend, never inferred from the interpreter's exit code. */
export type StagedScriptLaunch = { retainStage?: true } & (
  | { state: 'reaped'; execution: ScriptExecutionResult }
  | { state: 'not-started' | 'reap-unknown' | 'reaped-failed'; error: unknown }
)

const log = logger.child('staged-script-runtime')
const denied = () => new PythonFileError('PATH_DENIED', 'Script staging path is invalid, denied by task policy, or has changed.')

export async function runStagedScript<Output>(request: StagedScriptPreparation & StagedScriptExecution<Output>) {
  const stage = await prepareStagedScript(request)
  return stage.execute({ ...request, assertActive: () => {
    request.assertActive?.()
    request.recovery?.assertActive?.()
  } })
}

export async function prepareStagedScript(request: StagedScriptPreparation): Promise<PreparedStagedScript> {
  const { root, signal } = request
  if (request.recovery && request.recovery.root !== root) throw denied()
  const assertActive = () => {
    request.assertActive?.()
    request.recovery?.assertActive?.()
  }
  assertActive()
  signal?.throwIfAborted()
  const files = request.inputs ?? new Map<string, Buffer>()
  const directories = request.inputDirectories ?? new Map()
  const names = [...files.keys(), ...directories.keys()]
  if (!names.every(pythonPathPart) || new Set(names.map(pythonPathKey)).size !== names.length) throw denied()
  const account = pythonTreeBudget('input')
  for (const bytes of files.values()) account(BigInt(bytes.length), 1)

  const parent = dirname(root), name = basename(root)
  if (!pythonPathPart(name) || join(parent, name) !== root) throw denied()
  const parentIdentity = await pythonDirectory(parent)
  await mkdir(root, { mode: 0o700 })
  const rootIdentity = await pythonDirectory(root)
  const verifyRoot = async () => {
    if (!pythonSameFile(parentIdentity, await pythonDirectory(parent)) ||
        !pythonSameFile(rootIdentity, await pythonDirectory(root))) throw denied()
  }
  try {
    await verifyRoot()
    const layout = await prepareLayout(root)
    const workIdentity = await pythonDirectory(layout.work)
    const outputIdentity = await pythonDirectory(layout.outputs)
    const verifyLayout = async () => {
      await verifyRoot()
      if (!pythonSameFile(workIdentity, await pythonDirectory(layout.work)) ||
          !pythonSameFile(outputIdentity, await pythonDirectory(layout.outputs))) throw denied()
    }
    for (const [name, directory] of directories) {
      signal?.throwIfAborted()
      await copyScriptInputDirectory(directory, join(layout.inputs, name), account, signal)
    }
    for (const [name, bytes] of files) {
      signal?.throwIfAborted()
      await writeFile(join(layout.inputs, name), bytes, { flag: 'wx' })
    }
    await verifyLayout()
    signal?.throwIfAborted()
    const recovery = await request.recovery?.record(parentIdentity, rootIdentity)
    if (recovery) await verifyLayout()
    assertActive()
    signal?.throwIfAborted()
    return stagedExecution(layout, verifyRoot, verifyLayout, recovery, request.recovery?.forget)
  } catch (error) {
    if (!request.retainStage) await cleanStage(root, verifyRoot, request.recovery?.forget)
    throw error
  }
}

// Return only the copied stage and its identity checks; neither input authorizations nor the turn signal escape preparation.
function stagedExecution(layout: StagedScriptLayout, verifyRoot: () => Promise<void>, verifyLayout: () => Promise<void>,
  recovery?: ScriptStageRecoveryTarget, forget?: () => Promise<void>): PreparedStagedScript {
  let claimed = false
  const clean = () => cleanStage(layout.root, verifyRoot, forget)
  return {
    async discard() {
      if (claimed) return
      claimed = true
      await clean()
    },
    async execute({ assertActive, signal, retainStage, launch, collect }) {
      if (claimed) throw denied()
      claimed = true
      let state: StagedScriptLaunch['state'] = 'not-started'
      try {
        await verifyLayout()
        assertActive?.()
        signal?.throwIfAborted()
        // A thrown launcher error cannot tell us whether an execution scope still exists.
        state = 'reap-unknown'
        const launched = await launch(layout, signal, recovery)
        state = launched.state
        retainStage ||= launched.retainStage
        if (launched.state !== 'reaped') throw launched.error
        const { execution } = launched
        const output = await withSuccessfulScriptOutput(execution, signal, async () => {
          await verifyLayout()
          assertActive?.()
          signal?.throwIfAborted()
          return collect(layout)
        })
        return { execution, output }
      } finally {
        if (!retainStage && state !== 'reap-unknown') await clean()
      }
    },
  }
}

async function cleanStage(root: string, verifyRoot: () => Promise<void>, forget?: () => Promise<void>): Promise<void> {
  try {
    await verifyRoot()
    await rm(root, { recursive: true, force: false })
    await forget?.()
  } catch {
    // Diagnostics must not replace a committed receipt or the original failure.
    try { log.warn('Could not clean the owned script staging directory') } catch { /* best effort */ }
  }
}

async function prepareLayout(root: string): Promise<StagedScriptLayout> {
  const work = join(root, 'execution-copy')
  const layout = { root, work, inputs: join(work, 'inputs'), scratch: join(work, 'scratch'), outputs: join(work, 'outputs') }
  await mkdir(work, { mode: 0o700 })
  for (const path of [layout.inputs, layout.scratch, layout.outputs]) await mkdir(path, { mode: 0o700 })
  return layout
}
