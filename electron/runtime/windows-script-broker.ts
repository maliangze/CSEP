import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { copyPythonBytes, scanPythonTree } from '../data/python-file-tree'
import { readPythonFile } from './python-runtime'
import type { ScriptExecutionResult } from './script-execution'
import type { StagedScriptLaunch, StagedScriptLayout } from './staged-script-runtime'

export type ScriptEngine = 'python' | 'powershell'
export type ScriptFileAccess = 'staged' | 'full-local'
export type StagedScriptBroker = (engine: ScriptEngine, code: string, layout: StagedScriptLayout, assertActive: () => void,
  signal?: AbortSignal, access?: ScriptFileAccess) => Promise<StagedScriptLaunch>

const invoke = promisify(execFile)
const brokerName = 'csep-script-broker.exe'
const captureLimit = 16 * 1024
const resourceUnavailable = () => new Error('Native script runtime resources are unavailable or do not match this build.')
const unknownTerminal = () => new Error('Native script termination could not be verified.')
const manifestSchema = z.strictObject({ version: z.literal(1), files: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/u)) })
const terminalSchema = z.strictObject({
  version: z.literal(1), run: z.string().regex(/^[a-f0-9]{32}$/u), engine: z.enum(['python', 'powershell']),
  access: z.literal('full-local').optional(),
  status: z.enum(['finished', 'cancelled', 'timed-out']), exitCode: z.number().int().min(0).max(0xffffffff),
  stdout: z.string().max(4 * Math.ceil(captureLimit / 3)), stderr: z.string().max(4 * Math.ceil(captureLimit / 3)), truncated: z.boolean(),
})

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
  const { run: actualRun, engine: actualEngine, access: actualAccess = 'staged', stdout, stderr, status, exitCode, truncated } = terminalSchema.parse(JSON.parse(wire) as unknown)
  if (actualRun !== run || actualEngine !== engine || actualAccess !== access || (status === 'cancelled' && exitCode !== 122) ||
    (status === 'timed-out' && exitCode !== 124)) throw unknownTerminal()
  const decode = (value: string) => {
    const bytes = Buffer.from(value, 'base64')
    if (bytes.length > captureLimit || bytes.toString('base64') !== value) throw unknownTerminal()
    return bytes.toString('utf8')
  }
  return { status, exitCode, truncated, stdout: decode(stdout), stderr: decode(stderr) }
}

export function windowsScriptBroker(options: { resourcesPath: string; imagePins: unknown; systemRoot?: string; userDataDir: string }): StagedScriptBroker {
  const root = join(options.resourcesPath, 'native-chat-sandbox')
  return async (engine, code, layout, assertActive, signal, access = 'staged') => {
    const { systemRoot, userDataDir } = options
    let executable: string
    try {
      signal?.throwIfAborted()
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
      assertActive()
      signal?.throwIfAborted()
    } catch (error) { return { state: 'not-started', error } }

    let cancelWrite: Promise<unknown> | undefined
    const cancel = () => { cancelWrite = writeFile(join(layout.root, 'host-cancel'), '', { flag: 'wx' }).catch(() => {}) }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      // The broker owns the execution scope and observes parent stdin disconnect. The interpreter inherits neither control stream.
      const { stdout } = await invoke(executable, ['launch', engine, ...(access === 'full-local' ? [access] : [])], { cwd: layout.root, windowsHide: true, timeout: 90_000,
        maxBuffer: 64 * 1024, env: { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: '', TEMP: layout.scratch, TMP: layout.scratch,
          CSEP_SCRIPT_USER_DATA: userDataDir } })
      return { state: 'reaped', execution: decodeScriptBrokerTerminal(stdout, run, engine, access) }
    } catch { return { state: 'reap-unknown', error: unknownTerminal() } }
    finally {
      signal?.removeEventListener('abort', cancel)
      await cancelWrite
    }
  }
}
