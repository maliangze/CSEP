import * as assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import type { TaskOwnerScope } from '../data/scope-path'
import { ScopePath } from '../data/scope-path'
import { captureWechatWorkspace } from '../data/wechat-workspace'
import { wechatBindingSchema, type ActiveWechatWorkspace, type WechatBinding, type WechatJournal, type WechatWorkspaceLocation } from '../domain/wechat-inbox'
import { wechatConfirmRequest, type WechatPermissionPreset } from '../../src/shared/wechat-connector'
import type { WechatIlinkScan } from '../runtime/wechat-ilink'
import { WechatBindingService } from './wechat-binding-service'
import type { WechatChannelStatus } from './wechat-channel'

const owner = { enterpriseId: 'one', memberId: 'self' }
const scanResult = { state: 'confirmed', credentials: { botToken: 'synthetic-token', botId: 'my-bot', channelVersion: '1.2.3' },
  scannedPeer: 'private-account1234@im.wechat' } as const

function fixture(resolveWorkspace: (taskId: string) => Promise<WechatWorkspaceLocation> = async () => ({ path: 'fixture-workspace', identity: '1:2:3' })) {
  let scope: TaskOwnerScope | null = owner
  let grant = true
  const expires = new AbortController()
  const records = new Map<string, WechatBinding | null>()
  const journals = new Map<string, WechatJournal>()
  const events: string[] = []
  const provisioned: string[] = []
  const provisionedPermissions: WechatPermissionPreset[] = []
  let failFinalize = false
  let stop = async () => {}
  let poll: WechatIlinkScan['poll'] = async () => scanResult
  let report: (status: WechatChannelStatus) => void = () => {}
  let workspace: () => ActiveWechatWorkspace | undefined = () => undefined
  const service = new WechatBindingService({
    scope: { currentScope: () => scope }, storageAvailable: () => true,
    bindings: {
      async read({ enterpriseId }) { return records.get(enterpriseId) },
      async write({ enterpriseId }, data) {
        if (failFinalize && data?.conversation) throw new Error('interrupted commit')
        events.push(data ? 'save' : 'revoke'); records.set(enterpriseId, wechatBindingSchema.nullable().parse(data))
      },
    },
    inbox: { async read({ enterpriseId }) { return journals.get(enterpriseId) }, async clear({ enterpriseId }) { events.push('clear'); journals.delete(enterpriseId) } },
    async createConversation(scope, taskId, model, guard, permissionPreset) {
      guard(); assert.deepEqual(scope, owner); assert.equal(model.modelId, 'model'); assert.equal(model.subscriptionId, 'sub')
      assert.equal(records.get(scope.enterpriseId)?.pendingConversationId, taskId)
      provisioned.push(taskId)
      provisionedPermissions.push(permissionPreset)
      return resolveWorkspace(taskId)
    },
    scanExpiry: () => expires.signal,
    scan: async () => ({ display: () => ({ qrPayload: 'synthetic-qr', backupUrl: 'https://weixin.qq.com/not-a-real-binding' }),
      poll: (...input) => poll(...input), close() { events.push('close') } }),
    openBackup: async url => { events.push(url) },
    authorizeModel: async modelId => grant ? { subscriptionId: 'sub', modelId } : null,
    open: async (boundOwner, _binding, current, onStatus, readWorkspace) => {
      events.push(`open:${boundOwner.enterpriseId}`)
      report = onStatus
      workspace = readWorkspace
      return { channel: { start() { assert.ok(current()); onStatus('online') }, async stop() { assert.equal(current(), false); events.push('stop'); await stop() } },
        async settled(runId) { events.push(runId) },
        async approve() { return current() },
        async sendText(body, signal) { signal.throwIfAborted(); assert.ok(current()); events.push(`text:${body}`); return true },
        async sendConversationMedia(load, signal, runId) {
          signal.throwIfAborted(); await load(signal); signal.throwIfAborted(); events.push(`conversation-send:${runId ?? 'desktop'}`); return true
        },
        media: { async list() { events.push(`list:${_binding.taskId}`); return [] },
          async save() { events.push(`save:${_binding.taskId}`) }, async send() { events.push(`send:${_binding.taskId}`); return true } } }
    },
  })
  return { service, events, records, journals, expires, provisioned, provisionedPermissions, setScope: (value: typeof scope) => { scope = value },
    failFinalize: (value: boolean) => { failFinalize = value },
    workspace: () => workspace(),
    denyModel: () => { grant = false }, setStop: (callback: typeof stop) => { stop = callback },
    setPoll: (callback: typeof poll) => { poll = callback }, report: (state: WechatChannelStatus) => report(state) }
}

test('confirmed binding provisions a new conversation once and preserves its workspace grant on restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-shared-binding-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const work = join(root, 'workspace'), data = join(root, 'app-data')
  await mkdir(work); await mkdir(data)
  const location = await captureWechatWorkspace(work, data)
  const h = fixture(async () => location)
  await h.service.resume()
  const attached = await bind(h), taskId = attached.conversation!.taskId
  assert.notEqual(taskId, attached.taskId)
  assert.deepEqual(h.provisioned, [taskId])
  assert.deepEqual(h.provisionedPermissions, ['workspace-edit'])
  assert.equal(h.service.state().taskId, taskId)
  assert.equal(h.service.state().sharedConversation, true)
  assert.equal(h.service.state().workspacePath, location.path)
  assert.deepEqual(await h.service.media(taskId).list(), [])
  assert.throws(() => h.service.media(attached.taskId))
  const source = { bindingId: attached.bindingId, revision: attached.conversation!.workspace.revision }
  const runId = `wechat-${'f'.repeat(64)}`, signal = new AbortController().signal
  await assert.rejects(h.service.conversationTurn(taskId, randomUUID(), runId, source, signal))
  const active = await h.service.conversationTurn(taskId, runId, runId, source, signal)
  assert.equal(active.fullFileAccess, undefined)
  const file = async () => ({ kind: 'file' as const, name: 'fixture.txt', bytes: Buffer.from('fixture'), mimeType: 'text/plain' })
  const accountSend = h.service.outbound(owner, signal)
  assert.equal(await accountSend.sendText('fixture'), true)
  await assert.rejects(h.service.outbound({ ...owner, enterpriseId: 'other' }, signal).sendText('wrong account'))
  const cancelled = new AbortController()
  cancelled.abort()
  await assert.rejects(accountSend.sendText('cancelled', cancelled.signal), { name: 'AbortError' })
  assert.equal(h.service.conversationFiles(attached.taskId, location.path, signal), undefined)
  assert.equal(h.service.conversationFiles(taskId, data, signal), undefined)
  const desktopSend = h.service.conversationFiles(taskId, location.path, signal)
  assert.equal(await desktopSend?.send(file), true)
  const wechatSend = h.service.conversationFiles(taskId, location.path, signal, runId)
  assert.equal(await wechatSend?.send(file), true)
  assert.deepEqual(h.events.filter(event => event.startsWith('conversation-send:')), ['conversation-send:desktop', `conversation-send:${runId}`])
  await h.service.stop()
  assert.equal(active.workspace.signal.aborted, true)
  await assert.rejects(desktopSend!.send(file), { name: 'AbortError' })
  await h.service.resume()
  assert.equal(h.service.state().taskId, taskId)
  assert.deepEqual(h.provisioned, [taskId])
  const restored = await h.service.conversationTurn(taskId, runId, runId, source, signal)
  await h.service.disconnect()
  assert.equal(restored.workspace.signal.aborted, true)
  await assert.rejects(h.service.conversationTurn(taskId, runId, runId, source, signal))
  const rebound = await bind(h)
  assert.notEqual(rebound.conversation!.taskId, taskId)
  await assert.rejects(accountSend.sendText('old binding'))
  assert.deepEqual(h.events.filter(event => event.startsWith('text:')), ['text:fixture'])
  await h.service.stop()
})

test('cancellation creates nothing; interrupted provisioning resumes with the reserved ID', async () => {
  const h = fixture()
  await h.service.resume()
  const scanId = randomUUID()
  await h.service.begin(scanId)
  await h.service.poll(scanId)
  h.service.cancel(scanId)
  await assert.rejects(h.service.confirm(scanId, 'model'))
  assert.deepEqual(h.provisioned, [])
  h.failFinalize(true)
  await assert.rejects(bind(h, 'read-only'), /interrupted commit/)
  const id = h.records.get(owner.enterpriseId)?.pendingConversationId
  assert.ok(id)
  assert.equal(h.records.get(owner.enterpriseId)?.pendingPermissionPreset, 'read-only')
  assert.deepEqual(h.provisioned, [id])
  assert.equal(h.events.includes('open:one'), false)
  h.failFinalize(false)
  await h.service.stop()
  await h.service.resume()
  assert.deepEqual(h.provisioned, [id, id])
  assert.deepEqual(h.provisionedPermissions, ['read-only', 'read-only'])
  assert.equal(h.records.get(owner.enterpriseId)?.pendingConversationId, undefined)
  assert.equal(h.records.get(owner.enterpriseId)?.pendingPermissionPreset, undefined)
  assert.equal(h.service.state().taskId, id)
})

test('managed workspace capture only exempts the dedicated workspace for the reserved conversation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-managed-workspace-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const id = randomUUID(), otherId = randomUUID(), paths = new ScopePath(root)
  const workspace = paths.defaultWorkspaceDir(owner, id), sibling = paths.defaultWorkspaceDir(owner, otherId)
  await mkdir(workspace, { recursive: true }); await mkdir(sibling, { recursive: true })
  assert.equal((await captureWechatWorkspace(workspace, root, id)).path, workspace)
  await assert.rejects(captureWechatWorkspace(workspace, root))
  await assert.rejects(captureWechatWorkspace(sibling, root, id))
  await assert.rejects(captureWechatWorkspace(dirname(workspace), root, id))
})

test('binding input defaults to workspace edit and requires explicit consent for full access', () => {
  const input = { scanId: randomUUID(), modelId: 'model', allowScannedAccount: true }
  assert.equal(wechatConfirmRequest.parse(input).permissionPreset, 'workspace-edit')
  assert.equal(wechatConfirmRequest.parse({ ...input, permissionPreset: 'read-only' }).permissionPreset, 'read-only')
  assert.equal(wechatConfirmRequest.safeParse({ ...input, permissionPreset: 'full-local' }).success, false)
  assert.equal(wechatConfirmRequest.safeParse({ ...input, permissionPreset: 'full-local', allowFullFileAccess: false }).success, false)
  assert.equal(wechatConfirmRequest.parse({ ...input, permissionPreset: 'full-local', allowFullFileAccess: true }).permissionPreset, 'full-local')
})

test('full file access requires consent and survives interrupted provisioning until unbound', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-full-grant-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const work = join(root, 'work'), data = join(root, 'app-data')
  await mkdir(work); await mkdir(data)
  const location = await captureWechatWorkspace(work, data)
  const h = fixture(async () => location)
  await h.service.resume()
  const scanId = randomUUID()
  await h.service.begin(scanId)
  await h.service.poll(scanId)
  await assert.rejects(h.service.confirm(scanId, 'model', 'full-local'), /请确认允许绑定的微信账号/)
  assert.equal(h.records.size, 0)
  assert.deepEqual(h.provisioned, [])
  h.failFinalize(true)
  await assert.rejects(h.service.confirm(scanId, 'model', 'full-local', true), /interrupted commit/)
  const pending = h.records.get(owner.enterpriseId)
  assert.equal(pending?.pendingPermissionPreset, 'full-local')
  assert.equal(pending?.pendingFullFileAccess, true)
  h.failFinalize(false)
  await h.service.stop()
  await h.service.resume()
  const bound = h.records.get(owner.enterpriseId)!
  assert.equal(bound.pendingFullFileAccess, undefined)
  assert.equal(bound.conversation?.fullFileAccess, true)
  assert.equal(bound.conversation?.taskId, pending?.pendingConversationId)
  assert.deepEqual(h.provisionedPermissions, ['full-local', 'full-local'])
  const { taskId, workspace } = bound.conversation!
  const desktopAccess = () => h.service.hasConversationFullFileAccess(owner, taskId, workspace.path)
  assert.equal(desktopAccess(), true)
  assert.equal(h.service.hasConversationFullFileAccess(owner, randomUUID(), workspace.path), false)
  assert.equal(h.service.hasConversationFullFileAccess(owner, taskId, data), false)
  assert.equal(h.service.hasConversationFullFileAccess({ ...owner, memberId: 'other' }, taskId, workspace.path), false)
  const runId = `wechat-${'a'.repeat(64)}`, signal = new AbortController().signal
  const source = { bindingId: bound.bindingId, revision: workspace.revision }
  const turn = () => h.service.conversationTurn(taskId, runId, runId, source, signal)
  assert.equal((await turn()).fullFileAccess, true)
  await h.service.stop()
  await h.service.resume()
  const restored = await turn()
  assert.equal(restored.fullFileAccess, true)
  assert.equal(desktopAccess(), true)
  await h.service.disconnect()
  assert.equal(desktopAccess(), false)
  assert.throws(() => restored.assertCurrent())
  await assert.rejects(turn())
  const restricted = (await bind(h)).conversation!
  assert.equal(restricted.fullFileAccess, undefined)
  assert.equal(h.service.hasConversationFullFileAccess(owner, restricted.taskId, restricted.workspace.path), false)
  await h.service.stop()
})

async function bind(harness: ReturnType<typeof fixture>, permissionPreset?: WechatPermissionPreset): Promise<WechatBinding> {
  const id = randomUUID()
  await harness.service.begin(id)
  await harness.service.poll(id)
  await harness.service.confirm(id, 'model', permissionPreset)
  return harness.records.get(owner.enterpriseId)!
}

test('workspace grant is opt-in, persists across restart and aborts stale grants and desktop selections', async t => {
  const temp = resolve(tmpdir())
  const root = await mkdtemp(join(temp, 'csep-wechat-grant-'))
  assert.equal(dirname(resolve(root)), temp)
  t.after(() => rm(root, { recursive: true, force: true }))
  const privateRoot = join(root, 'app-data'), selected = join(root, 'work')
  await mkdir(privateRoot); await mkdir(selected)
  await assert.rejects(captureWechatWorkspace(root, privateRoot))
  await assert.rejects(captureWechatWorkspace(privateRoot, privateRoot))
  const location = await captureWechatWorkspace(selected, privateRoot)
  const h = fixture()
  const binding: WechatBinding = { version: 1, taskId: randomUUID(), bindingId: randomUUID(), modelId: 'model', subscriptionId: 'sub',
    credentials: { ...scanResult.credentials, senderId: scanResult.scannedPeer } }
  h.records.set(owner.enterpriseId, binding)
  await h.service.resume()
  assert.equal(h.workspace(), undefined)
  const oldDialog = h.service.workspaceChange(binding.taskId)
  await h.service.workspaceChange(binding.taskId)(location)
  const grant = h.workspace()!
  assert.equal(h.service.state().workspacePath, location.path)
  await assert.rejects(oldDialog(location))
  await h.service.stop()
  assert.equal(grant.signal.aborted, true)
  await h.service.resume()
  const restored = h.workspace()!
  assert.equal(restored.revision, grant.revision)
  await h.service.workspaceChange(binding.taskId)(undefined)
  assert.equal(restored.signal.aborted, true)
  assert.equal(h.workspace(), undefined)
  assert.equal(h.records.get(owner.enterpriseId)?.workspace, undefined)
  await h.service.stop()
})

test('scan and PIN do not authorize; confirmation stores one sender and one authorized model', async () => {
  const { service, records, events, setPoll } = fixture()
  setPoll(async (_signal, pin) => pin === '0123' ? scanResult : { state: 'need_pin' })
  await service.resume()
  const id = randomUUID()
  const display = await service.begin(id)
  assert.deepEqual(Object.keys(display).sort(), ['expiresAt', 'hasBackupLink', 'qrPayload', 'scanId'])
  await service.openBackup(id)
  assert.equal(events[0], 'https://weixin.qq.com/not-a-real-binding')
  await assert.rejects(service.confirm(id, 'model'))
  assert.deepEqual(await service.poll(id), { state: 'need_pin' })
  assert.deepEqual(await service.poll(id, '0123'), { state: 'awaiting_consent' })
  assert.equal(records.size, 0)
  assert.equal(service.state().status, 'unbound')
  await service.confirm(id, 'model')
  const binding = records.get('one')!
  assert.equal(binding.credentials.senderId, scanResult.scannedPeer)
  assert.equal(service.state().status, 'online')
  assert.equal(service.state().taskId, binding.conversation?.taskId)
  await service.settled(binding.taskId, 'wrong-tenant', { ...owner, enterpriseId: 'two' })
  await service.settled(binding.taskId, 'matching-run', owner)
  assert.equal(events.includes('wrong-tenant'), false)
  assert.equal(events.at(-1), 'matching-run')
})

test('expiry clears pending consent and model denial leaves no persisted credential', async () => {
  const harness = fixture(), { service, records, expires } = harness
  harness.denyModel()
  await service.resume()
  const id = randomUUID()
  await service.begin(id)
  await service.poll(id)
  await assert.rejects(service.confirm(id, 'model'))
  expires.abort()
  assert.deepEqual(await service.poll(id), { state: 'expired' })
  await assert.rejects(service.confirm(id, 'model'))
  assert.equal(records.size, 0)
})

test('a late scan response cannot authorize a new login of the same owner', async () => {
  const harness = fixture(), { service, records } = harness
  await service.resume()
  const id = randomUUID()
  let finish!: () => void
  harness.setPoll(async () => { await new Promise<void>(resolve => { finish = resolve }); return scanResult })
  await service.begin(id)
  const pending = service.poll(id)
  await service.stop()
  await service.resume()
  const replacement = randomUUID()
  await service.begin(replacement)
  service.cancel(id)
  finish()
  assert.deepEqual(await pending, { state: 'expired' })
  await assert.rejects(service.confirm(id, 'model'))
  assert.equal(records.size, 0)
})

test('disconnect waits for old writes, revokes the binding before clearing context, and rebinds with a new identity', async () => {
  const harness = fixture(), { service, records, events } = harness
  await service.resume()
  const first = await bind(harness)
  let finish!: () => void
  harness.setStop(() => new Promise<void>(resolve => { finish = resolve }))
  const disconnecting = service.disconnect()
  assert.equal(service.state().status, 'loading')
  await setImmediate()
  assert.equal(records.get('one'), first)
  assert.deepEqual(events.slice(-1), ['stop'])
  finish()
  await disconnecting
  assert.deepEqual(events.slice(-2), ['revoke', 'clear'])
  const second = await bind(harness)
  assert.notEqual(second.bindingId, first.bindingId)
  assert.notEqual(second.taskId, first.taskId)
})

test('login restores only its owner, waits for prior stop, and never restarts a persisted expired binding', async () => {
  const harness = fixture(), { service, events, journals } = harness
  await service.resume()
  const binding = await bind(harness)
  harness.report('rebind')
  journals.set('one', { version: 1, bindingId: binding.bindingId, taskId: binding.taskId, cursor: '', status: 'rebind', entries: [] })
  let finish!: () => void
  harness.setStop(() => new Promise<void>(resolve => { finish = resolve }))
  const stopped = service.stop()
  harness.setScope({ ...owner, enterpriseId: 'two' })
  const resuming = service.resume()
  await setImmediate()
  assert.equal(service.state().status, 'loading')
  finish()
  await Promise.all([stopped, resuming])
  assert.equal(service.state().status, 'unbound')
  await service.stop()
  harness.setScope(owner)
  await service.resume()
  assert.equal(service.state().status, 'rebind')
  assert.equal(service.state().taskId, binding.conversation?.taskId)
  assert.deepEqual(events.filter(event => event.startsWith('open:')), ['open:one'])
})

test('only the current online conversation can access media, including after native dialogs return', async () => {
  const harness = fixture(), { service, events } = harness
  await service.resume()
  const first = await bind(harness)
  const stale = service.media(first.conversation!.taskId)
  assert.deepEqual(await stale.list(), [])
  assert.throws(() => service.media(randomUUID()))
  await service.disconnect()
  const second = await bind(harness)
  assert.throws(() => service.media(first.conversation!.taskId))
  assert.throws(() => stale.save('id', 'unused'))
  assert.throws(() => stale.send('image', 'unused'))
  await assert.rejects(stale.list())
  await service.media(second.conversation!.taskId).send('image', 'synthetic-file')
  harness.report('rebind')
  assert.throws(() => service.media(second.conversation!.taskId))
  assert.deepEqual(events.filter(event => /^(list|save|send):/.test(event)), [`list:${first.taskId}`, `send:${second.taskId}`])
})
