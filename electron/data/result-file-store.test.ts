import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { appendFile, mkdtemp, writeFile, mkdir, symlink, realpath, rm, readFile, truncate } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { describeConversationResult, ResultFileStore } from './result-file-store'
import type { DocumentPreviewStore } from './document-preview-store'
import type { TaskReadView } from '../../src/shared/types'
import { stepPreviewMaxBytes } from '../../src/shared/result-files'
import type { FinalDeliveryFile } from '../domain/arrangement-delivery'
import { materializeArrangementMedia } from './arrangement-media-files'
import { ScopePath } from './scope-path'
import { AttachmentStore } from './attachment-store'
import { AttachmentService } from '../service/attachment-service'
import { ResultFileService } from '../service/result-file-service'
import { MediaStore } from './media-store'
import { VideoStore } from './video-store'
import { seedConversationResults } from '../../scripts/fixtures/result-files-conversation'
import { MOCK_VIDEO_BYTES } from './mock-video-media-gateway'
import { validateDeliveryFiles } from './arrangement-delivery-files'

const scope = { memberId: 'member', enterpriseId: 'enterprise' }
const input = { taskId: 'task', nodeId: 'node', deliverableId: 'file' }
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sep-result-')))
  const workspace = join(root, 'workspace'); await mkdir(workspace)
  const path = join(workspace, 'final.mp4'), bytes = Buffer.from('test video bytes')
  await writeFile(path, bytes)
  const file: FinalDeliveryFile = { id: 'file', path: 'final.mp4', format: 'mp4', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), nodeRunId: 'run', validatedAt: 1 }
  let status = 'completed'
  const task = { id: 'task', ownerId: scope.memberId, ownerEnterpriseId: scope.enterpriseId, workDir: workspace, files: [path], workType: { state: 'resolved', kind: 'conversation' } } as unknown as TaskReadView
  const deliveries = { async getDelivery() { return { status, file, workspace } } } as unknown as DocumentPreviewStore
  const store = new ResultFileStore(root, deliveries, async () => task)
  return { store, path, root, workspace, file, task, pending: () => { status = 'running' } }
}

test('streams verified delivery files and reveals the workspace final file', async () => {
  const f = await fixture()
  assert.equal(await f.store.revealPath(scope, input), f.path)
  const file = await f.store.open(scope, input)
  assert.equal(file.mime, 'video/mp4')
  assert.equal(await new Response(file.stream(5, 9, new AbortController().signal, () => undefined)).text(), 'video')
  await file.close()
  await assert.rejects(file.validate())
})

test('streams a conversation video beyond the old size limit and revokes preview on edit', async t => {
  const f = await fixture()
  const service = new ResultFileService({ scope: { currentScope: () => scope }, store: f.store, reveal() {} })
  t.after(async () => { service.clear(); await rm(f.root, { recursive: true, force: true }) })
  const tailOffset = 256 * 1024 * 1024 + 1
  const tail = 'final video bytes'
  await truncate(f.path, tailOffset)
  await appendFile(f.path, tail)
  const preview = await service.preview({ taskId: 'task', fileId: 'task-file-0' })
  assert.equal(preview.kind, 'video')
  const range = new Request(preview.url, { headers: { Range: `bytes=${tailOffset}-` } })
  const response = await service.handle(range)
  assert.equal(response.status, 206)
  assert.equal(response.headers.get('content-range'), `bytes ${tailOffset}-${tailOffset + tail.length - 1}/${tailOffset + tail.length}`)
  assert.equal(await response.text(), tail)

  await appendFile(f.path, '!')
  assert.equal((await service.handle(range)).status, 403)
})

test('preserves image and STEP size limits and distinguishes empty and missing files', async t => {
  const f = await fixture()
  t.after(() => rm(f.root, { recursive: true, force: true }))
  const request = { taskId: 'task', fileId: 'task-file-0' }
  for (const [name, limit, limitMiB] of [['image.png', 256 * 1024 * 1024, 256], ['model.stp', stepPreviewMaxBytes, 24]] as const) {
    const path = join(f.workspace, name)
    f.task.files[0] = path
    await writeFile(path, '')
    await truncate(path, limit + 1)
    await assert.rejects(f.store.open(scope, request), { code: 'INVALID_ARGUMENT', message: new RegExp(`超过 ${limitMiB} MiB`) })
    await rm(path)
  }
  f.task.files[0] = f.path
  await truncate(f.path, 0)
  await assert.rejects(f.store.open(scope, request), { code: 'INVALID_ARGUMENT', message: /文件为空/ })
  await rm(f.path)
  await assert.rejects(f.store.open(scope, request), { code: 'NOT_FOUND', reason: 'missing' })
})

test('a draft preview rejects a different file opened after source authorization', async t => {
  const f = await fixture()
  t.after(() => rm(f.root, { recursive: true, force: true }))
  const attachments = new AttachmentService(new AttachmentStore(f.root), () => scope)
  const { sessionId } = await attachments.beginSession({ kind: 'compose', composerId: 'composer' })
  const [{ item: { attachmentId, sha256 } }] = await attachments.importFiles(sessionId, 'video', [f.path])
  const store = new ResultFileStore(f.root, {} as DocumentPreviewStore, async () => f.task, undefined, undefined,
    undefined, async (owner, request) => {
      const resolved = await attachments.resolveMediaPreview(owner, request)
      await writeFile(f.path, 'next video bytes')
      return resolved
    })
  await assert.rejects(store.open(scope, { sessionId, attachmentId, sha256 }), { code: 'INVALID_STATE', reason: 'changed' })
})

test('streams only the owned attachment bytes and revokes access when its import session or owner changes', async t => {
  const f = await fixture()
  let owner = scope
  const attachments = new AttachmentService(new AttachmentStore(f.root), () => owner)
  const store = new ResultFileStore(f.root, {} as DocumentPreviewStore, async () => f.task, undefined, undefined,
    undefined, (current, request) => attachments.resolveMediaPreview(current, request))
  const service = new ResultFileService({ scope: { currentScope: () => owner }, store, reveal() {} })
  t.after(async () => { service.clear(); await rm(f.root, { recursive: true, force: true }) })
  const { sessionId } = await attachments.beginSession({ kind: 'compose', composerId: 'composer' })
  const { item: { attachmentId, sha256 } } = (await attachments.importFiles(sessionId, 'video', [f.path]))[0]!
  const request = { sessionId, attachmentId, sha256 }
  await assert.rejects(service.preview({ ...request, sha256: 'b'.repeat(64) }))
  await assert.rejects(service.preview({ ...request, path: f.path } as typeof request))
  const preview = await service.preview(request)
  assert.equal(preview.kind, 'video')
  const response = await service.handle(new Request(preview.url, { headers: { Range: 'bytes=5-9' } }))
  assert.equal(response.status, 206)
  assert.equal(response.headers.get('content-type'), 'video/mp4')
  assert.equal(await response.text(), 'video')

  const snapshot = await attachments.claimTask(sessionId, 'task', [{ attachmentId, sha256 }])
  const sentRequest = { taskId: 'task', ...snapshot.attachments[0]! }
  await attachments.cancelSession(sessionId)
  assert.equal((await service.handle(new Request(preview.url))).status, 403)
  const sent = await service.preview(sentRequest)
  assert.equal(await (await service.handle(new Request(sent.url))).text(), 'test video bytes')
  owner = { ...scope, enterpriseId: 'other' }
  assert.equal((await service.handle(new Request(sent.url))).status, 403)
  await assert.rejects(service.preview(sentRequest))

  owner = scope
  const draft = await attachments.beginSession({ kind: 'conversation', taskId: 'task' })
  const { item } = (await attachments.importFiles(draft.sessionId, 'video', [f.path]))[0]!
  const draftRequest = { sessionId: draft.sessionId, attachmentId: item.attachmentId, sha256: item.sha256 }
  const draftPreview = await service.preview(draftRequest)
  await attachments.removeFromSession(draft.sessionId, item.attachmentId)
  assert.equal((await service.handle(new Request(draftPreview.url))).status, 403)
  await assert.rejects(service.preview(draftRequest))
  await writeFile(f.path, 'xxxx video bytes')
  const fallback = await service.preview(sentRequest)
  assert.equal(await (await service.handle(new Request(fallback.url))).text(), 'test video bytes')
  const snapshotPath = await new AttachmentStore(f.root).taskReadPath(scope, 'task', attachmentId)
  assert.notEqual(snapshotPath, f.path)
  await writeFile(snapshotPath, 'xxxx video bytes')
  await assert.rejects(service.preview(sentRequest))
  const doc = join(f.root, 'brief.txt')
  await writeFile(doc, 'plain text')
  const { item: text } = (await attachments.importFiles(draft.sessionId, 'document', [doc]))[0]!
  await assert.rejects(service.preview({ sessionId: draft.sessionId, attachmentId: text.attachmentId, sha256: text.sha256 }))
})

test('rejects cross-owner, incomplete, changed and symlink delivery files', async () => {
  const f = await fixture()
  await assert.rejects(f.store.open({ ...scope, memberId: 'other' }, input))
  const opened = await f.store.open(scope, input)
  await writeFile(f.path, 'changed video')
  await assert.rejects(opened.validate()); await opened.close()
  await assert.rejects(f.store.open(scope, input)); await assert.rejects(f.store.revealPath(scope, input))
  f.pending(); await assert.rejects(f.store.open(scope, input))
  const linked = await fixture()
  await symlink(linked.workspace, join(linked.workspace, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  linked.file.path = 'alias/final.mp4'
  await assert.rejects(linked.store.open(scope, input))
})

test('conversation identities cannot reveal paths outside the workspace or directories', async () => {
  const f = await fixture(), conversation = { taskId: 'task', fileId: 'task-file-0' }
  assert.equal(await f.store.revealPath(scope, conversation), f.path)
  const outside = join(f.root, 'private.mp4'); await writeFile(outside, 'secret')
  f.task.files[0] = outside
  await assert.rejects(f.store.revealPath(scope, conversation), { code: 'PERMISSION_DENIED', reason: 'outside' })
  f.task.files[0] = f.workspace
  await assert.rejects(f.store.revealPath(scope, conversation), { code: 'INVALID_ARGUMENT', reason: 'notFile' })
  f.task.files[0] = 'unavailable.md'
  await assert.rejects(f.store.revealPath(scope, conversation), { code: 'NOT_FOUND', reason: 'missing' })
  await assert.rejects(f.store.revealPath(scope, { taskId: 'task', fileId: 'task-file-99' }))
})

test('conversation file actions accept canonical paths under a configured workspace alias', async () => {
  const f = await fixture(), request = { taskId: 'task', fileId: 'task-file-0' }
  const alias = join(f.root, 'workspace-alias')
  await symlink(f.workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
  f.task.workDir = alias
  assert.equal(await f.store.revealPath(scope, request), f.path)
  assert.equal((await f.store.actionFile(scope, request)).path, f.path)
  assert.equal((await describeConversationResult(alias, f.path, 0))?.name, 'final.mp4')
})

test('conversation output location accepts different capitalization for the same Windows file', { skip: process.platform !== 'win32' }, async () => {
  const f = await fixture(), request = { taskId: 'task', fileId: 'task-file-0' }
  f.task.files[0] = join(f.workspace, 'FINAL.MP4')
  assert.equal(await f.store.revealPath(scope, request), f.path)
  assert.equal((await f.store.actionFile(scope, request)).name, 'final.mp4')
})

test('managed attachments accept ordinary paths but still reject a directory link', async t => {
  const f = await fixture()
  t.after(() => rm(f.root, { recursive: true, force: true }))
  const request = { taskId: 'task', attachmentId: 'file', sha256: '0'.repeat(64) }
  const filename = process.platform === 'win32' ? 'FINAL.MP4' : 'final.mp4'
  let path = join(f.workspace, filename)
  const store = new ResultFileStore(f.root, {} as DocumentPreviewStore, async () => f.task, undefined, undefined,
    async () => ({ path, name: 'attachment.mp4', size: 0 }))
  assert.equal(await store.revealPath(scope, request), f.path)
  const alias = join(f.root, 'workspace-alias')
  await symlink(f.workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
  path = join(alias, filename)
  await assert.rejects(store.revealPath(scope, request), { reason: 'link' })
})

test('locates explicitly empty text deliveries and still rejects a changed original', async () => {
  const f = await fixture()
  const file = join(f.workspace, 'empty.txt')
  await writeFile(file, '')
  Object.assign(f.file, { path: 'empty.txt', format: 'txt', contentPolicy: 'empty', size: 0, sha256: createHash('sha256').digest('hex') })
  assert.equal(await f.store.revealPath(scope, input), file)
  await writeFile(file, 'changed')
  await assert.rejects(f.store.revealPath(scope, input))
})

test('previews the accepted immutable snapshot while reveal always targets the original workspace file', async () => {
  const f = await fixture()
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64')
  const taskDir = new ScopePath(f.root).taskDir(scope, input.taskId)
  await mkdir(taskDir, { recursive: true })
  const delivered = await materializeArrangementMedia(f.workspace, { id: 'file', name: 'final.png', path: 'final.png', format: 'png', contentOutline: [], acceptanceCriteria: [] }, {
    kind: 'image', artifactId: 'asset', mime: 'image/png', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), stream: async function* () { yield bytes },
  }, 'run', taskDir, new AbortController().signal)
  Object.assign(f.file, delivered)
  const original = join(f.workspace, 'final.png')
  assert.equal(await f.store.revealPath(scope, input), original)
  await writeFile(original, 'user edited the original')
  const file = await f.store.open(scope, input)
  assert.deepEqual(Buffer.from(await new Response(file.stream(0, file.size - 1, new AbortController().signal, () => undefined)).arrayBuffer()), bytes)
  await assert.rejects(f.store.revealPath(scope, input))
  f.file.nodeRunId = 'replacement-run'
  await assert.rejects(file.authorize!())
  await file.close()
})

test('streams persisted conversation image and video outputs with owner and integrity checks', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sep-result-history-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64')
  const seeded = await seedConversationResults(root, scope, image, MOCK_VIDEO_BYTES)
  const task = { id: 'conversation-test', ownerId: scope.memberId, ownerEnterpriseId: scope.enterpriseId, subscriptionId: 'sub', workType: { state: 'resolved', kind: 'conversation' } } as unknown as TaskReadView
  const store = new ResultFileStore(root, {} as DocumentPreviewStore, async () => task, new MediaStore(root), new VideoStore(root))
  const imageInput = { taskId: 'conversation-test', assetId: seeded.images.assets[0].localAssetId }
  const videoOutput = seeded.videos.jobs.find(job => job.jobId === 'video-job')?.outputs[0]
  assert.ok(videoOutput)
  const videoInput = { taskId: 'conversation-test', jobId: 'video-job', outputId: videoOutput.outputId }
  // Both media histories include a failed request that sorts before the saved one.
  assert.equal((await store.actionFile(scope, imageInput)).name, '图片成果2.png')
  assert.equal((await store.actionFile(scope, videoInput)).name, '视频成果2.mp4')
  const imageFile = await store.open(scope, imageInput)
  assert.equal(imageFile.mime, 'image/png')
  assert.equal((await new Response(imageFile.stream(0, imageFile.size - 1, new AbortController().signal, () => undefined)).arrayBuffer()).byteLength, image.length)
  assert.equal(await store.revealPath(scope, imageInput), seeded.imagePath)
  await imageFile.close()
  const videoFile = await store.open(scope, videoInput)
  assert.equal(videoFile.mime, 'video/mp4')
  assert.equal((await new Response(videoFile.stream(0, 9, new AbortController().signal, () => undefined)).arrayBuffer()).byteLength, 10)
  assert.equal(await store.revealPath(scope, videoInput), seeded.videoPath)
  await videoFile.close()
  await assert.rejects(store.open({ ...scope, memberId: 'other' }, imageInput))
  await rm(seeded.imagePath)
  await assert.rejects(store.open(scope, imageInput))
  await writeFile(seeded.videoPath, Buffer.from('tampered'))
  await assert.rejects(store.open(scope, videoInput))
})

test('result actions retain the original name when using an accepted document snapshot', async t => {
  const f = await fixture()
  t.after(() => rm(f.root, { recursive: true, force: true }))
  const path = join(f.workspace, 'brief.txt')
  await writeFile(path, 'accepted text')
  const verified = await validateDeliveryFiles(f.workspace, {
    id: 'node', title: 'Write', subscriptionId: 'sub', modelId: 'model', instruction: 'Write', expectedOutput: 'Brief',
    dependsOn: [], skillIds: [], requiresUserConfirmation: false,
    deliverables: [{ id: 'file', name: 'brief.txt', format: 'txt', path: 'brief.txt', contentOutline: [], acceptanceCriteria: [] }],
  }, { nodeId: 'node', summary: 'Brief', finalDeliverables: [{ id: 'file', path: 'brief.txt' }] }, 'run', undefined, { taskDirectory: new ScopePath(f.root).taskDir(scope, 'task') })
  assert.ok(verified.ok)
  Object.assign(f.file, verified.files[0])
  const file = await f.store.actionFile(scope, input)
  assert.equal(file.name, 'brief.txt')
  assert.notEqual(file.path, path)
  assert.equal(await readFile(file.path, 'utf8'), 'accepted text')
})
