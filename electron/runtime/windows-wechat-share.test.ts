import * as assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { addLogSink } from '../common/logger'
import { wechatShareLogScope } from '../common/wechat-share-log'
import { receiveWindowsWechatShare, windowsWechatSharePipe } from './windows-wechat-share'

for (const valid of [true, false]) {
  test(`Windows WeChat pipe ${valid ? 'acknowledges the archive' : 'rejects an invalid length in the frame header'}`, {
    skip: process.platform !== 'win32', timeout: 5000,
  }, async t => {
    const id = randomUUID().replaceAll('-', '')
    const archive = Buffer.from('synthetic archive data')
    const header = Buffer.alloc(4)
    header.writeUInt32LE(valid ? archive.length : 1)
    const stages: string[] = []
    t.after(addLogSink(record => {
      if (record.scope === wechatShareLogScope) stages.push(record.message)
    }))
    let receipt: number | undefined
    let gotReceipt!: () => void
    const acknowledged = new Promise<void>(resolve => { gotReceipt = resolve })
    const server = createServer(socket => {
      socket.once('data', data => { receipt = data[0]; gotReceipt(); socket.end() })
      socket.write(valid ? Buffer.concat([header, archive]) : header)
    })
    t.after(() => { server.close() })
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(windowsWechatSharePipe(id), resolve) })
    let consumed = false
    const accepted = await receiveWindowsWechatShare(id, async bytes => {
      consumed = true
      return bytes.equals(archive)
    })
    await acknowledged
    assert.equal(accepted, valid)
    assert.equal(consumed, valid)
    assert.equal(receipt, valid ? 1 : 0)
    assert.deepEqual(stages, ['pipe_connecting', 'pipe_connected', ...(valid ? ['pipe_archive_received', 'pipe_ack_queued'] : ['pipe_invalid_frame', 'pipe_nack_queued'])])
  })
}
