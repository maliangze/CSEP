import { spawn, type ChildProcess } from 'node:child_process'
import { constants, lstatSync } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { PYTHON_FILE_LIMIT } from '../../src/shared/python-tool'
import { applicationResourcesDirectory } from '../data/application-resources'
import { redactText } from '../common/redact'
import { withSuccessfulScriptOutput, type ScriptExecutionResult } from './script-execution'
import { copyScriptInputDirectory, pythonPathPart, pythonScratchOverBudget, pythonTreeBudget, scanPythonTree, PythonFileError, type ScriptInputDirectory } from '../data/python-file-tree'

export const PYTHON_CODE_LIMIT = 64 * 1024
export const PYTHON_TIMEOUT_SECONDS = 60
export { PYTHON_FILE_LIMIT }
const outputLimit = 16 * 1024

export function bundledPythonExecutable(): string | undefined {
  if (!(process.platform === 'win32' && process.arch === 'x64') &&
      !(process.platform === 'darwin' && (process.arch === 'x64' || process.arch === 'arm64'))) return undefined
  const development = !process.versions.electron || process.defaultApp
  const dev = development ? process.env.SEP_PYTHON_DEV_RESOURCES : undefined
  try {
    const appResources = applicationResourcesDirectory()
    const resources = development ? dev && isAbsolute(dev) ? dev : join(dirname(appResources), 'node_modules', '.cache', 'csep-python-wasi') : appResources
    const root = join(resources, 'python-runtime')
    const executable = join(root, process.platform === 'win32' ? 'wasmtime.exe' : 'wasmtime')
    return [executable, join(root, 'python.wasm'), join(root, 'python315.zip'), join(root, 'CSEP-RUNTIME.json')]
      .every(path => lstatSync(path, { throwIfNoEntry: false })?.isFile()) ? executable : undefined
  } catch { return undefined }
}

function stopPython(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); return } catch { child.kill('SIGKILL'); return }
  }
  const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
  const killer = spawn(taskkill, ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' })
  const fallback = () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }
  const timer = setTimeout(fallback, 3_000)
  timer.unref()
  killer.once('error', () => { clearTimeout(timer); fallback() })
  killer.once('exit', code => { clearTimeout(timer); if (code !== 0) fallback() })
}

function boundedOutput(stream: NodeJS.ReadableStream | null) {
  const chunks: Buffer[] = []
  let remaining = outputLimit, truncated = false
  stream?.on('data', (chunk: Buffer) => {
    if (chunk.length > remaining) truncated = true
    if (remaining === 0) return
    const part = chunk.subarray(0, remaining)
    chunks.push(part); remaining -= part.length
  })
  return () => ({ text: redactText(Buffer.concat(chunks).toString('utf8'), outputLimit), truncated })
}

export type PythonResult = ScriptExecutionResult & {
  wasiFailure?: 'ZIP_COMPRESSION_UNAVAILABLE' | 'MODULE_UNAVAILABLE' | 'EXECUTION_BUDGET_EXCEEDED'
}

function wasiFailure(result: ScriptExecutionResult): PythonResult['wasiFailure'] {
  if (result.status !== 'finished' || !result.exitCode) return
  if (/^\s*\d+: wasm trap: all fuel consumed by WebAssembly\s*$/m.test(result.stderr)) return 'EXECUTION_BUDGET_EXCEEDED'
  if (/^RuntimeError: (?:Compression|Decompression) requires the \(missing\) zlib module\s*$/m.test(result.stderr) ||
      /^ModuleNotFoundError: No module named ['"]zlib['"]\s*$/m.test(result.stderr)) return 'ZIP_COMPRESSION_UNAVAILABLE'
  if (/^ModuleNotFoundError: No module named /m.test(result.stderr)) return 'MODULE_UNAVAILABLE'
}

export async function inspectPythonFile(path: string, limit: number) {
  const before = await lstat(path, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n || before.ino === 0n || before.size > limit) throw new Error('Unsupported Python file or size exceeds the limit.')
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.nlink !== 1n || info.size > limit || await realpath(path) !== path) throw new Error('Python file changed.')
    const buffer = Buffer.alloc(Number(info.size) + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const after = await handle.stat({ bigint: true })
    if (BigInt(bytesRead) !== info.size || after.mtimeNs !== info.mtimeNs || after.ctimeNs !== info.ctimeNs) throw new Error('Python file changed.')
    return { info: after, bytes: buffer.subarray(0, bytesRead) }
  } finally { await handle.close() }
}

export async function readPythonFile(path: string, limit: number): Promise<Buffer> {
  return (await inspectPythonFile(path, limit)).bytes
}

export function pythonGuestFilename(name: string): boolean {
  return pythonPathPart(name)
}

export async function runPython(executable: string, code: string, signal?: AbortSignal,
  options: {
    inputs?: ReadonlyMap<string, Buffer>
    inputDirectories?: ReadonlyMap<string, ScriptInputDirectory>
    outputs?: readonly string[]
    visitOutputs?: (root: string) => Promise<void>
    binaryOutput?: string
    timeoutMs?: number
  } = {},
): Promise<PythonResult & { files: Map<string, Buffer>; binaryFile?: Buffer }> {
  signal?.throwIfAborted()
  const inputs = options.inputs ?? new Map<string, Buffer>(), outputs = options.outputs ?? [], binary = options.binaryOutput
  const directories = options.inputDirectories ?? new Map()
  if (!isAbsolute(executable) || Buffer.byteLength(code) > PYTHON_CODE_LIMIT || code.includes('\0') ||
      (binary !== undefined && (outputs.length > 0 || options.visitOutputs || !pythonGuestFilename(binary))) ||
      (options.visitOutputs && outputs.length) ||
      [...inputs.keys(), ...directories.keys(), ...outputs].some(name => !pythonGuestFilename(name))) throw new Error('Invalid Python input.')
  const account = pythonTreeBudget('input')
  for (const bytes of inputs.values()) account(BigInt(bytes.length), 1)
  const tmp = await realpath(tmpdir())
  const root = await mkdtemp(join(tmp, 'csep-python-'))
  try {
    const work = join(root, 'workspace'), lib = join(root, 'stdlib')
    await mkdir(join(work, 'inputs'), { recursive: true })
    await mkdir(join(work, 'outputs'))
    await mkdir(join(work, 'scratch'))
    await mkdir(lib)
    // Only disposable copies are preopened; real workspace directories stay in the host.
    await copyFile(join(dirname(executable), 'python315.zip'), join(lib, 'python315.zip'))
    for (const [name, bytes] of inputs) await writeFile(join(work, 'inputs', name), bytes, { flag: 'wx' })
    for (const [name, directory] of directories) {
      await copyScriptInputDirectory(directory, join(work, 'inputs', name), account, signal)
    }
    signal?.throwIfAborted()
    const result = await executePython(executable, root, work, lib, code, signal, options.timeoutMs ?? PYTHON_TIMEOUT_SECONDS * 1_000)
    const failure = wasiFailure(result)
    const files = new Map<string, Buffer>()
    let binaryFile: Buffer | undefined
    await withSuccessfulScriptOutput(result, signal, async () => {
      const folder = join(work, 'outputs')
      if ((outputs.length || binary !== undefined) && await realpath(folder) !== folder) throw new Error('Python output folder changed.')
      if (binary !== undefined) binaryFile = await readPythonFile(join(folder, binary), PYTHON_FILE_LIMIT)
      if (outputs.length) {
        const entries = await scanPythonTree(folder, { account: pythonTreeBudget('output'), files: outputs, signal })
        for (const entry of entries) {
          signal?.throwIfAborted()
          files.set(entry.parts[0]!, await readPythonFile(entry.path, Number(entry.stat.size)))
        }
      }
      await options.visitOutputs?.(folder)
    })
    return { ...result, files, ...(failure ? { wasiFailure: failure } : {}), ...(binaryFile !== undefined ? { binaryFile } : {}) }
  } finally {
    if (dirname(await realpath(root)) === tmp) await rm(root, { recursive: true, force: true })
  }
}

async function executePython(executable: string, cwd: string, work: string, lib: string, code: string, signal: AbortSignal | undefined,
  timeoutMs: number): Promise<PythonResult> {
  // libuv supplies PATH on Windows when the key is omitted.
  const env: NodeJS.ProcessEnv = { PATH: '', TEMP: cwd, TMP: cwd, TMPDIR: cwd }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  return runPythonProcess(executable, ['run', '-C', 'cache=n',
    '-S', 'inherit-env=n,inherit-network=n,tcp=n,udp=n,allow-ip-name-lookup=n,threads=n,http=n,hostcall-fuel=67108864,max-resources=128',
    '-W', 'max-memory-size=134217728,fuel=5000000000', '--dir', `${lib}::/usr/local/lib`, '--dir', `${work}::.`,
    '--argv0', '/python.wasm', join(dirname(executable), 'python.wasm'), '-I', '-S', '-B', '-X', 'utf8', '-'],
  { cwd, env, signal, timeoutMs, input: code })
}

export async function runPythonProcess(executable: string, args: string[], options: {
  cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs: number; input?: string
}): Promise<PythonResult> {
  const { cwd, env, signal, timeoutMs, input } = options
  signal?.throwIfAborted()
  const child = spawn(executable, args, {
    cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32',
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  })
  const stdout = boundedOutput(child.stdout), stderr = boundedOutput(child.stderr)
  let status: PythonResult['status'] = 'finished'
  let diskError: PythonFileError | undefined
  const stop = (reason: 'timed-out' | 'cancelled') => {
    if (status !== 'finished') return
    status = reason
    stopPython(child)
  }
  const abort = () => stop('cancelled')
  const timer = setTimeout(() => stop('timed-out'), timeoutMs)
  const monitor = new AbortController()
  let checking = false
  const watchdog = setInterval(() => {
    if (checking || monitor.signal.aborted) return
    checking = true
    const limit = () => {
      if (monitor.signal.aborted || status !== 'finished') return
      diskError = new PythonFileError('WORKSPACE_LIMIT_EXCEEDED', 'Python temporary workspace exceeds its runtime budget or could not be checked.')
      stop('cancelled')
    }
    void pythonScratchOverBudget(cwd, monitor.signal).then(over => { if (over) limit() }, limit).finally(() => { checking = false })
  }, 50)
  let drain: ReturnType<typeof setTimeout> | undefined
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', () => reject(new Error('Could not start the Python runtime.')))
      child.once('close', resolve)
      child.once('exit', code => {
        // Descendants can retain inherited output handles after the interpreter exits.
        clearTimeout(timer)
        drain = setTimeout(() => {
          child.stdout?.destroy(); child.stderr?.destroy()
          resolve(code)
        }, 200)
      })
      child.stdin?.on('error', () => { /* Child exit status and stderr report the failure. */ })
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      child.stdin?.end(input ?? '', 'utf8')
    })
    clearInterval(watchdog)
    monitor.abort()
    if (diskError || (status === 'finished' && await pythonScratchOverBudget(cwd, signal ?? new AbortController().signal))) {
      throw diskError ?? new PythonFileError('WORKSPACE_LIMIT_EXCEEDED', 'Python temporary workspace exceeds its runtime budget.')
    }
    const out = stdout(), err = stderr()
    const terminationSignal = status === 'finished' && exitCode === null ? child.signalCode : null
    return { status, exitCode, ...(terminationSignal ? { terminationSignal } : {}),
      stdout: out.text, stderr: err.text, truncated: out.truncated || err.truncated }
  } finally {
    clearInterval(watchdog)
    monitor.abort()
    clearTimeout(timer)
    if (drain) clearTimeout(drain)
    signal?.removeEventListener('abort', abort)
  }
}
