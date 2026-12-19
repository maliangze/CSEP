import { test, type TestContext } from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { AttachmentStore } from '../data/attachment-store'
import { selectedAttachmentOriginal } from '../data/attachment-original'
import { ScopePath } from '../data/scope-path'
import { ResultFileStore } from '../data/result-file-store'
import type { DocumentPreviewStore } from '../data/document-preview-store'
import { AttachmentService } from './attachment-service'
import { ResultFileService } from './result-file-service'
import type { TaskReadView } from '../../src/shared/types'

const owner = { memberId: 'member', enterpriseId: 'company' }
const video = Buffer.from('video bytes')
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'attachment-management-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, '本地 视频.mp4')
  await writeFile(source, video)
  let running = false
  const store = new AttachmentStore(root, undefined, undefined, async () => running)
  const service = new AttachmentService(store, () => owner)
  async function send(taskId: string, path = source) {
    const { sessionId } = await service.beginSession({ kind: 'conversation', taskId })
    // Exercise the pre-reference storage format, including eviction and restoration.
    await store.importFileBatch(owner, sessionId, [{ displayName: basename(path), bytes: await readFile(path), original: await selectedAttachmentOriginal(path) }], () => {})
    const { attachmentId, sha256 } = (await service.listSession(sessionId))!.attachments[0]!
    await service.claimTask(sessionId, taskId, [{ attachmentId, sha256 }])
    await service.cancelSession(sessionId)
    return { attachmentId, sha256, taskId }
  }
  return { root, source, store, service, send, busy: (value: boolean) => { running = value } }
}

test('v1 indexes without exports open read-only and upgrade on the next write without losing attachments', async t => {
  const { root, service, send, source } = await fixture(t)
  const home = join(new ScopePath(root).ownerRoot(owner), 'attachment-storage')
  const path = join(home, 'index.json')
  await mkdir(home, { recursive: true })
  const legacy = JSON.stringify({ version: 1, options: { limitGB: 20, automatic: true, days: 30 }, records: [] })
  await writeFile(path, legacy)
  const settings = await service.storage({ action: 'get' })
  assert.deepEqual([settings.usedBytes, settings.limitGB, settings.automatic, settings.days], [0, 20, true, 30])
  assert.equal(await readFile(path, 'utf8'), legacy)
  const file = await send('existing')
  const index = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(index.exports, [])
  delete index.exports
  delete index.records[0].retired
  await writeFile(path, JSON.stringify(index))
  const { sessionId } = await service.beginSession({ kind: 'compose', composerId: 'composer' })
  await service.cancelSession(sessionId)
  assert.equal((await service.storage({ action: 'get' })).usedBytes, video.length)
  assert.equal((await service.externalFile(owner, file)).path, source)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).exports, [])
})

test('retired copies require a valid scoped location, a verified replacement and no active or pinned readers', async t => {
  const { root, service, store, send, busy } = await fixture(t)
  const file = await send('task')
  const current = await store.taskReadPath(owner, 'task', file.attachmentId)
  const home = join(new ScopePath(root).ownerRoot(owner), 'attachment-storage')
  const ledger = join(home, 'index.json')
  const index = JSON.parse(await readFile(ledger, 'utf8'))
  const row = index.records[0]
  for (const invalid of [root, row.location]) {
    row.retired = [invalid]
    await writeFile(ledger, JSON.stringify(index))
    await assert.rejects(store.pool.maintain(owner), /ATTACHMENT_INDEX_INVALID/)
    assert.deepEqual(await readFile(current), video)
  }
  const custom = join(root, 'other')
  await mkdir(custom)
  row.retired = []
  await writeFile(ledger, JSON.stringify(index))
  const next = (await service.storage({ action: 'choose' }, custom)).path
  row.retired = [row.location]
  row.location = next
  await writeFile(ledger, JSON.stringify(index))
  await store.pool.maintain(owner)
  assert.deepEqual(await readFile(current), video)
  await mkdir(join(next, row.hash), { recursive: true })
  const target = join(next, row.hash, 'source')
  await writeFile(target, video)
  busy(true)
  await store.pool.maintain(owner)
  assert.deepEqual(await readFile(current), video)
  busy(false)
  await service.storage({ action: 'pin', file })
  await store.pool.maintain(owner)
  assert.deepEqual(await readFile(current), video)
  await service.storage({ action: 'unpin', file })
  await store.pool.maintain(owner)
  await assert.rejects(readFile(current), { code: 'ENOENT' })
  assert.deepEqual(await readFile(target), video)
  assert.equal((await service.storage({ action: 'get' })).usedBytes, video.length)
})

test('invalid attachment indexes are reported separately from directory failures and never reset', async t => {
  const { root, service } = await fixture(t)
  const home = join(new ScopePath(root).ownerRoot(owner), 'attachment-storage')
  await mkdir(home, { recursive: true })
  const path = join(home, 'index.json')
  const valid = { version: 1, options: {}, records: [] }
  for (const text of ['{', JSON.stringify({ ...valid, exports: null }), JSON.stringify({ ...valid, version: 2 }), JSON.stringify({ ...valid, records: [{}] })]) {
    await writeFile(path, text)
    await assert.rejects(service.storage({ action: 'use-default' }), /ATTACHMENT_INDEX_INVALID/)
    assert.equal(await readFile(path, 'utf8'), text)
  }
  await rm(path)
  await mkdir(path)
  await assert.rejects(service.storage({ action: 'get' }), /ATTACHMENT_STORAGE_UNAVAILABLE/)
})

test('copy, reveal and launch recover the selected path after restart, never a replaced original or the internal blob', async t => {
  const { root, source, send } = await fixture(t)
  const file = await send('task')
  const attachments = new AttachmentService(new AttachmentStore(root), () => owner)
  const task = { id: file.taskId, ownerId: owner.memberId, ownerEnterpriseId: owner.enterpriseId }
  const files = new ResultFileStore(root, {} as DocumentPreviewStore, async () => task as TaskReadView,
    undefined, undefined, (...args) => attachments.resolveTaskFile(...args))
  let path = ''
  const use = (value: string) => { path = value }
  const actions = new ResultFileService({ scope: { currentScope: () => owner }, store: files, reveal: use,
    attachmentPath: (scope, input) => attachments.externalFile(scope, input) })
  assert.equal(await actions.copyPath(file, use), false)
  assert.equal(path, source)
  await actions.reveal(file)
  assert.equal(path, source)
  await actions.openDefault(file, async value => { assert.equal(value, source); return '' })
  await writeFile(source, 'other bytes')
  assert.equal(await actions.copyPath(file, use), true)
  assert.notEqual(path, source)
  assert.equal(basename(path), basename(source))
  assert.deepEqual(await readFile(path), video)
  await writeFile(path, 'edited by external app')
  await rm(source)
  const edited = path
  assert.equal(await actions.copyPath(file, use), true)
  assert.notEqual(path, edited)
  assert.equal(await readFile(edited, 'utf8'), 'edited by external app')
  assert.deepEqual(await readFile(path), video)
  await assert.rejects(actions.copyPath({ ...file, sha256: 'a'.repeat(64) }, use))
  assert.equal(JSON.stringify(await attachments.listTaskInputViews(owner, 'task', [file])).includes(root), false)
})

test('same content has one scoped snapshot, per-upload paths and no eviction when any reference is not recoverable', async t => {
  const { root, source, store, send, service } = await fixture(t)
  const other = join(root, 'renamed.mp4')
  await writeFile(other, video)
  const [a, b] = await Promise.all([send('first'), send('second', other)])
  assert.equal((await service.externalFile(owner, a)).path, source)
  assert.equal((await service.externalFile(owner, b)).path, other)
  assert.equal(await store.taskReadPath(owner, a.taskId, a.attachmentId), await store.taskReadPath(owner, b.taskId, b.attachmentId))
  assert.equal((await service.storage({ action: 'get' })).usedBytes, video.length)
  assert.equal((await store.pool.settings({ ...owner, memberId: 'other' }, { action: 'get' })).usedBytes, 0)
  await rm(other)
  assert.equal((await service.storage({ action: 'clean' })).freedBytes, 0)
  await store.pool.release(owner, { task: 'first' })
  assert.deepEqual(await store.readTask(owner, b.taskId, b.attachmentId), video)
  await store.pool.release(owner, { task: 'second' })
  assert.equal((await service.storage({ action: 'get' })).usedBytes, 0)
})

test('20 GB defaults, custom directory, busy and pinned protection, safe recovery and missing originals', async t => {
  const { root, source, service, store, send, busy } = await fixture(t)
  const initial = await service.storage({ action: 'get' })
  assert.deepEqual([initial.limitGB, initial.automatic, initial.days], [20, true, 30])
  const custom = join(root, 'custom')
  await mkdir(custom)
  await service.storage({ action: 'choose' }, custom)
  const file = await send('task')
  assert.equal(await realpath(await store.taskReadPath(owner, 'task', file.attachmentId)),
    join(await realpath(custom), '.csep-attachments', createHash('sha256').update(new ScopePath(root).scopeKey(owner)).digest('hex'), file.sha256, 'source'))
  const clean = async () => (await service.storage({ action: 'clean' })).freedBytes
  busy(true)
  assert.equal(await clean(), 0)
  busy(false)
  assert.equal((await service.storage({ action: 'pin', file })).pinned, true)
  assert.equal((await service.storage({ action: 'pin-status', file })).pinned, true)
  assert.equal(await clean(), 0)
  assert.equal((await service.storage({ action: 'unpin', file })).pinned, false)
  assert.equal(await clean(), video.length)
  assert.equal((await service.externalFile(owner, file)).path, source)
  assert.equal((await service.describeTaskInputs(owner, 'task', [file])).length, 1)
  assert.equal((await service.storage({ action: 'get' })).usedBytes, 0)
  assert.deepEqual(await store.readTask(owner, 'task', file.attachmentId), video)
  assert.equal(await clean(), video.length)
  await writeFile(source, 'other bytes')
  assert.equal((await service.describeTaskInputs(owner, 'task', [file])).length, 1)
  await assert.rejects(store.readTask(owner, 'task', file.attachmentId), /ATTACHMENT_ORIGINAL_MISSING/)
})

test('automatic age cleanup respects the switch and restores the exact version on demand', async t => {
  const { store, service, send } = await fixture(t)
  const file = await send('task')
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 31 * 86400000)
  const configure = (automatic: boolean) => service.storage({ action: 'configure', options: { limitGB: 20, automatic, days: 30 } })
  await configure(false)
  await store.pool.maintain(owner)
  assert.equal((await service.storage({ action: 'get' })).usedBytes, video.length)
  await configure(true)
  await store.pool.maintain(owner)
  assert.equal((await service.storage({ action: 'get' })).usedBytes, 0)
  assert.deepEqual(await store.readTask(owner, file.taskId, file.attachmentId), video)
})

test('quota refuses new content when protected, reuses duplicates, and evicts recoverable content first', async t => {
  const { root, store, service, send } = await fixture(t)
  const file = await send('task')
  await service.storage({ action: 'pin', file })
  await service.storage({ action: 'configure', options: { limitGB: 1, automatic: true, days: 30 } })
  // Represent other protected data in the test ledger without allocating a gigabyte on disk.
  const path = join(new ScopePath(root).ownerRoot(owner), 'attachment-storage', 'index.json')
  const index = JSON.parse(await readFile(path, 'utf8'))
  index.records.push({ ...index.records[0], hash: 'f'.repeat(64), size: 1024 ** 3 - video.length })
  await writeFile(path, JSON.stringify(index))
  const { sessionId } = await service.beginSession({ kind: 'compose', composerId: 'composer' })
  const add = (value: Buffer) => store.importBytes(owner, sessionId, value, 'example.txt', 'text/plain')
  await assert.rejects(add(Buffer.from('next')), /ATTACHMENT_STORAGE_FULL/)
  const duplicate = await add(video)
  assert.equal(duplicate.sha256, file.sha256)
  await store.remove(owner, sessionId, duplicate.attachmentId)
  await service.storage({ action: 'unpin', file })
  const imported = await add(Buffer.from('next'))
  assert.equal((await store.read(owner, sessionId, imported.attachmentId)).toString(), 'next')
  assert.equal((await service.externalFile(owner, file)).fallback, false)
})

test('downgrade snapshots survive eviction, losing the original and restart, but changed snapshots are rejected', async t => {
  const { root, source, store, service } = await fixture(t)
  const taskId = 'round-trip'
  const { sessionId } = await store.begin(owner, { kind: 'conversation', taskId })
  const draft = await store.importPath(owner, sessionId, source, 'picker')
  const snapshot = await store.freeze(owner, taskId, sessionId, [draft])
  const file = { ...snapshot.attachments[0], taskId }
  await store.cancel(owner, sessionId)
  assert.deepEqual(await store.pool.prepareDowngrade(owner, () => {}), { created: 1, failed: 0 })
  assert.equal((await service.storage({ action: 'clean' })).freedBytes, video.length)
  assert.equal((await service.externalFile(owner, file)).path, source)
  await rm(source)
  const restarted = new AttachmentStore(root)
  const next = new AttachmentService(restarted, () => owner)
  const legacy = new ScopePath(root).attachmentTaskBlob(owner, taskId, file.attachmentId)
  assert.deepEqual(await restarted.readTask(owner, taskId, file.attachmentId), video)
  assert.equal((await next.resolveMediaPreview(owner, file)).path, legacy)
  assert.equal((await next.describeTaskInputs(owner, taskId, [file]))[0].readPath, legacy)
  assert.equal((await next.resolveTaskInputs(owner, taskId, [file])).attachments[0].readPath, legacy)
  const exported = await next.externalFile(owner, file)
  assert.equal(exported.fallback, true)
  assert.notEqual(exported.path, legacy)
  assert.deepEqual(await readFile(exported.path), video)
  await writeFile(legacy, Buffer.alloc(video.length))
  await assert.rejects(next.resolveMediaPreview(owner, file), /ATTACHMENT_INTEGRITY_MISMATCH/)
  await assert.rejects(next.resolveTaskInputs(owner, taskId, [file]), /ATTACHMENT_INTEGRITY_MISMATCH/)
  assert.equal((await next.describeTaskInputs(owner, taskId, [file]))[0].readPath, undefined)
})

test('legacy imports count separately from task copies and are never cleaned or used as task fallbacks', async t => {
  const { root, store, service, send } = await fixture(t)
  const paths = new ScopePath(root)
  const file = await send('old')
  const legacy = paths.attachmentTaskBlob(owner, file.taskId, file.attachmentId)
  const imported = paths.attachmentBlobFile(owner, 'cancelled', file.attachmentId)
  const draft = paths.attachmentBlobFile(owner, 'draft', 'pending')
  for (const path of [imported, draft, legacy]) {
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, video)
  }
  await store.pool.release(owner, { task: file.taskId })
  const settings = await service.storage({ action: 'clean' })
  assert.deepEqual([settings.legacyBytes, settings.usedBytes, settings.freedBytes], [3 * video.length, 3 * video.length, 0])
  await rm(legacy)
  await assert.rejects(store.taskReadPath(owner, file.taskId, file.attachmentId))
  assert.equal((await service.storage({ action: 'get' })).usedBytes, 2 * video.length)
  assert.deepEqual(await readFile(imported), video)
  assert.deepEqual(await readFile(draft), video)
  assert.equal((await store.pool.settings({ ...owner, memberId: 'other' }, { action: 'get' })).usedBytes, 0)
})

test('failed mixed sends leave no phantom task and preserve previous attachments of the same conversation', async t => {
  const { root, store, send, service } = await fixture(t)
  const prior = await send('existing')
  const { sessionId } = await store.begin(owner, { kind: 'compose', composerId: 'mixed' })
  const pasted = await store.importBytes(owner, sessionId, Buffer.from('pasted'), 'paste.txt', 'text/plain')
  const path = join(root, 'sample.txt')
  await writeFile(path, 'sample')
  const local = await store.importPath(owner, sessionId, path, 'picker')
  const dir = join((await service.storage({ action: 'get' })).path, local.sha256)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'source'), 'broken')
  for (const task of ['broken', 'existing']) {
    await assert.rejects(store.freeze(owner, task, sessionId, [pasted, local]), /ATTACHMENT_INTEGRITY_MISMATCH/)
  }
  assert.equal(await store.readTaskSnapshot(owner, 'broken'), null)
  assert.deepEqual(await store.read(owner, sessionId, pasted.attachmentId), Buffer.from('pasted'))
  await store.cancel(owner, sessionId)
  const next = new AttachmentStore(root)
  await next.pool.maintain(owner)
  assert.equal((await next.pool.settings(owner, { action: 'get' })).usedBytes, video.length)
  assert.deepEqual(await next.readTask(owner, prior.taskId, prior.attachmentId), video)
  assert.deepEqual(await next.pool.prepareDowngrade(owner, () => {}), { created: 1, failed: 0 })
  assert.equal(await readFile(join(dir, 'source'), 'utf8'), 'broken')
})

test('failed manifest publication rolls back both new snapshots and copied task bindings', async t => {
  const { root, store, source, service } = await fixture(t)
  const paths = new ScopePath(root)
  const { sessionId } = await store.begin(owner, { kind: 'compose', composerId: 'manifest' })
  const local = await store.importPath(owner, sessionId, source, 'picker')
  await mkdir(paths.attachmentTaskManifest(owner, 'blocked'), { recursive: true })
  await assert.rejects(store.freeze(owner, 'blocked', sessionId, [local]))
  assert.equal((await service.storage({ action: 'get' })).usedBytes, 0)
  const snapshot = await store.freeze(owner, 'retry', sessionId, [local])
  await assert.rejects(store.copyTaskInputs(owner, 'retry', 'blocked', snapshot))
  assert.deepEqual(await store.pool.prepareDowngrade(owner, () => {}), { created: 1, failed: 0 })
  assert.equal((await service.storage({ action: 'clean' })).freedBytes, video.length)
})

test('a process exit in the middle of a video copy leaves no published blob and retry reclaims the stage', async t => {
  const { root, source, store } = await fixture(t)
  const bytes = Buffer.alloc(3 * 1024 * 1024, 7)
  await writeFile(source, bytes)
  const { sessionId } = await store.begin(owner, { kind: 'compose', composerId: 'upload' })
  const item = await store.importPath(owner, sessionId, source, 'picker')
  const dir = join((await store.pool.settings(owner, { action: 'get' })).path, createHash('sha256').update(bytes).digest('hex'))
  const child = `
    const [root, owner, session, item, dir] = JSON.parse(process.argv[1]);
    const fs = require('node:fs/promises'), open = fs.open;
    fs.open = async (...args) => {
      const file = await open(...args);
      if (args[1] === 'wx' && require('node:path').dirname(args[0]) === dir) {
        const write = file.writeFile.bind(file);
        file.writeFile = async chunk => { await write(chunk); await file.sync(); process.exit(37); };
      }
      return file;
    };
    require('node:module').syncBuiltinESMExports();
    const { AttachmentStore } = require('./electron/data/attachment-store.ts');
    new AttachmentStore(root).freeze(owner, 'task', session, [item]).catch(() => process.exit(38));
  `
  await assert.rejects(promisify(execFile)(process.execPath, ['--import', 'tsx', '-e', child,
    JSON.stringify([root, owner, sessionId, item, dir])], { timeout: 30000, windowsHide: true }), { code: 37 })
  const partial = await readdir(dir)
  assert.equal(partial.length, 1)
  assert.match(partial[0], /\.part$/)
  const restarted = new AttachmentStore(root)
  await restarted.freeze(owner, 'task', sessionId, [item])
  assert.deepEqual(await readdir(dir), ['source'])
  assert.deepEqual(await readFile(join(dir, 'source')), bytes)
  assert.equal((await restarted.pool.settings(owner, { action: 'get' })).usedBytes, bytes.length)
})

test('an append cannot replace a backup containing history missing from an otherwise valid manifest', async t => {
  const { root, store, send } = await fixture(t)
  const first = await send('history')
  await send('history')
  const path = new ScopePath(root).attachmentTaskManifest(owner, 'history')
  const complete = await readFile(path), backup = await readFile(path + '.bak')
  const partial = JSON.parse(complete.toString())
  partial.snapshots.shift()
  await writeFile(path, JSON.stringify(partial))
  await assert.rejects(send('history'), /ATTACHMENT_MANIFEST_INVALID/)
  assert.deepEqual(await readFile(path + '.bak'), backup)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), partial)
  await writeFile(path, complete)
  await writeFile(path + '.bak', '{')
  await send('history')
  assert.equal((await store.readTaskRefs(owner, 'history')).length, 3)
  assert.deepEqual(await store.readTask(owner, 'history', first.attachmentId), video)
})

test('an incomplete manifest never replaces its backup or accepts an append or copy', async t => {
  const { root, store, send } = await fixture(t)
  const first = await send('history')
  await send('history')
  const path = new ScopePath(root).attachmentTaskManifest(owner, 'history')
  const complete = await readFile(path), backup = await readFile(path + '.bak')
  const snapshot = await store.readTaskSnapshot(owner, 'history')
  const { sessionId } = await store.begin(owner, { kind: 'compose', composerId: 'compose' })
  const third = await store.importBytes(owner, sessionId, Buffer.from('third'), 'third.txt', 'text/plain')
  for (const broken of ['{', '{}', JSON.stringify({ ...JSON.parse(complete.toString()), items: [] }), null]) {
    if (broken === null) await rm(path)
    else await writeFile(path, broken)
    await assert.rejects(store.freeze(owner, 'history', sessionId, [third]), /ATTACHMENT_MANIFEST_INVALID/)
    await assert.rejects(store.copyTaskInputs(owner, 'history', 'history', snapshot!), /ATTACHMENT_MANIFEST_INVALID/)
    assert.deepEqual(await readFile(path + '.bak'), backup)
    assert.equal(await readFile(path, 'utf8').catch(() => null), broken)
    assert.deepEqual(await store.readTask(owner, 'history', first.attachmentId), video)
  }
  await writeFile(path, complete)
  await store.freeze(owner, 'history', sessionId, [third])
  assert.equal((await store.readTaskRefs(owner, 'history')).length, 3)
})

for (const phase of ['before', 'after']) test(`restart reconciles a process exit ${phase} attachment manifest publication`, async t => {
  const { root, store, send } = await fixture(t)
  const prior = await send('history')
  const { sessionId } = await store.begin(owner, { kind: 'conversation', taskId: 'history' })
  const item = await store.importBytes(owner, sessionId, Buffer.from('pasted'), 'pasted.txt', 'text/plain')
  const child = `
    const { AttachmentStore } = require('./electron/data/attachment-store.ts');
    const [root, owner, session, item, phase] = JSON.parse(process.argv[1]);
    const store = new AttachmentStore(root);
    const bind = store.pool.bindTask.bind(store.pool);
    store.pool.bindTask = (scope, task, items, publish, tx) => bind(scope, task, items, async () => {
      if (phase === 'after') await publish();
      process.exit(37);
    }, tx);
    store.freeze(owner, 'history', session, [item]).catch(() => process.exit(38));
  `
  await assert.rejects(promisify(execFile)(process.execPath, ['--import', 'tsx', '-e', child,
    JSON.stringify([root, owner, sessionId, item, phase])], { timeout: 30000, windowsHide: true }), { code: 37 })
  const restarted = new AttachmentStore(root)
  await restarted.pool.maintain(owner)
  await restarted.cancel(owner, sessionId)
  await restarted.pool.maintain(owner)
  const count = phase === 'after' ? 2 : 1
  assert.equal((await restarted.readTaskRefs(owner, 'history')).length, count)
  assert.deepEqual(await restarted.readTask(owner, 'history', prior.attachmentId), video)
  if (phase === 'after') assert.deepEqual(await restarted.readTask(owner, 'history', item.attachmentId), Buffer.from('pasted'))
  assert.equal((await restarted.pool.settings(owner, { action: 'get' })).usedBytes, video.length + (count - 1) * item.byteLength)
  assert.deepEqual(await restarted.pool.prepareDowngrade(owner, () => {}), { created: count, failed: 0 })
})

test('old prepared sends are released only with an unambiguous cancelled session', async t => {
  const { root, store } = await fixture(t)
  const paths = new ScopePath(root)
  for (const task of ['interrupted', 'uncertain']) {
    const { sessionId } = await store.begin(owner, { kind: 'conversation', taskId: task })
    const item = await store.importBytes(owner, sessionId, Buffer.from(task), 'file.txt', 'text/plain')
    const snapshot = await store.freeze(owner, task, sessionId, [item])
    await store.cancel(owner, sessionId)
    const journal = paths.attachmentJournalFile(owner, `${task}-${snapshot.snapshotId}`)
    await writeFile(journal, JSON.stringify({ schemaVersion: 1, status: 'prepared', kind: 'task', taskId: task,
      sessionId, snapshotId: snapshot.snapshotId, attachments: snapshot.attachments }))
    await rm(paths.attachmentTaskManifest(owner, task))
    if (task === 'interrupted') await rm(journal + '.bak')
  }
  const next = new AttachmentStore(root)
  await next.pool.maintain(owner)
  assert.equal((await next.pool.settings(owner, { action: 'clean' })).usedBytes, Buffer.byteLength('uncertain'))
})

test('full quota offers a user-owned copy for copy-path and reveal, never the internal snapshot', async t => {
  const { root, service, source, send } = await fixture(t)
  const file = await send('full')
  const ledger = join(new ScopePath(root).ownerRoot(owner), 'attachment-storage', 'index.json')
  const data = JSON.parse(await readFile(ledger, 'utf8'))
  data.records.push({ ...data.records[0], hash: 'f'.repeat(64), size: 20 * 1024 ** 3 - video.length,
    refs: [{ id: 'protected', tasks: ['other'], pinned: true, expires: 0 }] })
  await writeFile(ledger, JSON.stringify(data))
  const task = { id: file.taskId, ownerId: owner.memberId, ownerEnterpriseId: owner.enterpriseId }
  const files = new ResultFileStore(root, {} as DocumentPreviewStore, async () => task as TaskReadView,
    undefined, undefined, (...args) => service.resolveTaskFile(...args))
  const paths: string[] = []
  const use = (path: string) => { paths.push(path) }
  const actions = new ResultFileService({ scope: { currentScope: () => owner }, store: files, reveal: use,
    attachmentPath: (scope, input) => service.externalFile(scope, input) })
  await actions.copyPath(file, use, async () => assert.fail('original is available'))
  await rm(source)
  await actions.copyPath(file, use, async () => null)
  assert.deepEqual(paths, [source])
  await actions.copyPath(file, use, async () => join(root, 'export'))
  await actions.reveal(file, async () => join(root, 'reveal.mp4'))
  assert.deepEqual(paths, [source, join(root, 'export.mp4'), join(root, 'reveal.mp4')])
  for (const path of paths.slice(1)) assert.deepEqual(await readFile(path), video)
  await assert.rejects(actions.copyPath(file, use, async () => paths[1]))
  assert.equal(paths.length, 3)
  assert.equal((await service.storage({ action: 'get' })).usedBytes, 20 * 1024 ** 3)
})

test('legacy task snapshots remain readable and provide a named copy without inventing an original path', async t => {
  const { root, store, send, service } = await fixture(t)
  const file = await send('legacy')
  const paths = new ScopePath(root)
  const legacy = paths.attachmentTaskBlob(owner, 'legacy', file.attachmentId)
  await mkdir(join(legacy, '..'), { recursive: true })
  await writeFile(legacy, video)
  await store.pool.release(owner, { task: 'legacy' })
  const result = await service.externalFile(owner, file)
  assert.equal(result.fallback, true)
  assert.equal(basename(result.path), '本地 视频.mp4')
  assert.deepEqual(await readFile(result.path), video)
  assert.equal((await service.storage({ action: 'get' })).usedBytes, 2 * video.length)
  await writeFile(legacy, Buffer.alloc(video.length))
  assert.equal((await service.storage({ action: 'clean' })).freedBytes, 0)
  await writeFile(legacy, video)
  assert.equal((await service.storage({ action: 'clean' })).freedBytes, video.length)
  assert.deepEqual(await readFile(legacy), video)
  assert.equal((await service.storage({ action: 'get' })).legacyBytes, video.length)
  assert.equal((await store.pool.settings({ ...owner, memberId: 'other' }, { action: 'get' })).usedBytes, 0)
})
