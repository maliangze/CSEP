import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { attachmentVersion } from '../common/attachment-version'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { resolveUnlinkedChild, resolveUnlinkedDirectory } from './workspace-result-path'
import type { BoundOriginalFile } from '../domain/attachment-input'
import { attachmentImportLimits } from '../../src/shared/attachment-contracts'

export interface LocalAttachment extends BoundOriginalFile { size: number; version: string }

export async function isEmptyAttachment(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => undefined)
  return !!info?.isFile() && info.size === 0
}

export async function localAttachment(path: string): Promise<LocalAttachment> {
  const original = await selectedAttachmentOriginal(path)
  if (!original) throw new Error('ATTACHMENT_ORIGINAL_MISSING')
  const info = await lstat(original.path, { bigint: true }).catch(() => undefined)
  if (!info?.isFile() || info.nlink !== 1n || `${info.dev}:${info.ino}:${info.birthtimeNs}` !== original.identity) throw new Error('ATTACHMENT_SOURCE_CHANGED')
  if (info.size === 0n) throw new Error('ATTACHMENT_EMPTY')
  if (info.size > Number.MAX_SAFE_INTEGER) throw new Error('ATTACHMENT_TOO_LARGE')
  return { ...original, size: Number(info.size), version: attachmentVersion(info) }
}

export async function verifyLocalAttachment(source: LocalAttachment): Promise<void> {
  const current = await localAttachment(source.path)
  if (current.version !== source.version || current.size !== source.size || current.identity !== source.identity) throw new Error('ATTACHMENT_SOURCE_CHANGED')
}

/** Hash, optionally capture a bounded payload or stream into an exclusively opened copy. */
export async function scanAttachment(source: LocalAttachment, options: {
  capture?: boolean; output?: FileHandle; signal?: AbortSignal; expected?: string
} = {}) {
  if (options.capture && source.size > attachmentImportLimits.maxFileBytes) throw new Error('ATTACHMENT_TOO_LARGE')
  options.signal?.throwIfAborted()
  await verifyLocalAttachment(source)
  const file = await open(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(attachmentSourceError)
  try {
    const check = async () => {
      const stat = await file.stat({ bigint: true })
      if (stat.nlink !== 1n || !stat.isFile() || attachmentVersion(stat) !== source.version) throw new Error('ATTACHMENT_SOURCE_CHANGED')
    }
    await check()
    const bytes = options.capture ? Buffer.allocUnsafe(source.size) : undefined
    const buffer = bytes ?? Buffer.allocUnsafe(Math.min(source.size, 1024 * 1024))
    const hash = createHash('sha256')
    for (let offset = 0; offset < source.size;) {
      options.signal?.throwIfAborted()
      const start = bytes ? offset : 0
      const { bytesRead } = await file.read(buffer, start, Math.min(1024 * 1024, source.size - offset), offset)
      if (!bytesRead) throw new Error('ATTACHMENT_SOURCE_CHANGED')
      const chunk = buffer.subarray(start, start + bytesRead)
      hash.update(chunk)
      if (options.output) await options.output.writeFile(chunk)
      offset += bytesRead
    }
    await check()
    await verifyLocalAttachment(source)
    options.signal?.throwIfAborted()
    const sha256 = hash.digest('hex')
    if (options.expected && sha256 !== options.expected) throw new Error('ATTACHMENT_INTEGRITY_MISMATCH')
    return { sha256, bytes }
  } finally { await file.close() }
}

export function attachmentSourceError(error: NodeJS.ErrnoException): never {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error('ATTACHMENT_ORIGINAL_MISSING')
  if (['EACCES', 'EPERM', 'EBUSY'].includes(error.code ?? '')) throw new Error('ATTACHMENT_SOURCE_UNREADABLE')
  throw error
}

export async function isUnlinkedAttachmentPath(path: string): Promise<boolean> {
  const actual = await realpath(path)
  if (actual === path) return true
  if (process.platform !== 'win32') return false
  // An 8.3 alias can expand in any component. Verify each parent and the file before accepting it.
  const parent = await resolveUnlinkedDirectory(dirname(path))
  return (await resolveUnlinkedChild(parent, basename(path), 'file')).path === actual
}

export async function selectedAttachmentOriginal(input: string): Promise<BoundOriginalFile | undefined> {
  try {
    const path = resolve(input)
    if (!await isUnlinkedAttachmentPath(path)) return undefined
    const info = await lstat(path, { bigint: true })
    if (!info.isFile() || info.ino === 0n || info.nlink !== 1n) return undefined
    return { path, identity: `${info.dev}:${info.ino}:${info.birthtimeNs}` }
  } catch { return undefined }
}
