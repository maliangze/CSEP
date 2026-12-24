import { constants } from 'node:fs'
import { lstat, open, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { attachmentImportLimits } from '../../src/shared/attachment-contracts'
import * as identity from '../common/client-identity.json'

const token = /^[a-f0-9]{32}$/
const activation = new RegExp(`^${identity.wechatShareProtocol}://receive/([a-f0-9]{32})$`)
const lifetime = 2 * 60_000

export function parseMacWechatShareUrl(raw: string): string | undefined {
  const match = activation.exec(raw)
  return match?.[0] === raw ? match[1] : undefined
}

async function privateInbox(directory: string): Promise<boolean> {
  const info = await lstat(directory).catch(() => null)
  return !!info?.isDirectory() && (process.getuid === undefined || (info.uid === process.getuid() && (info.mode & 0o077) === 0))
}

export async function discardMacWechatShare(id: string, inbox: string): Promise<void> {
  if (token.test(id) && await privateInbox(inbox)) await unlink(join(inbox, `${id}.zip`)).catch(() => {})
}

export async function receiveMacWechatShare(id: string, inbox: string,
  consume: (archive: Buffer, signal: AbortSignal) => Promise<boolean>): Promise<boolean> {
  if (!token.test(id) || !await privateInbox(inbox)) return false
  const file = join(inbox, `${id}.zip`)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20_000)
  timer.unref()
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.nlink !== 1) return false
    const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    let archive: Buffer
    try {
      const metadata = await fd.stat()
      if (!metadata.isFile() || metadata.nlink !== 1 || metadata.ino !== info.ino || metadata.dev !== info.dev ||
        (process.getuid !== undefined && (metadata.uid !== process.getuid() || (metadata.mode & 0o077) !== 0)) ||
        Date.now() - metadata.mtimeMs > lifetime || metadata.size < 22 || metadata.size > attachmentImportLimits.maxFileBytes) return false
      await unlink(file)
      const bytes = Buffer.alloc(metadata.size + 1)
      let offset = 0
      while (offset < bytes.length) {
        controller.signal.throwIfAborted()
        const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      if (offset !== metadata.size || ![0x04034b50, 0x06054b50].includes(bytes.readUInt32LE(0))) return false
      archive = bytes.subarray(0, offset)
    } finally { await fd.close() }
    return await consume(archive, controller.signal)
  } catch { return false }
  finally {
    clearTimeout(timer)
    controller.abort()
    await unlink(file).catch(() => {})
  }
}

export async function cleanExpiredMacWechatShares(inbox: string, now = Date.now()): Promise<void> {
  if (!await privateInbox(inbox)) return
  const files = await readdir(inbox, { withFileTypes: true }).catch(() => [])
  for (const entry of files) {
    if (!entry.isFile() || !/^[a-f0-9]{32}\.zip$/.test(entry.name)) continue
    const file = join(inbox, entry.name)
    const metadata = await lstat(file).catch(() => undefined)
    if (metadata?.isFile() && now - metadata.mtimeMs > lifetime) await unlink(file).catch(() => {})
  }
}
