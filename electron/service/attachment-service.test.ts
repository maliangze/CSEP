import { mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { strToU8, zipSync } from 'fflate'
import { AttachmentStore } from '../data/attachment-store'
import type { AttachmentStorePort } from '../data/attachment-store'
import { scanAttachmentFolder } from '../data/attachment-folder'
import type { TaskOwnerScope } from '../data/scope-path'
import { AttachmentService } from './attachment-service'
import { WechatShareInbox } from './wechat-share-inbox'
import { ResultFileService } from './result-file-service'
import { AppError } from '../errors/app-error'
import { runtimeAttachmentReadScope, runtimeFileToolPolicy, runtimeOriginalFiles } from '../runtime/file-tool-policy'
import { evaluateToolCall, managedFileWriteAccess } from '../../pi-extension/guard'
import { prepareConversationAttachments } from '../runtime/conversation-attachments'
import { extractAttachment } from '../runtime/attachment-extractor'

const ownerA: TaskOwnerScope = { memberId: 'member-a', enterpriseId: 'enterprise-a' }
const ownerB: TaskOwnerScope = { memberId: 'member-b', enterpriseId: 'enterprise-a' }
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64')
const jpeg = Buffer.from('ffd8ffc0000b080001000101011100ffda0008010100003f0000ffd9', 'hex')

function mp4Box(type: string, payload: Buffer): Buffer {
  const box = Buffer.alloc(8 + payload.length)
  box.writeUInt32BE(box.length, 0)
  box.write(type, 4, 'ascii')
  payload.copy(box, 8)
  return box
}

const motionPhoto = Buffer.concat([
  jpeg,
  mp4Box('ftyp', Buffer.from('mp42\0\0\0\0isommp42', 'ascii')),
  mp4Box('mdat', Buffer.from([1])),
  mp4Box('moov', Buffer.concat([mp4Box('mvhd', Buffer.alloc(0)), mp4Box('trak', Buffer.alloc(0))])),
])

test('clipboard paths are imported in order without concurrent reads and stop after a rejected file', async t => {
  const service = new AttachmentService({ get: async () => ({ status: 'open', expiresAt: Date.now() + 60_000, attachments: [] }) } as unknown as AttachmentStorePort, () => ownerA)
  const paths = Array.from({ length: 128 }, (_, index) => `file-${index}.txt`)
  let busy = false
  const failure = new Error('ATTACHMENT_TOTAL_TOO_LARGE')
  const importFile = t.mock.method(service, 'importFile', async (...[, , , path]: Parameters<AttachmentService['importFile']>) => {
    assert.equal(busy, false)
    busy = true
    await new Promise<void>(resolve => setImmediate(resolve))
    busy = false
    if (path === paths[1]) throw failure
    return {} as Awaited<ReturnType<AttachmentService['importFile']>>
  })
  await assert.rejects(service.importFiles('session-a', 'op-a', paths, 'paste-file'), failure)
  assert.deepEqual(importFile.mock.calls.map(call => call.arguments),
    paths.slice(0, 2).map(path => [ownerA, 'session-a', 'op-a', path, 'paste-file']))
})

test('picker, native drop and paste skip empty files in order without leaking paths or hiding other errors', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sep-empty-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const service = AttachmentService.fromUserData(root, () => ownerA)
  const [a, empty, b, second] = ['a.txt', 'empty.txt', 'b.txt', '空\u202E.txt'].map(name => join(root, name))
  await Promise.all([writeFile(a, 'first'), writeFile(empty, ''), writeFile(b, 'last'), writeFile(second, '')])
  for (const add of [service.importSelectedFiles.bind(service), service.importPastedFiles.bind(service),
    (id: string, op: string, paths: string[]) => service.importDroppedFiles(id, op, 'compose', paths)]) {
    const { sessionId } = await service.beginSession({ kind: 'compose', composerId: 'compose' })
    assert.deepEqual(await add(sessionId, 'empty', [empty, second]), ['empty.txt', '空.txt'])
    assert.deepEqual((await service.listSession(sessionId))?.attachments, [])
    assert.deepEqual(await add(sessionId, 'mix', [a, empty, b, second]), ['empty.txt', '空.txt'])
    assert.deepEqual((await service.listSession(sessionId))?.attachments.map(item => item.displayName), ['a.txt', 'b.txt'])
    await assert.rejects(add(sessionId, 'overflow', Array(127).fill(a)), /已添加 2 个附件.*126/)
    await assert.rejects(add(sessionId, 'missing', [join(root, 'gone.txt'), b]), /ATTACHMENT_ORIGINAL_MISSING/)
    assert.equal((await service.listSession(sessionId))?.attachments.length, 2)
    await assert.rejects(service.importPastedFiles(sessionId, 'images', [a], 126), /还可添加 126/)
    assert.deepEqual(await service.importPastedFiles(sessionId, 'fit', [a, empty], 125), ['empty.txt'])
    assert.equal((await service.listSession(sessionId))?.attachments.length, 3)
  }
})

test('folder scan exposes 128 eligible files and reports when further candidates are omitted', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sep-attachment-folder-limit-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (let index = 0; index < 128; index++) await writeFile(join(root, `clip-${index}.mp4`), 'fixture')
  await writeFile(join(root, 'ignored.txt'), 'not media')
  const complete = await scanAttachmentFolder(root)
  assert.equal(complete.entries.length, 128)
  assert.equal(complete.truncated, false)
  await writeFile(join(root, 'extra.mp4'), 'fixture')
  const limited = await scanAttachmentFolder(root)
  assert.equal(limited.entries.length, 128)
  assert.equal(limited.truncated, true)
})

test('only a cold activation can survive first login, and later workspace transitions invalidate in-flight shares', async () => {
  let active: TaskOwnerScope | null = null
  const inbox = new WechatShareInbox(() => active)
  const zip = Buffer.from(zipSync({ '聊天记录.txt': strToU8('synthetic chat') }))
  const signal = new AbortController().signal
  const transfer = (consume: (bytes: Buffer, signal: AbortSignal) => Promise<boolean>) => consume(zip, signal)
  assert.equal(await inbox.receive(false, transfer), false)
  assert.equal(await inbox.receive(true, transfer), true)
  assert.equal(inbox.state(ownerA), undefined)
  inbox.changingWorkspace(true)
  active = ownerA
  assert.equal(inbox.state(ownerA), undefined)
  inbox.workspaceReady()
  const state = inbox.state(ownerA)!
  assert.deepEqual(Object.keys(state).sort(), ['expiresAt', 'requiresOpen', 'shareId'])
  assert.equal(state.requiresOpen, true)
  assert.equal(inbox.take(ownerB, state.shareId), undefined)
  assert.equal(inbox.take(ownerA, state.shareId)?.text, 'synthetic chat')
  assert.equal(inbox.take(ownerA, state.shareId), undefined)
  const delivered = inbox.receive(false, async consume => {
    inbox.changingWorkspace(true)
    active = { ...ownerA, enterpriseId: 'new-enterprise' }
    inbox.workspaceReady()
    return transfer(consume)
  })
  assert.equal(await delivered, false)
  assert.equal(inbox.state(active!), undefined)
  inbox.changingWorkspace(false)
  active = null
  assert.equal(await inbox.receive(true, transfer), false)
})

test('WeChat preview stays uncommitted until confirmed, is scope-bound, and adds the exact reviewed text once', async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-wechat-transcript-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, '项目群.zip')
  const text = '2026-12-07 10:00 甲\n请周四前发报价'
  await writeFile(path, zipSync({ '聊天记录.txt': strToU8(text), 'image.png': png }))
  let owner = ownerA
  const store = new AttachmentStore(root, undefined, extractAttachment)
  const service = new AttachmentService(store, () => owner)
  const composerId = 'home-current'
  const { sessionId } = await service.beginSession({ kind: 'compose', composerId })
  const draft = { ...ownerA, sessionId, composerId }
  const ordinary = await service.beginSession({ kind: 'compose', composerId: 'ordinary-picker' })
  await service.importSelectedFiles(ordinary.sessionId, 'pick-zip', [path])
  const [zip] = (await service.listSession(ordinary.sessionId))!.attachments
  assert.equal(zip.displayName, '项目群.zip')
  assert.deepEqual(await store.read(ownerA, ordinary.sessionId, zip.attachmentId), await readFile(path))
  const receive = (bytes: Buffer) => service.wechatShares.receive(false, consume => consume(bytes, new AbortController().signal))
  const original = await readFile(path)
  assert.equal(await receive(Buffer.from('not a ZIP')), false)
  assert.equal(service.wechatShares.state(ownerA), undefined)
  const open = async (bytes: Buffer) => {
    assert.equal(await receive(bytes), true)
    const share = service.wechatShares.state(ownerA)!
    assert.equal(await receive(bytes), true)
    assert.equal(service.wechatShares.state(ownerA)?.shareId, share.shareId)
    assert.equal(service.wechatShares.state({ ...ownerA, enterpriseId: 'other' }), undefined)
    await assert.rejects(service.openWechatShare({ ...draft, composerId: 'home-other', shareId: share.shareId }))
    return service.openWechatShare({ ...draft, shareId: share.shareId })
  }
  const discarded = await open(original)
  assert.equal(discarded.text, text)
  assert.deepEqual(discarded.files, [{ displayName: 'image.png', byteLength: png.length, kind: 'image', preview: 'image' }])
  assert.deepEqual((await service.listSession(sessionId))?.attachments, [])
  service.cancelWechatSharePreview(ownerA, sessionId, discarded.previewId)
  await assert.rejects(service.confirmWechatShare({ ...draft, previewId: discarded.previewId }), /WECHAT_TRANSCRIPT_EXPIRED/)
  const archive = (variant: string) => Buffer.from(zipSync({ '聊天记录.txt': strToU8(text), 'ignored.txt': strToU8(variant) }))
  const preview = await open(archive('second'))
  const otherSession = await service.beginSession({ kind: 'compose', composerId: 'home-other' })
  await assert.rejects(service.confirmWechatShare({ ...draft, sessionId: otherSession.sessionId, composerId: 'home-other', previewId: preview.previewId }), /WECHAT_TRANSCRIPT_EXPIRED/)
  owner = ownerB
  await assert.rejects(service.confirmWechatShare({ ...draft, previewId: preview.previewId }))
  owner = ownerA
  await service.stop()
  await assert.rejects(service.confirmWechatShare({ ...draft, previewId: preview.previewId }), /WECHAT_TRANSCRIPT_EXPIRED/)
  const doc = Buffer.from('文档内容')
  const approved = await open(Buffer.from(zipSync({ '聊天记录.txt': strToU8(text), 'media/image.jpg': png, 'files/说明.txt': doc })))
  assert.deepEqual(approved.files, [
    { displayName: 'image.png', byteLength: png.length, kind: 'image', preview: 'image' },
    { displayName: '说明.txt', byteLength: doc.length, kind: 'document', preview: 'document' },
  ])
  const results = await Promise.allSettled([service.confirmWechatShare({ ...draft, previewId: approved.previewId }), service.confirmWechatShare({ ...draft, previewId: approved.previewId })])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  const session = (await service.listSession(sessionId))!
  assert.equal(session.attachments.length, 3)
  const [item, image, file] = session.attachments
  assert.equal(item.displayName, '微信聊天记录.txt')
  assert.equal(item.extractionStatus, 'ready')
  assert.equal((await store.read(ownerA, sessionId, item.attachmentId)).toString('utf8'), text)
  assert.equal(image.displayName, 'image.png')
  assert.equal(image.mediaType, 'image/png')
  assert.equal(image.extractionStatus, 'not-required')
  assert.equal(file.extractionStatus, 'ready')
  assert.deepEqual(await store.read(ownerA, sessionId, image.attachmentId), png)
  assert.deepEqual(await store.read(ownerA, sessionId, file.attachmentId), doc)
  const refs = session.attachments.map(({ attachmentId, sha256 }) => ({ attachmentId, sha256 }))
  await service.claimTask(sessionId, 'wechat-transcript-test', refs)
  const input = await service.resolveTaskInputs(ownerA, 'wechat-transcript-test', refs)
  assert.equal(input.attachments[0]?.originalFile, undefined)
  assert.equal((await store.readTask(ownerA, 'wechat-transcript-test', item.attachmentId)).toString('utf8'), text)
  assert.equal(input.images.length, 1)
  assert.deepEqual(await store.readTask(ownerA, 'wechat-transcript-test', file.attachmentId), doc)
})

test('WeChat previews mixed files before import and revokes streams on cancel, confirm or scope change', async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-wechat-mixed-files-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let owner = ownerA
  const store = new AttachmentStore(root)
  const service = new AttachmentService(store, () => owner)
  const results = new ResultFileService({ scope: { currentScope: () => owner },
    wechatMedia: input => service.resolveWechatMediaPreview(input),
    store: { open: async () => assert.fail('must not use the saved-file store'), revealPath: async () => assert.fail(), actionFile: async () => assert.fail() },
    reveal: assert.fail,
  })
  t.after(() => results.clear())
  const composerId = 'home-mixed-files'
  const { sessionId } = await service.beginSession({ kind: 'compose', composerId })
  const clip = mp4Box('ftyp', Buffer.from('preview fixture'))
  const files = {
    '图片.png': png, '片段.mp4': clip, '录音.wav': strToU8('local bytes'),
    '说明.md': strToU8('# 内容'), '资料.zip': zipSync({ '说明.txt': strToU8('test') }), '数据.bin': strToU8('opaque'),
  }
  const open = async (variant: string) => {
    const bytes = Buffer.from(zipSync({ '聊天记录.txt': strToU8(variant), ...files }))
    assert.equal(await service.wechatShares.receive(false, consume => consume(bytes, new AbortController().signal)), true)
    return service.openWechatShare({ ...ownerA, sessionId, composerId, shareId: service.wechatShares.state(ownerA)!.shareId })
  }
  const current = await open('第一次分享')
  assert.deepEqual(current.files.map(file => [file.kind, file.preview]), [
    ['image', 'image'], ['video', 'video'], ['audio', 'audio'], ['document', 'document'], ['archive', undefined], ['other', undefined],
  ])
  const request = { sessionId, wechatPreviewId: current.previewId, fileIndex: 1 }
  const video = await results.preview(request)
  assert.equal(video.kind, 'video')
  const range = await results.handle(new Request(video.url, { headers: { range: 'bytes=2-6' } }))
  assert.equal(range.status, 206)
  assert.equal(range.headers.get('content-type'), 'video/mp4')
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), clip.subarray(2, 7))
  const document = await service.readWechatDocumentPreview({ ...request, fileIndex: 3 })
  assert.equal(document.format, 'md')
  assert.deepEqual(new Uint8Array(document.bytes), files['说明.md'])
  assert.equal((await service.listSession(sessionId))?.attachments.length, 0)
  await assert.rejects(results.preview({ ...request, fileIndex: 4 }), /ATTACHMENT_PREVIEW_UNSUPPORTED/)
  await assert.rejects(results.preview({ ...request, fileIndex: 31 }), { code: 'NOT_FOUND' })
  const otherSession = await service.beginSession({ kind: 'compose', composerId: 'home-other-files' })
  await assert.rejects(results.preview({ ...request, sessionId: otherSession.sessionId }), /WECHAT_TRANSCRIPT_EXPIRED/)
  owner = ownerB
  assert.equal((await results.handle(new Request(video.url))).status, 403)
  await assert.rejects(service.readWechatDocumentPreview({ ...request, fileIndex: 3 }))
  owner = ownerA
  const image = await results.preview({ ...request, fileIndex: 0 })
  assert.deepEqual(Buffer.from(await (await results.handle(new Request(image.url))).arrayBuffer()), png)
  service.cancelWechatSharePreview(ownerA, sessionId, current.previewId)
  assert.equal((await results.handle(new Request(image.url))).status, 403)
  await assert.rejects(document.validate, /WECHAT_TRANSCRIPT_EXPIRED/)
  const approved = await open('第二次分享')
  const audio = await results.preview({ ...request, wechatPreviewId: approved.previewId, fileIndex: 2 })
  assert.equal(audio.kind, 'audio')
  const committed = await service.confirmWechatShare({ ...ownerA, sessionId, composerId, previewId: approved.previewId })
  for (const name of ['资料.zip', '数据.bin']) {
    const attachment = committed?.attachments.find(item => item.displayName === name)
    assert.ok(attachment)
    assert.deepEqual(new Uint8Array(await store.read(ownerA, sessionId, attachment.attachmentId)), files[name as keyof typeof files])
  }
  assert.equal((await results.handle(new Request(audio.url))).status, 403)
})

test('WeChat share imports the validated still from a JPEG followed by a bounded MP4 motion-photo payload', async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-wechat-motion-photo-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const owner = ownerA
  const store = new AttachmentStore(root)
  const service = new AttachmentService(store, () => owner)
  const { sessionId } = await service.beginSession({ kind: 'compose', composerId: 'home-motion-photo' })
  const draft = { ...ownerA, sessionId, composerId: 'home-motion-photo' }
  const archive = (image: Buffer) => Buffer.from(zipSync({ '聊天记录.txt': strToU8('测试归档'), 'image.jpg': image }))
  const receive = (bytes: Buffer) => service.wechatShares.receive(false, consume => consume(bytes, new AbortController().signal))

  assert.equal(await receive(archive(motionPhoto)), true)
  const preview = await service.openWechatShare({ ...draft, shareId: service.wechatShares.state(ownerA)!.shareId })
  assert.deepEqual(preview.files, [{ displayName: 'image.jpg', byteLength: jpeg.length, kind: 'image', preview: 'image' }])
  const committed = await service.confirmWechatShare({ ...draft, previewId: preview.previewId })
  assert.equal(committed?.attachments.length, 2)
  const image = committed!.attachments.find(item => item.displayName === 'image.jpg')!
  assert.deepEqual(await store.read(ownerA, sessionId, image.attachmentId), jpeg)

  const malformed = Buffer.concat([jpeg, Buffer.from('00000018667479706d703432', 'hex')])
  assert.equal(await receive(archive(malformed)), true)
  await assert.rejects(service.openWechatShare({ ...draft, shareId: service.wechatShares.state(ownerA)!.shareId }), /ATTACHMENT_IMAGE_SIGNATURE_INVALID/)
  assert.equal((await service.listSession(sessionId))?.attachments.length, 2)
})

test('WeChat attachment normalization uses validated image bytes even when the extension is unknown', async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-wechat-image-sniff-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const owner = ownerA
  const store = new AttachmentStore(root)
  const service = new AttachmentService(store, () => owner)
  const composerId = 'home-image-sniff'
  const { sessionId } = await service.beginSession({ kind: 'compose', composerId })
  const archive = Buffer.from(zipSync({ '聊天记录.txt': strToU8('测试归档'), 'first/image.dat': png, 'second/image.jpg': png }))
  assert.equal(await service.wechatShares.receive(false, consume => consume(archive, new AbortController().signal)), true)
  const preview = await service.openWechatShare({ ...owner, sessionId, composerId, shareId: service.wechatShares.state(owner)!.shareId })
  assert.deepEqual(preview.files, [
    { displayName: 'image.png', byteLength: png.length, kind: 'image', preview: 'image' },
    { displayName: 'image (2).png', byteLength: png.length, kind: 'image', preview: 'image' },
  ])
  const committed = await service.confirmWechatShare({ ...owner, sessionId, composerId, previewId: preview.previewId })
  const image = committed!.attachments.find(item => item.displayName === 'image.png')!
  const duplicate = committed!.attachments.find(item => item.displayName === 'image (2).png')!
  assert.equal(image.mediaType, 'image/png')
  assert.deepEqual(await store.read(owner, sessionId, image.attachmentId), png)
  assert.deepEqual(await store.read(owner, sessionId, duplicate.attachmentId), png)
})

test('a recoverable save failure keeps the WeChat preview available for retry', async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-wechat-retry-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let failOnce = true
  class RetryStore extends AttachmentStore {
    override async importFileBatch(...args: Parameters<AttachmentStore['importFileBatch']>) {
      if (failOnce) { failOnce = false; throw new Error('ATTACHMENT_DISK_FULL') }
      return super.importFileBatch(...args)
    }
  }
  const owner = ownerA
  const store = new RetryStore(root)
  const service = new AttachmentService(store, () => owner)
  const composerId = 'home-retry'
  const { sessionId } = await service.beginSession({ kind: 'compose', composerId })
  const archive = Buffer.from(zipSync({ '聊天记录.txt': strToU8('可重试的分享') }))
  assert.equal(await service.wechatShares.receive(false, consume => consume(archive, new AbortController().signal)), true)
  const preview = await service.openWechatShare({ ...owner, sessionId, composerId, shareId: service.wechatShares.state(owner)!.shareId })
  const input = { ...owner, sessionId, composerId, previewId: preview.previewId }
  await assert.rejects(service.confirmWechatShare(input), /ATTACHMENT_DISK_FULL/)
  assert.equal((await service.listSession(sessionId))?.attachments.length, 0)
  const committed = await service.confirmWechatShare(input)
  assert.equal(committed?.attachments.length, 1)
})

test('native drops bind originals for authorized runs only and stale references lose read access', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'csep-drop-original-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const root = await realpath(tmp)
  const source = join(root, 'draft.md')
  await writeFile(source, 'initial content')
  let owner = ownerA
  const service = new AttachmentService(new AttachmentStore(root), () => owner)
  const { sessionId } = await service.beginSession({ kind: 'compose', composerId: 'composer-a' })
  const drop = (composerId = 'composer-a') => service.importDroppedFiles(sessionId, 'drop', composerId, [source])
  await assert.rejects(drop('composer-b'), { code: 'INVALID_STATE' })
  owner = ownerB
  await assert.rejects(drop())
  owner = ownerA
  assert.deepEqual((await service.listSession(sessionId))?.attachments, [])
  await drop()
  await service.importFiles(sessionId, 'paste', [source], 'paste-file')
  const draft = (await service.listSession(sessionId))!
  assert.equal(draft.attachments.length, 2)
  assert.ok(draft.attachments.every(item => !('originalFile' in item) && !('path' in item)))
  assert.equal(await readFile(source, 'utf8'), 'initial content')
  const { attachments: refs } = await service.claimTask(sessionId, 'drop-task', draft.attachments)
  const resolved = () => service.resolveTaskInputs(ownerA, 'drop-task', refs)
  const { attachments } = await resolved()
  const [dropped, pasted] = attachments
  assert.equal(dropped?.originalFile?.path, source)
  assert.equal(pasted?.originalFile, undefined)
  const policy = runtimeFileToolPolicy(undefined, root)
  const alias = `@original/${dropped?.attachmentId}`
  const workspaceOriginals = runtimeOriginalFiles(policy, attachments)
  const localOriginals = runtimeOriginalFiles({ ...policy, fileAccess: 'local' }, attachments)
  assert.deepEqual([...workspaceOriginals.bindings.keys()], [alias])
  assert.deepEqual([...localOriginals.bindings.keys()], [alias])
  assert.match(workspaceOriginals.prompt, /每次实际改动仍需用户批准/)
  assert.match(localOriginals.prompt, /无需另行确认/)
  assert.match(localOriginals.prompt, /仅在用户明确要求修改原件时/)
  assert.match(localOriginals.prompt, /run_python 的 replaceOriginal 参数/)
  assert.equal(runtimeOriginalFiles({ ...policy, preset: 'read-only' }, attachments).bindings.size, 0)
  assert.equal(runtimeOriginalFiles({ ...policy, unattended: true }, attachments).bindings.size, 0)
  assert.equal(dropped!.readPath, source)
  const readOnly = { ...policy, ...runtimeAttachmentReadScope([pasted!]) }
  assert.equal(evaluateToolCall('read', { path: source }, readOnly).allowed, true)
  assert.equal(managedFileWriteAccess(source, readOnly, { allowSinglePathApproval: true }), null)
  const granted = { ...policy, ...runtimeAttachmentReadScope(attachments), originalFiles: workspaceOriginals.bindings }
  assert.equal(evaluateToolCall('edit', { path: alias }, granted).allowed, true)
  await service.stop()
  assert.equal((await resolved()).attachments[0]?.originalFile, undefined)
  const restarted = new AttachmentService(new AttachmentStore(root), () => owner)
  assert.equal((await restarted.resolveTaskInputs(ownerA, 'drop-task', refs)).attachments[0]?.readPath, source)
  await writeFile(source, 'updated outside the app')
  assert.equal(evaluateToolCall('read', { path: source }, granted).allowed, false)
  assert.equal(evaluateToolCall('edit', { path: alias }, granted).allowed, false)
  const fallback = (await resolved()).attachments[0]!
  assert.notEqual(fallback.readPath, source)
  assert.equal(await readFile(fallback.readPath!, 'utf8'), 'initial content')
  const history = await restarted.describeTaskInputs(ownerA, 'drop-task', refs)
  assert.equal(history[0]!.readPath, fallback.readPath)
  const afterRestart = runtimeOriginalFiles(policy, history)
  assert.equal(afterRestart.bindings.size, 0)
  assert.ok(!afterRestart.prompt.includes(alias))
  assert.match(afterRestart.prompt, /忽略历史清单/)
  assert.match(afterRestart.prompt, /来源附件不必重传/)
})

test('dropping into a closed or non-composer import session cannot bind originals', async () => {
  const compose = { kind: 'compose', composerId: 'composer-a' } as const
  const open = { status: 'open' as const, target: compose, expiresAt: Date.now() + 60_000 }
  for (const session of [{ ...open, status: 'cancelled' }, { ...open, expiresAt: 0 }, { ...open, target: { kind: 'conversation', taskId: 'task-a' } }]) {
    const service = new AttachmentService({ get: async () => session, importPath: async () => assert.fail('must not import') } as never, () => ownerA)
    await assert.rejects(service.importDroppedFiles('session-a', 'drop', compose.composerId, ['unused.txt']), { code: 'INVALID_STATE' })
  }
})

test('spreadsheet analysis uses only authorized frozen bytes and never returns results after cancellation or identity change', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-xlsx-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source.ods')
  await writeFile(source, 'original bytes')
  const store = new AttachmentStore(root, undefined, async () => ({ status: 'partial', text: 'summary', warnings: ['TEXT_TRUNCATED'] }))
  let owner = ownerA, canRead = true, calls = 0
  let afterRead: () => void = () => undefined
  const query = { operation: 'xlsx_inspect' } as const
  const service = new AttachmentService(store, () => owner, async (bytes, _query, _signal, validate, format) => {
    validate()
    calls++
    assert.equal(Buffer.from(bytes).toString(), 'original bytes')
    assert.equal(format, 'ods')
    afterRead()
    return { ...query, visibleSheets: 0, omittedSheets: 0, sheets: [] }
  })
  const taskId = 'xlsx-task'
  const session = await service.beginSession({ kind: 'conversation', taskId })
  const { item: { attachmentId, sha256 } } = (await service.importFiles(session.sessionId, 'xlsx-pick', [source]))[0]
  const ref = (await service.claimTask(session.sessionId, taskId, [{ attachmentId, sha256 }])).attachments[0]!
  await service.storage({ action: 'pin', file: { taskId, ...ref } })
  await writeFile(source, 'modified source')
  const message = { id: 'm', taskId, role: 'user' as const, runId: 'run', turnId: 'turn', modelId: 'model', subscriptionId: 'sub', createdAt: 0, content: '', attachmentRefs: [ref] }
  const { reader } = await prepareConversationAttachments({ store: service, scope: ownerA, taskId,
    messages: [message], current: [], assertActive: signal => signal?.throwIfAborted(), canRead: () => canRead, allowsImages: false })
  assert.equal(reader?.list(0).files[0].xlsxAnalysis, true)
  const run = (signal?: AbortSignal) => reader!.xlsx!(attachmentId, query, signal)
  await assert.rejects(reader!.xlsx!('other-id', query), /not available/)
  await assert.rejects(service.queryTaskXlsx!(ownerA, 'other-task', ref, query))
  canRead = false
  await assert.rejects(run(), /not available/)
  canRead = true
  assert.equal(calls, 0)
  assert.equal((await run()).operation, query.operation)
  afterRead = () => { owner = ownerB }
  await assert.rejects(run(), (error: unknown) => error instanceof AppError && error.code === 'AUTH_REQUIRED')
  owner = ownerA
  const stop = new AbortController()
  afterRead = () => stop.abort(new Error('user cancelled'))
  await assert.rejects(run(stop.signal), /user cancelled/)
  afterRead = () => { canRead = false }
  await assert.rejects(run(), /not available/)
  canRead = true
  await writeFile(await store.taskReadPath(ownerA, taskId, attachmentId), 'tampered bytes')
  await assert.rejects(run(), /ATTACHMENT_INTEGRITY_MISMATCH/)
  assert.equal(calls, 4)
})

test('an MP4 picked as a single file is video material and bypasses text extraction', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'csep-attachment-media-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, '素材.MP4')
  await writeFile(path, 'sample bytes; container validation belongs to ffprobe')
  const service = new AttachmentService(new AttachmentStore(root, undefined, async () => assert.fail('unexpected text extraction')), () => ownerA)
  const session = await service.beginSession({ kind: 'compose', composerId: 'video-test' })
  const { item } = (await service.importFiles(session.sessionId, 'picker-test', [path]))[0]
  assert.equal(item.mediaType, 'video/mp4')
  assert.equal(item.extractionStatus, 'not-required')
  assert.deepEqual(item.warnings, [])
})

test('folder preview lists first-level media and only imports the confirmed scoped selection', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'csep-folder-media-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, '素材')
  await mkdir(join(source, 'nested'), { recursive: true })
  const clip = join(source, 'clip.mp4')
  const large = join(source, 'large.mp4')
  await Promise.all([
    writeFile(clip, 'first clip'), writeFile(large, ''), writeFile(join(source, 'track.mp3'), 'audio'),
    writeFile(join(source, 'product.png'), png), writeFile(join(source, 'empty.wav'), ''),
    writeFile(join(source, 'notes.txt'), 'not media'), writeFile(join(source, 'nested', 'hidden.mp4'), 'not listed'),
  ])
  await truncate(large, 90 * 1024 * 1024 + 1)
  await symlink(join(source, 'nested'), join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  let owner = ownerA
  const service = new AttachmentService(new AttachmentStore(root), () => owner)
  const session = await service.beginSession({ kind: 'compose', composerId: 'folder-a' })
  const otherSession = await service.beginSession({ kind: 'compose', composerId: 'folder-b' })
  await assert.rejects(service.previewFolder(session.sessionId, join(root, 'link')), /ATTACHMENT_FOLDER_UNAVAILABLE/)
  const preview = await service.previewFolder(session.sessionId, source)
  assert.equal(preview.folderName, '素材')
  assert.deepEqual(preview.candidates.map(({ name, kind, unavailable }) => [name, kind, unavailable]), [
    ['clip.mp4', 'video', undefined], ['empty.wav', 'audio', 'empty'], ['large.mp4', 'video', undefined],
    ['product.png', 'image', undefined], ['track.mp3', 'audio', undefined],
  ])
  assert.equal(JSON.stringify(preview).includes(root), false)
  assert.deepEqual((await service.listSession(session.sessionId))?.attachments, [])
  const videoId = preview.candidates[0].id
  await assert.rejects(service.importFolderSelection(otherSession.sessionId, preview.previewId, [videoId]), /ATTACHMENT_FOLDER_PREVIEW_EXPIRED/)
  owner = ownerB
  await assert.rejects(service.importFolderSelection(session.sessionId, preview.previewId, [videoId]), /ATTACHMENT_SESSION_EXPIRED/)
  owner = ownerA
  const imported = await service.importFolderSelection(session.sessionId, preview.previewId, [videoId, preview.candidates[2].id, preview.candidates[3].id])
  assert.deepEqual(imported.attachments.map(item => [item.displayName, item.mediaType]), [['clip.mp4', 'video/mp4'], ['large.mp4', 'video/mp4'], ['product.png', 'image/png']])
  await assert.rejects(service.importFolderSelection(session.sessionId, preview.previewId, [videoId]), /ATTACHMENT_FOLDER_PREVIEW_EXPIRED/)
  const updated = await service.previewFolder(session.sessionId, source)
  await writeFile(clip, 'source changed after preview')
  await assert.rejects(service.importFolderSelection(session.sessionId, updated.previewId, [updated.candidates[0].id]), /ATTACHMENT_FOLDER_CHANGED/)
  assert.equal((await service.listSession(session.sessionId))?.attachments.length, 3)
})

test('resolves scoped reference excerpts from imported bytes and rejects stale digests and sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sep-reference-material-'))
  let owner = ownerA
  const service = new AttachmentService(new AttachmentStore(root, undefined, async (_type, bytes) => ({ status: 'ready', text: Buffer.from(bytes).toString(), warnings: [] })), () => owner)
  const session = await service.beginSession({ kind: 'compose', composerId: 'reference-compose' })
  const path = join(root, 'brief.txt')
  await writeFile(path, 'a'.repeat(4_500))
  const { attachmentId, sha256 } = (await service.importFiles(session.sessionId, 'op-ref', [path]))[0].item
  const request = { sessionId: session.sessionId, attachments: [{ attachmentId, sha256 }] }
  assert.deepEqual(await service.referenceMaterials(ownerA, request), [{ name: 'brief.txt', text: 'a'.repeat(4_000), truncated: true }])
  await writeFile(path, 'source changed')
  await assert.rejects(service.referenceMaterials(ownerA, request), /ATTACHMENT_SOURCE_CHANGED/)
  await assert.rejects(service.referenceMaterials(ownerA, { ...request, attachments: [{ attachmentId, sha256: 'b'.repeat(64) }] }), /文件引用已变化/)
  owner = ownerB
  await assert.rejects(service.referenceMaterials(ownerA, request), (error: unknown) => error instanceof AppError && error.code === 'AUTH_REQUIRED')
  owner = ownerA
  await service.cancelSession(session.sessionId)
  await assert.rejects(service.referenceMaterials(ownerA, request), /文件引用已失效/)
})

test('imports files, claims draft, freezes task, and resolves durable metadata', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-service-'))
  const source = join(root, 'reference.png')
  await writeFile(source, png)
  let current: TaskOwnerScope | null = ownerA
  const store = new AttachmentStore(root, undefined, async mediaType => ({ status: mediaType === 'image/png' ? 'ready' : 'unsupported', text: 'extracted text', warnings: [] }))
  const service = new AttachmentService(store, () => current)
  const session = await service.beginSession({ kind: 'compose', composerId: 'composer-a' })
  const imported = (await service.importFiles(session.sessionId, 'op-1', [source]))[0]
  const ref = { attachmentId: imported.item.attachmentId, sha256: imported.item.sha256 }
  await service.claimDraft(session.sessionId, 'draft-a', 1, [ref])
  assert.equal(await service.cancelSession(session.sessionId), true)
  const snapshot = await service.freezeDraft('draft-a', 'task-a', [ref])
  const resolved = await service.resolveTaskInputs(ownerA, 'task-a', snapshot.attachments)
  assert.equal(snapshot.attachments[0]?.attachmentId, ref.attachmentId)
  assert.equal(resolved.attachments[0]?.displayName, 'reference.png')
  assert.equal(resolved.attachments[0]?.mediaType, 'image/png')
  assert.equal(resolved.attachments[0]?.extractedText, 'extracted text')
  assert.equal(resolved.images[0]?.mediaType, 'image/png')
  assert.equal(resolved.images[0]?.width, 1)
  assert.equal(resolved.images[0]?.height, 1)
  assert.ok(resolved.attachments[0]?.readPath)
  current = ownerB
  await assert.rejects(service.resolveTaskInputs(ownerB, 'task-a', [ref]), /ATTACHMENT_REFERENCE_INVALID|ENOENT|ATTACHMENT_NOT_FOUND/)
})

test('appends later task snapshot and keeps the first frozen bytes after source changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-service-'))
  const source = join(root, 'note.txt')
  await writeFile(source, 'first')
  const current: TaskOwnerScope | null = ownerA
  const service = new AttachmentService(new AttachmentStore(root), () => current)
  const session = await service.beginSession({ kind: 'conversation', taskId: 'task-b' })
  const first = (await service.importFiles(session.sessionId, 'op-1', [source]))[0].item
  const firstRef = (await service.claimTask(session.sessionId, 'task-b', [first])).attachments[0]!
  await service.storage({ action: 'pin', file: { taskId: 'task-b', ...firstRef } })
  await writeFile(source, 'second')
  const second = (await service.importFiles(session.sessionId, 'op-2', [source]))[0].item
  const secondRef = (await service.claimTask(session.sessionId, 'task-b', [second])).attachments[0]!
  const resolved = await service.resolveTaskInputs(ownerA, 'task-b', [firstRef, secondRef])
  assert.equal(resolved.attachments.length, 2)
  assert.equal((await (await import('node:fs/promises')).readFile(resolved.attachments[0]!.readPath!)).toString(), 'first')
  assert.equal((await (await import('node:fs/promises')).readFile(resolved.attachments[1]!.readPath!)).toString(), 'second')
})

test('previews only an image claimed by the current task and verifies its digest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-preview-'))
  const imagePath = join(root, 'preview.png')
  await writeFile(imagePath, png)
  let current: TaskOwnerScope | null = ownerA
  const store = new AttachmentStore(root)
  const service = new AttachmentService(store, () => current)
  const session = await service.beginSession({ kind: 'conversation', taskId: 'task-preview' })
  const image = (await service.importFiles(session.sessionId, 'op-image', [imagePath]))[0]!.item
  const ref = (await service.claimTask(session.sessionId, 'task-preview', [image])).attachments[0]!
  await service.storage({ action: 'pin', file: { taskId: 'task-preview', ...ref } })
  const preview = await service.previewTaskAttachment('task-preview', ref.attachmentId, ref.sha256)
  assert.equal(preview.mediaType, 'image/png')
  assert.deepEqual(Buffer.from(preview.bytes), png)
  await assert.rejects(service.previewTaskAttachment('task-preview', ref.attachmentId, 'b'.repeat(64)), /ATTACHMENT_REFERENCE_INVALID/)
  const other = new AttachmentService(new AttachmentStore(root), () => ownerB)
  await assert.rejects(other.previewTaskAttachment('task-preview', ref.attachmentId, ref.sha256))
  current = null
  await assert.rejects(service.previewTaskAttachment('task-preview', ref.attachmentId, ref.sha256), (error: unknown) => error instanceof AppError && error.code === 'AUTH_REQUIRED')
  current = ownerA
  const readTask = store.readTask.bind(store)
  store.readTask = async (...args) => { const bytes = await readTask(...args); current = ownerB; return bytes }
  await assert.rejects(service.previewTaskAttachment('task-preview', ref.attachmentId, ref.sha256), (error: unknown) => error instanceof AppError && error.code === 'AUTH_REQUIRED')
  store.readTask = readTask
  current = ownerA
  await writeFile(imagePath, 'changed original')
  assert.deepEqual(Buffer.from((await service.previewTaskAttachment('task-preview', ref.attachmentId, ref.sha256)).bytes), png)
  const copy = await store.taskReadPath(ownerA, 'task-preview', ref.attachmentId)
  assert.notEqual(copy, imagePath)
  await writeFile(copy, 'corrupted')
  await assert.rejects(service.previewTaskAttachment('task-preview', ref.attachmentId, ref.sha256), /ATTACHMENT_INTEGRITY_MISMATCH/)
})

test('previews a draft image only while the matching composer session is open for the current owner', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-draft-preview-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let owner = ownerA
  const store = new AttachmentStore(root)
  const service = new AttachmentService(store, () => owner)
  const { sessionId } = await service.beginSession({ kind: 'compose', composerId: 'image-compose' })
  const { item: image } = await service.importImageForSession(sessionId, 'op-image', png, 'preview.png', 'image/png')
  const preview = () => service.previewDraftAttachment(sessionId, image.attachmentId, image.sha256)
  assert.deepEqual(Buffer.from((await preview()).bytes), png)
  await assert.rejects(service.previewDraftAttachment(sessionId, image.attachmentId, 'b'.repeat(64)))
  owner = ownerB
  await assert.rejects(preview())
  owner = ownerA
  const read = store.read.bind(store)
  store.read = async (...args) => { const bytes = await read(...args); owner = ownerB; return bytes }
  await assert.rejects(preview(), (error: unknown) => error instanceof AppError && error.code === 'AUTH_REQUIRED')
  owner = ownerA
  store.read = read
  await service.cancelSession(sessionId)
  await assert.rejects(preview())
})

test('does not preview non-image task attachments', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-preview-'))
  const textPath = join(root, 'note.txt')
  await writeFile(textPath, 'not an image')
  const service = new AttachmentService(new AttachmentStore(root), () => ownerA)
  const session = await service.beginSession({ kind: 'conversation', taskId: 'task-text' })
  const file = (await service.importFiles(session.sessionId, 'op-text', [textPath]))[0]!.item
  const ref = (await service.claimTask(session.sessionId, 'task-text', [file])).attachments[0]!
  await assert.rejects(service.previewTaskAttachment('task-text', ref.attachmentId, ref.sha256), /ATTACHMENT_PREVIEW_UNSUPPORTED/)
  await assert.rejects(service.readTaskDocument('task-text', ref.attachmentId, ref.sha256), { code: 'INVALID_ARGUMENT' })
})

test('PDF and XLSX attachment previews are scoped to the draft or sent snapshot and do not permit Word save', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-doc-preview-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new AttachmentStore(root, undefined, async () => ({ status: 'not-required', text: '', warnings: [] }))
  let scope = ownerA
  const service = new AttachmentService(store, () => scope)
  for (const [format, name] of [['pdf', 'brief.pdf'], ['xlsx', 'sales.XLSX']]) {
    const taskId = `preview-${format}`
    const { sessionId } = await service.beginSession({ kind: 'conversation', taskId })
    const path = join(root, name)
    await writeFile(path, `original ${format}`)
    const { item } = (await service.importFiles(sessionId, `pick-${format}`, [path]))[0]
    const { attachmentId, sha256 } = item
    const ref = { attachmentId, sha256 }
    const draft = { sessionId, ...ref }
    const other = await service.beginSession({ kind: 'compose', composerId: 'other' })
    const preview = await service.readDocumentPreview(draft)
    assert.equal(preview.name, name)
    assert.equal(preview.format, format)
    assert.equal(preview.bytes.toString(), `original ${format}`)
    await assert.rejects(service.readDocumentPreview({ ...draft, sessionId: other.sessionId }), { code: 'NOT_FOUND' })
    await assert.rejects(service.readDocumentPreview({ ...draft, sha256: '0'.repeat(64) }), { code: 'NOT_FOUND' })
    const taskRef = (await service.claimTask(sessionId, taskId, [ref])).attachments[0]!
    const sent = await service.readDocumentPreview({ taskId, ...taskRef })
    assert.deepEqual(sent.bytes, preview.bytes)
    scope = ownerB
    await assert.rejects(sent.validate(), { code: 'AUTH_REQUIRED' })
    scope = ownerA
    await assert.rejects(service.readTaskDocument(taskId, attachmentId, taskRef.sha256), { code: 'INVALID_ARGUMENT' })
    await service.removeFromSession(sessionId, attachmentId)
    await assert.rejects(preview.validate(), { code: 'NOT_FOUND' })
    await sent.validate()
  }
})

test('document preview rejects unsupported, oversized, truncated and cancelled drafts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-doc-invalid-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new AttachmentStore(root)
  const service = new AttachmentService(store, () => ownerA)
  const { sessionId } = await service.beginSession({ kind: 'compose', composerId: 'preview' })
  const importFile = async (name: string, bytes: Uint8Array, type: string) => {
    const { attachmentId, sha256 } = await store.importBytes(ownerA, sessionId, bytes, name, type, 'picker')
    return { sessionId, attachmentId, sha256 }
  }
  const unsupported = await importFile('bundle.zip', Buffer.from('archive'), 'application/zip')
  await assert.rejects(service.readDocumentPreview(unsupported), /ATTACHMENT_PREVIEW_UNSUPPORTED/)
  const large = await importFile('large.txt', Buffer.alloc(32 * 1024 * 1024 + 1), 'text/plain')
  await assert.rejects(service.readDocumentPreview(large), { code: 'INVALID_ARGUMENT', message: /超过 32 MiB/ })
  const truncated = await importFile('truncated.txt', Buffer.from('content'), 'text/plain')
  await truncate(await store.sessionReadPath(ownerA, sessionId, truncated.attachmentId), 2)
  await assert.rejects(service.readDocumentPreview(truncated), /ATTACHMENT_INTEGRITY_MISMATCH/)
  const valid = await importFile('notes.txt', Buffer.from('readable'), 'text/plain')
  const pending = await service.readDocumentPreview(valid)
  await service.cancelSession(sessionId)
  await assert.rejects(pending.validate(), { code: 'NOT_FOUND' })
})

test('reuses a saved attachment in a compose session with the original name and content', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-reuse-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const imagePath = join(root, 'reference.png')
  await writeFile(imagePath, png)
  let scope = ownerA
  const store = new AttachmentStore(root)
  const service = new AttachmentService(store, () => scope)
  const original = await service.beginSession({ kind: 'conversation', taskId: 'task-a' })
  const { item } = (await service.importFiles(original.sessionId, 'original', [imagePath]))[0]!
  const saved = (await service.claimTask(original.sessionId, 'task-a', [item])).attachments[0]!
  const file = await service.resolveTaskFile(ownerA, 'task-a', item.attachmentId, saved.sha256)
  const draft = await service.beginSession({ kind: 'compose', composerId: 'draft' })
  const reused = await service.attachResultFile(ownerA, draft.sessionId, file.path, file.name)
  await rm(imagePath)
  assert.equal(reused.attachments[0]?.displayName, 'reference.png')
  assert.equal(reused.attachments[0]?.mediaType, 'image/png')
  assert.deepEqual(await store.read(ownerA, draft.sessionId, reused.attachments[0]!.attachmentId), png)
  await assert.rejects(service.attachResultFile(ownerA, original.sessionId, file.path, file.name))
  scope = ownerB
  await assert.rejects(service.attachResultFile(ownerA, draft.sessionId, file.path, file.name))
  await assert.rejects(service.resolveTaskFile(ownerA, 'task-a', item.attachmentId, item.sha256))
})
