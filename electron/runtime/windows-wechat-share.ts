import { Buffer } from 'node:buffer'
import { createConnection } from 'node:net'
import { attachmentImportLimits } from '../../src/shared/attachment-contracts'
import { recordWechatShare } from '../common/wechat-share-log'
import * as identity from '../common/client-identity.json'

const activation = new RegExp(`^(?:--${identity.wechatShareProtocol}=([a-f0-9]{32})|${identity.wechatShareProtocol}://receive/([a-f0-9]{32})/?)$`)

export function parseWindowsWechatShareArg(arg: string): string | undefined {
  const match = activation.exec(arg)
  return match?.[0] === arg ? match[1] ?? match[2] : undefined
}

export function windowsWechatSharePipe(id: string): string {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('WECHAT_TRANSCRIPT_INVALID')
  return `\\\\.\\pipe\\Yutong.WechatShare.v1.${id}`
}

/** One length-prefixed ZIP, one status byte. No paths or open-ended streams. */
export async function receiveWindowsWechatShare(id: string, consume: (archive: Buffer, signal: AbortSignal) => Promise<boolean>): Promise<boolean> {
  const socket = createConnection(windowsWechatSharePipe(id))
  recordWechatShare('pipe_connecting')
  const controller = new AbortController()
  const header = Buffer.alloc(4)
  let bytes: Buffer | undefined
  let offset = 0
  let headerOffset = 0
  let completed = false
  let settled = false
  const accepted = await new Promise<boolean>(resolve => {
    const timeout = setTimeout(() => fail('pipe_timeout'), 20_000)
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (!ok) controller.abort()
      resolve(ok)
    }
    const fail = (stage: 'pipe_timeout' | 'pipe_error' | 'pipe_closed' | 'pipe_invalid_frame' | 'pipe_consumer_failed') => {
      if (!settled) recordWechatShare(stage)
      finish(false)
    }
    socket.once('connect', () => recordWechatShare('pipe_connected'))
    socket.on('error', () => fail('pipe_error'))
    socket.once('close', () => fail('pipe_closed'))
    socket.on('data', (chunk: Buffer) => {
      if (settled) return
      if (completed) { fail('pipe_invalid_frame'); return }
      let remainder = chunk
      if (headerOffset < 4) {
        const read = chunk.copy(header, headerOffset)
        headerOffset += read
        if (headerOffset < 4) return
        remainder = chunk.subarray(read)
        const size = header.readUInt32LE()
        if (size < 22 || size > attachmentImportLimits.maxFileBytes) { fail('pipe_invalid_frame'); return }
        bytes = Buffer.alloc(size)
      }
      if (!bytes || remainder.length > bytes.length - offset) { fail('pipe_invalid_frame'); return }
      offset += remainder.copy(bytes, offset)
      if (offset !== bytes.length) return
      completed = true
      recordWechatShare('pipe_archive_received')
      void Promise.resolve().then(() => consume(bytes!, controller.signal)).then(finish, () => fail('pipe_consumer_failed'))
    })
  })
  if (!socket.destroyed) {
    recordWechatShare(accepted ? 'pipe_ack_queued' : 'pipe_nack_queued')
    socket.end(Buffer.from([accepted ? 1 : 0]), () => socket.destroy())
  }
  return accepted
}
