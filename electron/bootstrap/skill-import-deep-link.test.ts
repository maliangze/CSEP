import { EventEmitter } from 'node:events'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { parseWindowsWechatShareArg, receiveWindowsWechatShare, windowsWechatSharePipe } from '../runtime/windows-wechat-share'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { installSkillImportDeepLinks } from './skill-import-deep-link'

class FakeApp extends EventEmitter {
  lock = true
  quits = 0
  requestSingleInstanceLock() { return this.lock }
  quit() { this.quits++ }
}
const url = (id: string) => `sep-import://skills/v1?instanceId=test&sessionId=${id}`

test('Windows share uses the existing single instance entry for cold and warm activation', () => {
  const coldId = 'a'.repeat(32), warmId = 'b'.repeat(32)
  const app = new FakeApp()
  const received: unknown[] = []
  const entry = installSkillImportDeepLinks(app as never, { argv: [`--yutong-wechat-share=${coldId}`], trustedInstances: new Set(['test']), focus() {}, windowsShare: true })
  entry.attachWindowsShare((...args) => { received.push(args) })
  app.emit('second-instance', {}, ['app', `yutong-wechat-share://receive/${warmId}`, url('both')])
  assert.deepEqual(received, [[coldId, true], [warmId, false]])
  assert.equal(entry.hasPendingLinks(), true)
  assert.equal(parseWindowsWechatShareArg(`yutong-wechat-share://receive/${warmId}?path=file`), undefined)
  entry.dispose()
  app.emit('second-instance', {}, ['app', `--yutong-wechat-share=${coldId}`])
  assert.equal(received.length, 2)
})

test('Mac share URLs are delivered through cold and warm single-instance activation', () => {
  const coldId = 'c'.repeat(32), warmId = 'd'.repeat(32)
  const app = new FakeApp()
  const received: unknown[] = []
  const entry = installSkillImportDeepLinks(app as never, {
    argv: [], trustedInstances: new Set(), focus() {}, macShare: true,
  })
  app.emit('open-url', { preventDefault() {} }, `yutong-wechat-share://receive/${coldId}`)
  entry.attachMacShare((...args) => { received.push(args) })
  app.emit('open-url', { preventDefault() {} }, `yutong-wechat-share://receive/${warmId}`)
  app.emit('open-url', { preventDefault() {} }, `yutong-wechat-share://receive/${'e'.repeat(32)}?path=/untrusted`)
  assert.deepEqual(received, [[coldId, true], [warmId, false]])
  entry.dispose()
})

test('Windows named pipe handles split headers and rejects extra bytes or invalid lengths', { skip: process.platform !== 'win32' }, async () => {
  const payload = Buffer.alloc(28, 0x42)
  const header = Buffer.alloc(4)
  header.writeUInt32LE(payload.length)
  for (const mode of ['valid', 'extra', 'invalid']) {
    const id = randomUUID().replaceAll('-', '')
    let end: (value: number) => void = () => undefined
    const reply = new Promise<number>(resolve => { end = resolve })
    const server = createServer(socket => {
      socket.on('error', () => end(-1))
      socket.once('data', data => end(data[0]))
      if (mode === 'invalid') { socket.write(Buffer.alloc(4)); return }
      if (mode === 'extra') { socket.write(Buffer.concat([header, payload, Buffer.from([0])])); return }
      socket.write(header.subarray(0, 2))
      setTimeout(() => socket.write(Buffer.concat([header.subarray(2), payload])), 15)
    })
    await new Promise<void>(resolve => server.listen(windowsWechatSharePipe(id), resolve))
    let called = false
    try {
      const result = await receiveWindowsWechatShare(id, async bytes => { called = true; assert.deepEqual(bytes, payload); return true })
      assert.equal(result, mode === 'valid')
      assert.equal(called, mode === 'valid')
      assert.equal(await reply, mode === 'valid' ? 1 : 0)
    } finally { server.close() }
  }
})
test('queues early cold-start URLs, deduplicates, and accepts non-final argv entries', async () => {
  const app = new FakeApp()
  const received: string[] = []
  const entry = installSkillImportDeepLinks(app as never, { argv: ['app', url('one'), '--flag'], trustedInstances: new Set(['test']), focus() {} })
  assert.equal(entry.hasPendingLinks(), true)
  app.emit('open-url', { preventDefault() {} }, url('one'))
  app.emit('open-url', { preventDefault() {} }, url('two'))
  entry.attach(async link => { received.push(link.sessionId) })
  await setImmediate()
  assert.deepEqual(received, ['one', 'two'])
  assert.equal(entry.hasPendingLinks(), false)
  app.emit('second-instance', {}, ['app', url('three'), '--flag'])
  await setImmediate()
  assert.deepEqual(received, ['one', 'two', 'three'])
  entry.dispose()
  app.emit('open-url', { preventDefault() {} }, url('four'))
  assert.equal(received.length, 3)
})
test('secondary process quits without consuming requests and queue remains bounded', async () => {
  const secondary = new FakeApp()
  secondary.lock = false
  const entry = installSkillImportDeepLinks(secondary as never, { argv: [url('one')], trustedInstances: new Set(['test']), focus() {} })
  assert.equal(entry.primary, false)
  assert.equal(secondary.quits, 1)
  assert.equal(secondary.listenerCount('open-url'), 0)
  const app = new FakeApp()
  const primary = installSkillImportDeepLinks(app as never, { argv: [], trustedInstances: new Set(['test']), focus() {} })
  for (let i = 0; i < 30; i++) app.emit('open-url', { preventDefault() {} }, url(String(i)))
  const received: string[] = []
  primary.attach(async link => { received.push(link.sessionId) })
  await setImmediate()
  assert.equal(received.length, 16)
  primary.dispose()
})

test('Web cold/hot/duplicate links never focus the client; an ordinary second launch still does', async () => {
  const app = new FakeApp()
  let focused = 0
  const entry = installSkillImportDeepLinks(app as never, { argv: ['app', url('one')], trustedInstances: new Set(['test']), focus() { focused++ } })
  app.emit('open-url', { preventDefault() {} }, url('one'))
  app.emit('second-instance', {}, ['app', url('two')])
  app.emit('second-instance', {}, ['app', 'sep-import://invalid'])
  entry.attach(async () => {})
  await setImmediate()
  assert.equal(focused, 0)
  app.emit('second-instance', {}, ['app'])
  assert.equal(focused, 1)
  entry.dispose()
})

test('candidate keeps its single-instance behavior without consuming official deep links', async () => {
  const app = new FakeApp()
  let focused = 0
  const entry = installSkillImportDeepLinks(app as never, {
    argv: ['app', url('startup')], trustedInstances: new Set(['test']), acceptLinks: false, macShare: true, focus() { focused++ },
  })
  const received: string[] = []
  entry.attachMacShare(() => assert.fail('isolated candidate must not receive macOS shares'))
  entry.attach(async link => { received.push(link.sessionId) })
  app.emit('open-url', { preventDefault() {} }, url('event'))
  app.emit('second-instance', {}, ['app', url('second')])
  app.emit('second-instance', {}, ['app'])
  await setImmediate()
  assert.equal(entry.primary, true)
  assert.equal(app.listenerCount('open-url'), 0)
  assert.equal(entry.hasPendingLinks(), false)
  assert.deepEqual(received, [])
  assert.equal(focused, 1)
  entry.dispose()
})
