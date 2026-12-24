import type { ChildProcess } from 'node:child_process'
import { statfs } from 'node:fs/promises'
import { PythonFileError, pythonTreeBytes } from '../data/python-file-tree'

// Only for the SHA-256 pinned, single-member gzip tarballs. ISIZE is an estimate
// for these runtimes, not a bound for arbitrary or concatenated gzip streams.
export function macPreparationBytes(archive: Buffer): bigint {
  const expanded = archive.length >= 18 && archive.readUInt16BE(0) === 0x1f8b && archive[2] === 8
    ? archive.readUInt32LE(archive.length - 4) : 0
  if (!expanded || expanded > 1024 ** 3) throw new Error('Invalid bundled macOS runtime size.')
  // Reserve space for filesystem allocation overhead as well as the live guest tree.
  return BigInt(archive.length + expanded + 64 * 1024 ** 2 + 2 * pythonTreeBytes)
}

export async function checkMacPreparationSpace(root: string, archive: Buffer): Promise<void> {
  const disk = await statfs(root, { bigint: true })
  assertMacPreparationSpace(archive, disk.bavail * disk.bsize)
}

export function assertMacPreparationSpace(archive: Buffer, available: bigint): void {
  if (available < macPreparationBytes(archive)) {
    throw new PythonFileError('WORKSPACE_LIMIT_EXCEEDED', '磁盘剩余空间不足，未展开脚本运行环境。')
  }
}

// Only serialize preparation, never the lifetime of the interpreter.
let preparing = false
const waiting = new Set<() => void>()

export async function withMacPreparation<T>(signal: AbortSignal, prepare: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  if (preparing) {
    await new Promise<void>((resolve, reject) => {
      const resume = () => {
        signal.removeEventListener('abort', cancel)
        waiting.delete(resume)
        resolve()
      }
      const cancel = () => {
        waiting.delete(resume)
        reject(signal.reason)
      }
      waiting.add(resume)
      signal.addEventListener('abort', cancel, { once: true })
    })
  } else preparing = true
  try {
    signal.throwIfAborted()
    return await prepare()
  } finally {
    const next = waiting.values().next().value
    if (next) next()
    else preparing = false
  }
}

export function waitForMacExtraction(child: ChildProcess, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let failed = false
    const cancel = () => {
      try { child.kill('SIGKILL') } catch { failed = true }
    }
    // An error (including a failed kill) does not mean the process has closed.
    child.on('error', () => { failed = true })
    child.once('close', code => {
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) reject(signal.reason)
      else if (failed || code !== 0) reject(new Error('Could not extract the bundled macOS runtime.'))
      else resolve()
    })
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
  })
}
