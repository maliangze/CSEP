import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, opendir, realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export const pythonTreeBytes = 64 * 1024 * 1024
const maxEntries = 256
const maxDepth = 16
const noFollow = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

export type PythonFileErrorCode = 'PATH_DENIED' | 'OUTPUT_CONFLICT' | 'OUTPUT_LIMIT_EXCEEDED' | 'INPUT_LIMIT_EXCEEDED' |
  'NO_OUTPUT' | 'OUTPUT_SAVE_FAILED' | 'OUTPUT_REGISTRATION_FAILED' | 'WORKSPACE_LIMIT_EXCEEDED' |
  'SKILL_INPUT_NOT_AUTHORIZED' | 'SKILL_INPUT_UNAVAILABLE' | 'SKILL_INPUT_INTEGRITY'

export class PythonFileError extends Error {
  constructor(readonly code: PythonFileErrorCode, message: string) { super(message) }
}

export function pythonPathPart(name: string): boolean {
  return !!name && name !== '.' && name !== '..' && !/[. ]$/.test(name) && !/[\\/:<>"|?*]/.test(name) &&
    !Array.from(name).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name) && Buffer.byteLength(name) <= 255
}

export function pythonRelativePath(path: string): string[] | undefined {
  const parts = path.split(/[\\/]/)
  return parts.length <= maxDepth && parts.every(pythonPathPart) ? parts : undefined
}

export const pythonPathKey = (path: string): string => path.normalize('NFC').toLowerCase()
export const pythonFileIdentity = (stat: BigIntStats): string => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
export const pythonSameFile = (a: BigIntStats, b: BigIntStats): boolean => a.ino !== 0n && pythonFileIdentity(a) === pythonFileIdentity(b)
export const pythonErrno = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException | undefined)?.code === code
const denied = () => new PythonFileError('PATH_DENIED', 'Python file access denied by task policy, or the path changed.')

export async function pythonDirectory(path: string, create = false): Promise<BigIntStats> {
  if (resolve(path) !== path) throw denied()
  let info = await lstat(path, { bigint: true }).catch(error => {
    if (!create || !pythonErrno(error, 'ENOENT')) throw error
  })
  if (!info) {
    const parent = dirname(path)
    if (parent === path) throw denied()
    const prior = await pythonDirectory(parent, true)
    await mkdir(path, { mode: 0o700 }).catch(error => { if (!pythonErrno(error, 'EEXIST')) throw error })
    if (!pythonSameFile(prior, await pythonDirectory(parent))) throw denied()
    info = await lstat(path, { bigint: true })
  }
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path ||
    !pythonSameFile(info, await lstat(path, { bigint: true }))) throw denied()
  return info
}

export async function inspectPythonFile(path: string, limit: number) {
  const before = await lstat(path, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n || before.ino === 0n || before.size > limit) throw new Error('Unsupported Python file or size exceeds the limit.')
  const handle = await open(path, constants.O_RDONLY | noFollow)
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

export interface PythonTreeFile { path: string; parts: string[]; stat: BigIntStats }

interface VerifiedInputEntry { readonly sha256: string; readonly byteLength: number }
export interface ScriptInputDirectory {
  readonly path: string
  readonly authorize: (path: string) => boolean
  /** If present, enumerate only the frozen package entries, not the source directory. */
  readonly entries?: ReadonlyMap<string, VerifiedInputEntry | 'directory'>
}

export function pythonTreeBudget(kind: 'input' | 'output') {
  let count = 0, bytes = 0
  return (size: bigint, depth: number) => {
    if (++count > maxEntries || depth > maxDepth || size > pythonTreeBytes || (bytes += Number(size)) > pythonTreeBytes) {
      throw new PythonFileError(kind === 'input' ? 'INPUT_LIMIT_EXCEEDED' : 'OUTPUT_LIMIT_EXCEEDED',
        `Python ${kind} exceeds the limit (256 entries, 16 levels, or 64 MiB).`)
    }
  }
}

export async function scanPythonTree(root: string, options: {
  account: ReturnType<typeof pythonTreeBudget>; signal?: AbortSignal; authorize?: (path: string) => boolean
  files?: readonly string[]; onDirectory?: (parts: string[]) => Promise<void>
  entries?: ScriptInputDirectory['entries']
}): Promise<PythonTreeFile[]> {
  const files: PythonTreeFile[] = [], names = new Set<string>()
  const { signal, authorize, account, entries } = options
  const children = new Map<string, string[]>()
  for (const path of entries?.keys() ?? []) {
    const index = path.lastIndexOf('/')
    const parent = path.slice(0, Math.max(0, index)), name = path.slice(index + 1)
    const list = children.get(parent) ?? []
    list.push(name)
    children.set(parent, list)
  }
  const check = (path: string) => { signal?.throwIfAborted(); if (authorize && !authorize(path)) throw denied() }
  const walk = async (path: string, parts: string[]): Promise<void> => {
    check(path)
    const before = await pythonDirectory(path)
    if (parts.length) await options.onDirectory?.(parts)
    const visit = async (name: string) => {
      signal?.throwIfAborted()
      if (!pythonPathPart(name)) throw denied()
      const child = join(path, name), suffix = [...parts, name], key = pythonPathKey(suffix.join('/'))
      if (names.has(key)) throw denied()
      names.add(key)
      check(child)
      const stat = await lstat(child, { bigint: true })
      if (stat.isSymbolicLink() || await realpath(child) !== child) throw denied()
      const expected = entries?.get(suffix.join('/'))
      if (expected !== undefined && (expected === 'directory' ? !stat.isDirectory() :
        !stat.isFile() || stat.size !== BigInt(expected.byteLength))) throw skillInputIntegrity()
      if (!options.files && stat.isDirectory()) {
        account(0n, suffix.length)
        await walk(child, suffix)
      } else {
        if (!stat.isFile() || stat.nlink !== 1n || stat.ino === 0n) throw denied()
        account(stat.size, suffix.length)
        files.push({ path: child, parts: suffix, stat })
      }
    }
    if (entries) {
      for (const name of children.get(parts.join('/')) ?? []) await visit(name)
    } else if (options.files) {
      for (const name of options.files) await visit(name)
    } else {
      for await (const entry of await opendir(path)) await visit(entry.name)
    }
    if (!pythonSameFile(before, await pythonDirectory(path))) throw denied()
  }
  await walk(root, [])
  return files.sort((a, b) => a.parts.join('/').localeCompare(b.parts.join('/')))
}

export function skillInputIntegrity(): PythonFileError {
  return new PythonFileError('SKILL_INPUT_INTEGRITY', 'Approved skill package files changed or failed integrity validation. Reload the skill before retrying.')
}

export async function copyScriptInputDirectory(directory: ScriptInputDirectory, destination: string,
  account: ReturnType<typeof pythonTreeBudget>, signal?: AbortSignal): Promise<void> {
  account(0n, 0)
  await mkdir(destination)
  try {
    const sources = await scanPythonTree(directory.path, { account, signal, authorize: directory.authorize, entries: directory.entries,
      onDirectory: async parts => { await mkdir(join(destination, ...parts)) } })
    for (const source of sources) {
      if (!directory.authorize(source.path)) throw denied()
      const hash = await copyPythonBytes(source, join(destination, ...source.parts), signal)
      const expected = directory.entries?.get(source.parts.join('/'))
      if (expected && (expected === 'directory' || hash !== expected.sha256)) throw skillInputIntegrity()
    }
  } catch (error) {
    if (directory.entries && pythonErrno(error, 'ENOENT')) throw skillInputIntegrity()
    throw error
  }
}

/** Copy and hash an already bounded file, or just verify its bytes when no destination is supplied. */
export async function copyPythonBytes(source: PythonTreeFile, target?: string, signal?: AbortSignal): Promise<string> {
  await pythonDirectory(dirname(source.path))
  const input = await open(source.path, constants.O_RDONLY | noFollow)
  try {
    const before = await input.stat({ bigint: true })
    const unchanged = (stat: BigIntStats) => stat.isFile() && pythonSameFile(stat, source.stat) && stat.size === source.stat.size &&
      stat.mtimeNs === source.stat.mtimeNs && stat.ctimeNs === source.stat.ctimeNs && stat.nlink === source.stat.nlink
    if (!unchanged(before) || await realpath(source.path) !== source.path) throw denied()
    const output = target ? await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600) : undefined
    try {
      const hash = createHash('sha256'), chunk = Buffer.allocUnsafe(64 * 1024)
      let remaining = Number(before.size)
      while (remaining) {
        signal?.throwIfAborted()
        const { bytesRead } = await input.read(chunk, 0, Math.min(chunk.length, remaining), null)
        if (!bytesRead) throw denied()
        hash.update(chunk.subarray(0, bytesRead))
        for (let written = 0; output && written < bytesRead;) {
          const next = await output.write(chunk, written, bytesRead - written)
          if (!next.bytesWritten) throw new PythonFileError('OUTPUT_SAVE_FAILED', 'Could not save Python output.')
          written += next.bytesWritten
        }
        remaining -= bytesRead
      }
      if (!unchanged(await input.stat({ bigint: true })) || !unchanged(await lstat(source.path, { bigint: true }))) throw denied()
      await output?.sync()
      return hash.digest('hex')
    } finally { await output?.close() }
  } finally { await input.close() }
}

/** Runtime watchdog: inspect the entire guest tree, including scratch and overwritten input copies. */
export async function pythonScratchOverBudget(root: string, signal: AbortSignal): Promise<boolean> {
  let count = 0, bytes = 0
  const pending = [root]
  while (pending.length && !signal.aborted) {
    const folder = pending.pop()!
    if (await realpath(folder).catch(() => '') !== folder) continue
    try {
      for await (const entry of await opendir(folder)) {
        if (signal.aborted) return false
        if (++count > maxEntries * 4) return true
        const child = join(folder, entry.name)
        const stat = await lstat(child).catch(error => { if (!pythonErrno(error, 'ENOENT')) throw error })
        if (!stat) continue
        if (stat.isDirectory()) pending.push(child)
        else if (stat.isFile() && (bytes += stat.size) > pythonTreeBytes * 2) return true
      }
    } catch (error) { if (!pythonErrno(error, 'ENOENT') && !pythonErrno(error, 'ENOTDIR')) throw error }
  }
  return false
}
