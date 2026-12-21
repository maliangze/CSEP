import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WecomChannelStore } from '../data/wecom-channel-store'
import type { OpenWecomTransport } from '../domain/wecom-channel'
import { WecomChannelService } from './wecom-channel-service'

const owner = { memberId: 'member', enterpriseId: 'tenant' }
const binding = { revision: 'revision', botId: 'bot', botSecret: 'fixture' }

async function until(ready: () => unknown) {
  for (let i = 0; i < 100; i++) {
    if (ready()) return
    await delay(5)
  }
  assert.fail('expected state was not observed')
}

async function fixture(run?: ConstructorParameters<typeof WecomChannelService>[0]['run'],
  resolveDefaultModel: () => Promise<string | undefined> = async () => undefined) {
  let stored: unknown
  let callbacks: Parameters<OpenWecomTransport>[1] | undefined
  let opens = 0
  const sends: string[] = []
  const replies: string[] = []
  const runs: string[] = []
  const service = new WecomChannelService({
    scope: () => owner,
    settings: new WecomChannelStore({
      read: async () => structuredClone(stored),
      write: async (_scope, value) => { stored = structuredClone(value) },
    }),
    authorizeModel: async id => id === 'allowed',
    resolveDefaultModel,
    open: (_credentials, next) => {
      opens++
      callbacks = next
      next.status('online')
      return { stop() {}, async send(to, text) { sends.push(`${to}:${text}`) }, async sendFile() {}, async download() { throw new Error('unexpected download') } }
    },
    run: async input => {
      runs.push(input.runId)
      return run ? run(input) : { state: 'completed', text: 'result' }
    },
  })
  const emit = (id: string, sender: string, text: string, chatId?: string) => callbacks?.message({ id, sender, text, chatId, media: [],
    async reply(_stream, content) { replies.push(content) },
  })
  service.start(owner, binding)
  await until(() => service.state(owner)?.status === 'online')
  const configure = (input: Parameters<WecomChannelService['configure']>[2]) => service.configure(owner, binding, input)
  const pair = async () => {
    await configure({ action: 'pair', modelId: 'allowed' })
    const challenge = service.state(owner)!.challenge!
    emit('pair', 'employee', challenge.text)
    await until(() => service.state(owner)?.challenge?.awaitingConfirmation)
    assert.equal(service.state(owner)?.challenge?.sender, 'employee')
    assert.equal(service.state(owner)?.paired, false)
    await configure({ action: 'confirm', challenge: challenge.id })
  }
  return { service, configure, pair, emit, sends, replies, runs, opens: () => opens,
    status: (status: Parameters<NonNullable<typeof callbacks>['status']>[0]) => callbacks?.status(status) }
}

test('first online prepares pairing without granting access; reconnects keep the existing code', async t => {
  let lookups = 0
  const f = await fixture(undefined, async () => { lookups++; return 'allowed' })
  t.after(() => f.service.stop())
  await until(() => f.service.state(owner)?.challenge)
  const challenge = f.service.state(owner)!.challenge!
  assert.equal(challenge.modelId, 'allowed')
  f.status('retrying')
  f.status('online')
  assert.equal(f.service.state(owner)?.challenge?.id, challenge.id)
  assert.equal(lookups, 1)
  f.emit('regular', 'other', 'start a task')
  f.emit('group-code', 'employee', challenge.text, 'group')
  await assert.rejects(f.configure({ action: 'confirm', challenge: challenge.id }))
  await assert.rejects(f.configure({ action: 'send', chatId: 'employee', content: 'not paired yet' }))
  f.emit('single-code', 'employee', challenge.text)
  await until(() => f.service.state(owner)?.challenge?.awaitingConfirmation)
  assert.equal(f.service.state(owner)?.paired, false)
  assert.deepEqual(f.runs, [])
  assert.deepEqual(f.sends, [])
  await f.configure({ action: 'confirm', challenge: challenge.id })
  assert.equal(f.service.state(owner)?.paired, true)
  f.service.stop()
  f.service.start(owner, binding)
  await until(() => f.service.state(owner)?.status === 'online')
  assert.equal(f.service.state(owner)?.paired, true)
  assert.equal(f.service.state(owner)?.challenge, undefined)
  assert.equal(lookups, 1)
  await f.configure({ action: 'unpair' })
  await until(() => f.service.state(owner)?.status === 'online')
  assert.equal(f.service.state(owner)?.paired, false)
  assert.equal(f.service.state(owner)?.challenge, undefined)
  assert.equal(lookups, 1)
  await f.pair()
  assert.equal(f.service.state(owner)?.paired, true)
})

test('a delayed default model cannot replace a manually requested code or update a stopped session', async t => {
  let resolve!: (value: string) => void
  const f = await fixture(undefined, () => new Promise<string>(done => { resolve = done }))
  t.after(() => f.service.stop())
  await f.configure({ action: 'pair', modelId: 'allowed' })
  const manual = f.service.state(owner)?.challenge?.id
  assert.ok(manual)
  resolve('default')
  await Promise.resolve()
  assert.equal(f.service.state(owner)?.challenge?.id, manual)
  f.service.stop()
  f.service.start(owner, binding)
  await until(() => f.service.state(owner)?.status === 'online')
  f.service.stop()
  resolve('default')
  await Promise.resolve()
  assert.equal(f.service.state(owner), undefined)
})

test('model lookup failure does not stop the connection or block manual pairing', async t => {
  const f = await fixture(undefined, async () => { throw new Error('model catalog unavailable') })
  t.after(() => f.service.stop())
  assert.equal(f.service.state(owner)?.status, 'online')
  assert.equal(f.service.state(owner)?.challenge, undefined)
  await f.pair()
})

test('only confirmed single chats and enabled groups can start runs or receive active sends', async () => {
  const f = await fixture()
  f.service.start(owner, binding)
  assert.equal(f.opens(), 1)
  await assert.rejects(f.configure({ action: 'pair', modelId: 'unknown' }))
  await f.pair()
  assert.equal(f.service.state(owner)?.taskId, undefined)
  f.emit('other', 'unpaired', 'ignore')
  f.emit('discover', 'employee', 'discover', 'group')
  await until(() => f.service.state(owner)?.groups?.length)
  assert.deepEqual(f.runs, [])
  await assert.rejects(f.configure({ action: 'send', chatId: 'group', content: 'outbound' }))
  await f.configure({ action: 'group', chatId: 'group', enabled: true })
  f.emit('turn', 'employee', 'process', 'group')
  f.emit('turn', 'employee', 'duplicate', 'group')
  await until(() => f.replies.includes('result'))
  await f.configure({ action: 'send', chatId: 'group', content: 'outbound' })
  assert.deepEqual(f.sends, ['group:outbound'])
  assert.equal(f.runs.length, 1)
  assert.equal(f.service.state({ ...owner, enterpriseId: 'other' }), undefined)
  f.service.stop()
})

test('a failed admission permits redelivery with the same run ID', async () => {
  let count = 0
  const f = await fixture(async () => {
    if (++count === 1) throw new Error('queue unavailable')
    return { state: 'completed', text: 'recovered' }
  })
  await f.pair()
  f.emit('turn', 'employee', 'process')
  f.emit('turn', 'employee', 'process')
  await until(() => f.replies.includes('recovered'))
  assert.equal(f.runs.length, 2)
  assert.equal(f.runs[0], f.runs[1])
  assert.ok(f.service.state(owner)?.taskId)
  f.service.stop()
})

test('revocation aborts in-flight work and suppresses a late result', async () => {
  let complete!: () => void
  let signal: AbortSignal | undefined
  const result = new Promise<void>(resolve => { complete = resolve })
  const f = await fixture(async input => {
    signal = input.signal
    await result
    return { state: 'completed', text: 'late result' }
  })
  await f.pair()
  f.emit('turn', 'employee', 'process')
  await until(() => signal)
  await f.configure({ action: 'unpair' })
  assert.equal(signal?.aborted, true)
  complete()
  await until(() => f.service.state(owner)?.status === 'online')
  assert.equal(f.service.state(owner)?.paired, false)
  assert.equal(f.replies.includes('late result'), false)
  f.service.stop()
})
