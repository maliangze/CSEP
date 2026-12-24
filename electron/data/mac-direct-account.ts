import type { BigIntStats } from 'node:fs'
import { lstat, open, unlink } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { pythonDirectory, pythonSameFile } from './python-file-tree'

const invalid = () => new Error('Missing, unsafe or changed macOS direct script account data.')

export function macDirectJournalDirectory(): string {
  const { uid, homedir } = userInfo()
  if (process.platform !== 'darwin' || uid <= 0 || process.getuid?.() !== uid || process.geteuid?.() !== uid ||
      !homedir.startsWith('/') || dirname(homedir) === homedir) throw invalid()
  return join(homedir, 'Library', 'Application Support', 'CSEP-Direct-v1')
}

export function checkPrivate(info: BigIntStats): void {
  if (process.platform !== 'win32' && (info.uid !== BigInt(process.geteuid!()) || (info.mode & 0o077n))) throw invalid()
}

// Device numbers can change on reboot. Bind the canonical location, inode and birth time.
export function identity(info: BigIntStats): string {
  if (!info.ino || info.birthtimeNs <= 0n) throw invalid()
  return `${info.ino}:${info.birthtimeNs}`
}

export async function writeExclusive(file: string, content: (info: BigIntStats) => string): Promise<string> {
  const parent = await pythonDirectory(dirname(file))
  const handle = await open(file, 'wx', 0o600)
  try {
    const text = content(await handle.stat({ bigint: true }))
    await handle.writeFile(text)
    await handle.sync()
    return text
  } catch (error) {
    try {
      const current = await lstat(file, { bigint: true })
      if (current.isFile() && current.nlink === 1n && pythonSameFile(current, await handle.stat({ bigint: true })) &&
          pythonSameFile(parent, await pythonDirectory(dirname(file)))) await unlink(file)
    } catch { /* Do not remove an ambiguous record. */ }
    throw error
  } finally { await handle.close() }
}
