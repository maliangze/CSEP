import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { AttachmentStore } from './attachment-store'
import { scanAttachmentFolder } from './attachment-folder'
import { selectedAttachmentOriginal } from './attachment-original'
import type { TaskOwnerScope } from './scope-path'
import { ScopePath } from './scope-path'

const scope: TaskOwnerScope = { memberId: 'member-a', enterpriseId: 'enterprise-a' }

test('Windows short names work for managed snapshots, local originals and folder imports', { skip: process.platform !== 'win32' }, async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'attachment-alias-')))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const directory = join(parent, 'Attachment directory')
  await mkdir(directory)
  const alias = join(parent, 'ATTACH~1')
  if (await realpath(alias).catch(() => undefined) !== directory) return t.skip('No DOS short name on this volume')
  const store = new AttachmentStore(parent)
  await store.pool.settings(scope, { action: 'choose' }, alias)
  const { sessionId } = await store.begin(scope, { kind: 'compose', composerId: 'alias' })
  const bytes = Buffer.from('snapshot')
  const item = await store.importBytes(scope, sessionId, bytes, 'snapshot.txt', 'text/plain')
  assert.deepEqual(await new AttachmentStore(parent).read(scope, sessionId, item.attachmentId), bytes)
  const original = join(alias, 'clip.mp4')
  await writeFile(original, bytes)
  const selected = await selectedAttachmentOriginal(original)
  assert.ok(selected)
  assert.equal(selected.identity, (await selectedAttachmentOriginal(join(directory, 'clip.mp4')))?.identity)
  assert.equal((await scanAttachmentFolder(alias)).entries[0]?.candidate.name, 'clip.mp4')
})

test('a linked directory is not a short name for attachment storage or originals', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'attachment-link-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, 'target'), alias = join(new ScopePath(root).ownerRoot(scope), 'attachment-storage', 'files')
  await mkdir(target)
  await mkdir(dirname(alias), { recursive: true })
  await writeFile(join(target, 'clip.mp4'), 'video')
  await symlink(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(await selectedAttachmentOriginal(join(alias, 'clip.mp4')), undefined)
  await assert.rejects(scanAttachmentFolder(alias), /ATTACHMENT_FOLDER_UNAVAILABLE/)
  await assert.rejects(new AttachmentStore(root).pool.checkSpace(scope, 1), /链接|ATTACHMENT_STORAGE_UNAVAILABLE/)
})

test('a batch with an invalid image or an interrupted scope does not publish or retain staged bytes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-batch-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let changedScope = false
  const store = new AttachmentStore(root, undefined, async (_type, bytes) => {
    if (Buffer.from(bytes).toString() === 'switch') changedScope = true
    return { status: 'ready', text: 'fixture', warnings: [] }
  })
  const { sessionId } = await store.begin(scope, { kind: 'compose', composerId: 'composer-batch' })
  const file = (displayName: string, text: string) => ({ displayName, bytes: Buffer.from(text) })
  const original = await store.importBytes(scope, sessionId, Buffer.from('original'), 'original.txt', 'text/plain')
  const before = await store.get(scope, sessionId)
  const validate = () => { if (changedScope) throw new Error('AUTH_REQUIRED') }
  await assert.rejects(store.importFileBatch(scope, sessionId, [file('first.txt', 'first'), file('broken.png', 'not a PNG')], validate), /ATTACHMENT_IMAGE_SIGNATURE_INVALID/)
  await assert.rejects(store.importFileBatch(scope, sessionId, [file('first.txt', 'first'), file('second.txt', 'switch')], validate), /AUTH_REQUIRED/)
  assert.deepEqual(await store.get(scope, sessionId), before)
  const items = await readdir(join(new ScopePath(root).attachmentImportDir(scope, sessionId), 'items'), { recursive: true, withFileTypes: true })
  assert.equal(items.filter(item => item.isFile()).length, 1)
  assert.equal((await store.pool.settings(scope, { action: 'get' })).usedBytes, original.byteLength)
  assert.deepEqual(await store.read(scope, sessionId, original.attachmentId), Buffer.from('original'))
})

test('persists 128 attachments and rejects a 129th import', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-limit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new AttachmentStore(root)
  const session = await store.begin(scope, { kind: 'compose', composerId: 'composer-limit' })
  for (let index = 0; index < 128; index++) {
    await store.importBytes(scope, session.sessionId, Buffer.from(`file-${index}`), `file-${index}.txt`, 'text/plain')
  }
  assert.equal((await store.get(scope, session.sessionId))?.attachments.length, 128)
  await assert.rejects(store.importBytes(scope, session.sessionId, Buffer.from('extra'), 'extra.txt', 'text/plain'), /ATTACHMENT_TOTAL_TOO_LARGE/)
})

test('accepts a 90 MiB file while retaining the 100 MiB total and rejecting larger files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-size-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new AttachmentStore(root)
  const mib = 1024 * 1024
  const session = await store.begin(scope, { kind: 'compose', composerId: 'composer-size' })
  const file = await store.importBytes(scope, session.sessionId, new Uint8Array(90 * mib), 'large.bin', 'application/octet-stream')
  assert.equal(file.byteLength, 90 * mib)
  await assert.rejects(store.importBytes(scope, session.sessionId, new Uint8Array(11 * mib), 'extra.bin', 'application/octet-stream'), /ATTACHMENT_TOTAL_TOO_LARGE/)
  await assert.rejects(store.importBytes(scope, session.sessionId, new Uint8Array(90 * mib + 1), 'oversized.bin', 'application/octet-stream'), /ATTACHMENT_TOO_LARGE/)
})

test('large local drafts stay lightweight and sending keeps a streamed snapshot across restarts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-large-local-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new AttachmentStore(root)
  const { sessionId } = await store.begin(scope, { kind: 'compose', composerId: 'local' })
  const source = join(root, 'large.mp4')
  await writeFile(source, 'video')
  await truncate(source, 101 * 1024 * 1024)
  const item = await store.importPath(scope, sessionId, source, 'paste-file')
  assert.equal(await store.sessionReadPath(scope, sessionId, item.attachmentId), source)
  assert.equal((await store.pool.settings(scope, { action: 'get' })).usedBytes, 0)
  const restarted = new AttachmentStore(root)
  const snapshot = await restarted.freeze(scope, 'task', sessionId, [item])
  assert.notEqual(snapshot.attachments[0].sha256, item.sha256)
  assert.equal((await restarted.pool.settings(scope, { action: 'get' })).usedBytes, item.byteLength)
  assert.equal(await restarted.taskReadPath(scope, 'task', item.attachmentId), source)
  await restarted.importBytes(scope, sessionId, Buffer.from('clipboard'), 'pasted.txt', 'text/plain')
  assert.equal((await restarted.pool.settings(scope, { action: 'get' })).usedBytes, item.byteLength + 9)
  await restarted.remove(scope, sessionId, item.attachmentId)
  await restarted.cancel(scope, sessionId)
  await rename(source, join(root, 'moved.mp4'))
  const fallback = await new AttachmentStore(root).taskReadPath(scope, 'task', item.attachmentId)
  assert.notEqual(fallback, source)
  assert.equal(createHash('sha256').update(await readFile(fallback)).digest('hex'), snapshot.attachments[0].sha256)
})

test('same-sized replacements fail closed, while templates deduplicate and protect the confirmed version', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-fixed-local-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new AttachmentStore(root)
  const { sessionId } = await store.begin(scope, { kind: 'compose', composerId: 'local' })
  const path = join(root, 'original.txt')
  await writeFile(path, 'first')
  const stale = await store.importPath(scope, sessionId, path, 'picker')
  await rename(path, join(root, 'moved.txt'))
  await writeFile(path, 'other')
  await assert.rejects(store.freeze(scope, 'original', sessionId, [stale]), /ATTACHMENT_SOURCE_CHANGED/)
  const item = await store.importPath(scope, sessionId, path, 'picker')
  const snapshot = await store.freeze(scope, 'original', sessionId, [item])
  await store.copyTaskInputs(scope, 'original', 'template', snapshot)
  await store.copyTaskInputs(scope, 'template', 'rerun', snapshot)
  assert.equal((await store.pool.settings(scope, { action: 'clean' })).usedBytes, 5)
  await writeFile(path, 'third')
  assert.equal((await store.readTask(scope, 'original', item.attachmentId)).toString(), 'other')
  await store.cancel(scope, sessionId)
  assert.equal(await readFile(path, 'utf8'), 'third')
  await rm(path)
  assert.equal((await store.readTask(scope, 'rerun', item.attachmentId)).toString(), 'other')
  await assert.rejects(store.readTask({ ...scope, memberId: 'other' }, 'template', item.attachmentId))
})

test('frozen input copy can resume after an existing identical blob but never overwrites a corrupt one', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-copy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new AttachmentStore(root)
  const session = await store.begin(scope, { kind: 'draft', draftId: 'draft', expectedRevision: 1 })
  const bytes = Buffer.from('confirmed bytes')
  const item = await store.importBytes(scope, session.sessionId, bytes, 'requirements.txt', 'text/plain')
  const snapshot = await store.freeze(scope, 'source', session.sessionId, [item])
  await store.copyTaskInputs(scope, 'source', 'template', snapshot)
  const repeated = await store.copyTaskInputs(scope, 'source', 'template', snapshot)
  assert.deepEqual(repeated.attachments, snapshot.attachments)
  assert.deepEqual(await store.readTask(scope, 'template', item.attachmentId), bytes)
  await writeFile(await store.taskReadPath(scope, 'template', item.attachmentId), 'corrupted bytes')
  await assert.rejects(store.copyTaskInputs(scope, 'source', 'template', snapshot), /ATTACHMENT_INTEGRITY_MISMATCH/)
})

test('stores bytes in an owner scoped session and verifies hash on read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-'))
  const store = new AttachmentStore(root)
  const session = await store.begin(scope, { kind: 'compose', composerId: 'composer-a' })
  const item = await store.importBytes(scope, session.sessionId, new TextEncoder().encode('hello'), 'hello.txt', 'text/plain', 'paste-image')
  assert.equal(item.byteLength, 5)
  assert.deepEqual(await store.read(scope, session.sessionId, item.attachmentId), Buffer.from('hello'))
  assert.equal((await store.get(scope, session.sessionId))?.attachments.length, 1)
  assert.equal(await store.get({ ...scope, memberId: 'other' }, session.sessionId), null)
})

test('rejects symlink imports', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source.txt')
  const link = join(root, 'link.txt')
  await (await import('node:fs/promises')).writeFile(source, 'x')
  try { await (await import('node:fs/promises')).symlink(source, link) }
  catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('Windows denied creation of a file symlink')
      return
    }
    throw error
  }
  const store = new AttachmentStore(root)
  const session = await store.begin(scope, { kind: 'compose', composerId: 'composer-a' })
  await assert.rejects(store.importPath(scope, session.sessionId, link, 'paste-file'), /ATTACHMENT_NOT_REGULAR_FILE/)
})

test('imports only the registered result bytes even after a same-size replacement', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-result-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new AttachmentStore(root)
  const session = await store.begin(scope, { kind: 'compose', composerId: 'result-followup' })
  const path = join(root, 'report.txt')
  const bytes = Buffer.from('original')
  const expected = { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  await writeFile(path, 'replaced')
  await assert.rejects(store.importPath(scope, session.sessionId, path, 'picker', 'report.txt', undefined, expected), /ATTACHMENT_SOURCE_CHANGED/)
  assert.deepEqual((await store.get(scope, session.sessionId))?.attachments, [])
  await writeFile(path, bytes)
  const imported = await store.importPath(scope, session.sessionId, path, 'picker', 'report.txt', undefined, expected)
  assert.deepEqual(await store.read(scope, session.sessionId, imported.attachmentId), bytes)
})

test('removes and cancels idempotently', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-'))
  const store = new AttachmentStore(root)
  const session = await store.begin(scope, { kind: 'compose', composerId: 'composer-a' })
  const item = await store.importBytes(scope, session.sessionId, new Uint8Array([1]), 'a.bin', 'application/octet-stream')
  const removed = await store.remove(scope, session.sessionId, item.attachmentId)
  assert.equal(removed.attachments.length, 0)
  assert.equal(await store.cancel(scope, session.sessionId), true)
  assert.equal(await store.cancel(scope, session.sessionId), true)
  assert.equal((await store.get(scope, session.sessionId))?.status, 'cancelled')
})

test('claims draft durably and freezes task snapshots without overwriting history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-'))
  const store = new AttachmentStore(root)
  const session = await store.begin(scope, { kind: 'draft', draftId: 'draft-a', expectedRevision: 1 })
  const item = await store.importBytes(scope, session.sessionId, new TextEncoder().encode('v1'), 'a.txt', 'text/plain', 'picker')
  const ref = { attachmentId: item.attachmentId, sha256: item.sha256 }
  await store.claimDraft(scope, 'draft-a', session.sessionId, [ref], 1, 'claim-a')
  await store.claimDraft(scope, 'draft-a', session.sessionId, [ref], 1, 'claim-a')
  const snapshot = await store.freeze(scope, 'task-a', session.sessionId, [ref])
  assert.equal((await store.readTaskSnapshot(scope, 'task-a'))?.snapshotId, snapshot.snapshotId)
  await assert.rejects(store.readTask({ ...scope, memberId: 'other' }, 'task-a', item.attachmentId))
})

test('validates image bytes against declared media type and preserves extraction in task snapshots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-'))
  const store = new AttachmentStore(root, undefined, async () => ({ status: 'ready', text: 'Extracted document text', warnings: [] }))
  const session = await store.begin(scope, { kind: 'compose', composerId: 'composer-a' })
  await assert.rejects(store.importBytes(scope, session.sessionId, new TextEncoder().encode('not image'), 'fake.png', 'image/png'), /ATTACHMENT_IMAGE_SIGNATURE_INVALID/)
  const item = await store.importBytes(scope, session.sessionId, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64'), 'valid.png', 'image/png')
  const ref = { attachmentId: item.attachmentId, sha256: item.sha256 }
  await store.claimDraft(scope, 'draft-compose', session.sessionId, [ref], 1, 'claim-compose')
  const snapshot = await store.freeze(scope, 'task-compose', session.sessionId, [ref])
  assert.equal(snapshot.attachments[0]?.attachmentId, item.attachmentId)
  assert.equal((await store.readTaskMetadata(scope, 'task-compose')).items[0]?.mediaType, 'image/png')
  assert.equal((await store.readTaskMetadata(scope, 'task-compose')).extractionTextById[item.attachmentId], 'Extracted document text')
})

test('appends a second task snapshot when a conversation adds new references', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sep-attachment-'))
  const store = new AttachmentStore(root)
  const session = await store.begin(scope, { kind: 'compose', composerId: 'composer-a' })
  const first = await store.importBytes(scope, session.sessionId, new TextEncoder().encode('one'), 'one.txt', 'text/plain')
  const second = await store.importBytes(scope, session.sessionId, new TextEncoder().encode('two'), 'two.txt', 'text/plain')
  await store.freeze(scope, 'immutable-task', session.sessionId, [{ attachmentId: first.attachmentId, sha256: first.sha256 }])
  const next = await store.freeze(scope, 'immutable-task', session.sessionId, [{ attachmentId: second.attachmentId, sha256: second.sha256 }])
  assert.notEqual(next.snapshotId, undefined)
  assert.deepEqual(await store.readTask(scope, 'immutable-task', first.attachmentId), Buffer.from('one'))
  assert.deepEqual(await store.readTask(scope, 'immutable-task', second.attachmentId), Buffer.from('two'))
})
