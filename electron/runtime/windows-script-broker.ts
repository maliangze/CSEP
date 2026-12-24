import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { copyPythonBytes, scanPythonTree } from '../data/python-file-tree'
import { readPythonFile } from './python-runtime'
import type { ScriptExecutionResult } from './script-execution'
import type { StagedScriptLaunch, StagedScriptLayout } from './staged-script-runtime'
import { boundedScriptTimeout, validScriptJobTimeout } from './script-run-limits'

export type ScriptEngine = 'python' | 'powershell'
export type ScriptFileAccess = 'staged' | 'full-local'
export interface ScriptBrokerLifecycle {
  started: () => void
  exited: () => void
}
export type StagedScriptBroker = (engine: ScriptEngine, code: string, layout: StagedScriptLayout, assertActive: () => void,
  signal?: AbortSignal, access?: ScriptFileAccess, timeoutMs?: number, lifecycle?: ScriptBrokerLifecycle,
  remainingScheduledTime?: () => number) => Promise<StagedScriptLaunch>

const invoke = promisify(execFile)
const brokerName = 'csep-script-broker.exe'
const captureLimit = 16 * 1024
const resourceUnavailable = () => new Error('Native script runtime resources are unavailable or do not match this build.')
const unknownTerminal = () => new Error('Native script termination could not be verified. Check existing outputs and do not rerun yet.')
const manifestSchema = z.strictObject({ version: z.union([z.literal(1), z.literal(2), z.literal(3)]), files: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/u)) })
const replyIdentity = {
  version: z.literal(1), run: z.string().regex(/^[a-f0-9]{32}$/u), engine: z.enum(['python', 'powershell']),
  access: z.literal('full-local').optional(),
}
const terminalSchema = z.strictObject({
  ...replyIdentity,
  status: z.enum(['finished', 'cancelled', 'timed-out']), exitCode: z.number().int().min(0).max(0xffffffff),
  stdout: z.string().max(4 * Math.ceil(captureLimit / 3)), stderr: z.string().max(4 * Math.ceil(captureLimit / 3)), truncated: z.boolean(),
})
const refusalSchema = z.strictObject({
  ...replyIdentity, status: z.literal('not-started'), reason: z.enum(['elevated-host', 'host-integrity', 'direct-busy']),
})
const phaseSchema = z.strictObject({ ...replyIdentity, phase: z.enum(['started', 'exited']) })

export async function verifyScriptBrokerResources(root: string, pins: unknown, signal?: AbortSignal): Promise<string> {
  const manifest = manifestSchema.safeParse(pins)
  if (!manifest.success || !Object.hasOwn(manifest.data.files, brokerName) || !Object.hasOwn(manifest.data.files, 'python/python.exe')) throw resourceUnavailable()
  let entries = 0, total = 0n
  const files = await scanPythonTree(root, {
    signal, account: (size, depth) => {
      // Bound inspection independently of sizes claimed by the installation.
      if (size > 32n * 1024n * 1024n || depth > 8 || ++entries > 128 || (total += size) > 64n * 1024n * 1024n) throw resourceUnavailable()
    },
  })
  if (files.length !== Object.keys(manifest.data.files).length) throw resourceUnavailable()
  for (const file of files) {
    const key = file.parts.join('/')
    if (!Object.hasOwn(manifest.data.files, key) || await copyPythonBytes(file, undefined, signal) !== manifest.data.files[key]) throw resourceUnavailable()
  }
  return join(root, brokerName)
}

export async function readDevelopmentWindowsScriptPins(resources: string): Promise<unknown> {
  const pins: unknown = JSON.parse((await readPythonFile(join(resources, 'native-chat-sandbox.images.json'), 64 * 1024)).toString('utf8'))
  await verifyScriptBrokerResources(join(resources, 'native-chat-sandbox'), pins)
  return pins
}

export function decodeScriptBrokerTerminal(wire: string, run: string, engine: ScriptEngine, access: ScriptFileAccess = 'staged'): ScriptExecutionResult {
  return decodeTerminal(terminalSchema.parse(JSON.parse(wire) as unknown), run, engine, access)
}

function matchesReply(reply: { run: string; engine: ScriptEngine; access?: 'full-local' | undefined }, run: string, engine: ScriptEngine, access: ScriptFileAccess) {
  return reply.run === run && reply.engine === engine && (reply.access ?? 'staged') === access
}

function decodeTerminal(reply: z.infer<typeof terminalSchema>, run: string, engine: ScriptEngine, access: ScriptFileAccess): ScriptExecutionResult {
  const { stdout, stderr, status, exitCode, truncated } = reply
  if (!matchesReply(reply, run, engine, access) || (status === 'cancelled' && exitCode !== 122) ||
    (status === 'timed-out' && exitCode !== 124)) throw unknownTerminal()
  const decode = (value: string) => {
    const bytes = Buffer.from(value, 'base64')
    if (bytes.length > captureLimit || bytes.toString('base64') !== value) throw unknownTerminal()
    return bytes.toString('utf8')
  }
  return { status, exitCode, truncated, stdout: decode(stdout), stderr: decode(stderr) }
}

/** Only call with stdout from a verified broker that exited successfully. */
export function decodeScriptBrokerReply(wire: string, run: string, engine: ScriptEngine, access: ScriptFileAccess): StagedScriptLaunch {
  try {
    const value: unknown = JSON.parse(wire)
    const refusal = refusalSchema.safeParse(value)
    if (!refusal.success) return { state: 'reaped', execution: decodeTerminal(terminalSchema.parse(value), run, engine, access) }
    if (!matchesReply(refusal.data, run, engine, access)) throw unknownTerminal()
    if (refusal.data.reason === 'direct-busy') {
      if (access !== 'full-local') throw unknownTerminal()
      const error = new Error('Another full-local script is still active. Check its status before retrying.')
      error.name = 'NativeScriptDirectBusy'
      return { state: 'not-started', error }
    }
    const error = new Error(refusal.data.reason === 'elevated-host'
      ? 'Native scripts cannot start in an elevated session. Reopen the client without administrator privileges.'
      : 'Native scripts require a standard Windows desktop session. Reopen the client from that session.')
    error.name = refusal.data.reason === 'elevated-host' ? 'NativeScriptElevatedHost' : 'NativeScriptHostIntegrity'
    return { state: 'not-started', error }
  } catch { return { state: 'reap-unknown', error: unknownTerminal() } }
}

/** Consume only the pinned worker's control stream, never interpreter stdout/stderr. */
export class ScriptBrokerStream {
  private pending = ''
  private bytes = 0
  private invalid = false
  private phase?: 'started' | 'exited'
  private terminal?: string

  constructor(private readonly run: string, private readonly engine: ScriptEngine, private readonly access: ScriptFileAccess,
    private readonly lifecycle: ScriptBrokerLifecycle) {}

  push(chunk: Buffer): void {
    this.bytes += chunk.length
    if (this.invalid || this.bytes > 64 * 1024) { this.invalid = true; return }
    const lines = (this.pending + chunk.toString('ascii')).split('\n')
    this.pending = lines.pop()!
    try {
      for (const line of lines) {
        if (this.terminal !== undefined) throw unknownTerminal()
        const value: unknown = JSON.parse(line)
        if (!(typeof value === 'object' && value && 'phase' in value)) { this.terminal = line; continue }
        const reply = phaseSchema.parse(value)
        if (!matchesReply(reply, this.run, this.engine, this.access) ||
          (reply.phase === 'started' ? this.phase !== undefined : this.phase !== 'started')) throw unknownTerminal()
        this.phase = reply.phase
        this.lifecycle[reply.phase]()
      }
    } catch { this.invalid = true }
  }

  finish(): StagedScriptLaunch {
    if (this.invalid || this.pending.length || this.terminal === undefined || this.phase === 'started') {
      return { state: 'reap-unknown', error: unknownTerminal() }
    }
    const result = decodeScriptBrokerReply(this.terminal, this.run, this.engine, this.access)
    if ((result.state === 'not-started' && this.phase !== undefined) ||
        (result.state === 'reaped' && result.execution.status !== 'cancelled' && this.phase !== 'exited')) {
      return { state: 'reap-unknown', error: unknownTerminal() }
    }
    return result
  }
}

export function windowsScriptBroker(options: { resourcesPath: string; imagePins: unknown; systemRoot?: string; userDataDir: string }): StagedScriptBroker {
  const root = join(options.resourcesPath, 'native-chat-sandbox')
  return async (engine, code, layout, assertActive, signal, access = 'staged', timeoutMs, lifecycle, remainingScheduledTime) => {
    const { systemRoot, userDataDir } = options
    let executable: string
    try {
      signal?.throwIfAborted()
      if (remainingScheduledTime) timeoutMs ??= 60_000
      if (timeoutMs !== undefined && (!validScriptJobTimeout(timeoutMs) || !supportsWindowsScriptDeadline(options.imagePins))) throw resourceUnavailable()
      if (lifecycle && !supportsWindowsScriptLifecycle(options.imagePins)) throw resourceUnavailable()
      if (!systemRoot || !isAbsolute(systemRoot) || !isAbsolute(root) || !isAbsolute(userDataDir)) throw resourceUnavailable()
      executable = await verifyScriptBrokerResources(root, options.imagePins, signal)
    } catch { return { state: 'not-started', error: signal?.aborted ? signal.reason : resourceUnavailable() } }
    const run = basename(layout.root)
    try {
      assertActive()
      signal?.throwIfAborted()
      if (!/^[a-f0-9]{32}$/u.test(run)) throw resourceUnavailable()
      await writeFile(join(layout.root, engine === 'python' ? 'program.py' : 'program.ps1'),
        engine === 'python' ? code : '\ufeff' + code, { flag: 'wx' })
      if (timeoutMs !== undefined) timeoutMs = boundedScriptTimeout(timeoutMs, remainingScheduledTime)
      assertActive()
      signal?.throwIfAborted()
    } catch (error) { return { state: 'not-started', error } }

    let cancelWrite: Promise<unknown> | undefined
    const cancel = () => { cancelWrite = writeFile(join(layout.root, 'host-cancel'), '', { flag: 'wx' }).catch(() => {}) }
    signal?.addEventListener('abort', cancel, { once: true })
    let failedToSpawn = false
    try {
      // The broker owns the execution scope and observes parent stdin disconnect. The interpreter inherits neither control stream.
      const invocation = invoke(executable, ['launch', engine, ...(access === 'full-local' ? [access] : []), ...(lifecycle ? ['--lifecycle'] : []),
        ...(timeoutMs === undefined ? [] : ['--timeout-ms', String(timeoutMs)])], { cwd: layout.root, windowsHide: true, timeout: (timeoutMs ?? 60_000) + 30_000,
        maxBuffer: 64 * 1024, env: { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: '', TEMP: layout.scratch, TMP: layout.scratch,
          CSEP_SCRIPT_USER_DATA: userDataDir } })
      // A rejected execFile alone can also mean timeout or failure after starting the broker.
      let spawned = false
      invocation.child.once('spawn', () => { spawned = true })
      invocation.child.once('error', () => { failedToSpawn = !spawned && invocation.child.pid === undefined })
      const stream = lifecycle && new ScriptBrokerStream(run, engine, access, lifecycle)
      if (stream) invocation.child.stdout?.on('data', (chunk: Buffer) => stream.push(chunk))
      const { stdout } = await invocation
      return stream ? stream.finish() : decodeScriptBrokerReply(stdout, run, engine, access)
    } catch {
      if (failedToSpawn) return { state: 'not-started', error: resourceUnavailable() }
      return { state: 'reap-unknown', error: unknownTerminal() }
    } finally {
      signal?.removeEventListener('abort', cancel)
      await cancelWrite
    }
  }
}

function pinnedWindowsScriptVersion(pins: unknown): number {
  const manifest = manifestSchema.safeParse(pins)
  return manifest.success && Object.hasOwn(manifest.data.files, brokerName) &&
    Object.hasOwn(manifest.data.files, 'python/python.exe') ? manifest.data.version : 0
}

export function supportsWindowsScriptDeadline(pins: unknown): boolean {
  return pinnedWindowsScriptVersion(pins) >= 2
}

export function supportsWindowsScriptLifecycle(pins: unknown): boolean {
  return pinnedWindowsScriptVersion(pins) === 3
}
