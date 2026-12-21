import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileStorageCommand, type FileStorageCommand } from '../../src/shared/file-storage'
import { AttachmentStore } from '../data/attachment-store'
import { selectedAttachmentOriginal } from '../data/attachment-original'
import { LocalMediaSettingsStore } from '../data/local-media-settings-store'
import { ResultArchiveStore } from '../data/result-archive-store'
import { prepareUserDataDirectory, ScopePath, TaskScopeError } from '../data/scope-path'
import { MediaStore } from '../data/media-store'
import { VideoFiles } from '../data/video-files'
import { AppError } from '../errors/app-error'
import { StorageLayout } from '../data/storage-layout'
import { registerScratch, releaseScratch, scratchUsage, taskUsage } from '../data/storage-usage'
import { TaskManager } from '../runtime/task-manager'
import { AttachmentService } from './attachment-service'
import { FileStorageService } from './file-storage-service'
import { LocalMediaSettingsService } from './local-media-settings-service'
import { ResultArchiveService } from './result-archive-service'

const owner = { enterpriseId: 'enterprise', memberId: 'member' }
const other = { ...owner, memberId: 'other' }
async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'storage-layout-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, '统一目录'), old = join(dir, '旧目录')
  await Promise.all([mkdir(root), mkdir(old)])
  const paths = new ScopePath(dir), layout = new StorageLayout(paths)
  const store = new AttachmentStore(dir), attachments = new AttachmentService(store, () => owner)
  const archive = new ResultArchiveStore(dir)
  const manager = new TaskManager(dir, null, undefined, undefined, undefined, undefined, archive)
  await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
  let revision = 0
  const source = { currentScope: () => owner }
  const results = new ResultArchiveService(archive, source, () => dir, () => revision)
  const media = new LocalMediaSettingsService(new LocalMediaSettingsStore(dir), old, true, undefined, async () => {
    const current = await layout.read(owner)
    if (current) return { path: current.paths.temp, custom: !!current.overrides.temp }
  })
  const service = new FileStorageService(source, layout, store.pool, results, media,
    () => manager.getDefaultWorkspaceDirectory(), () => manager.getAllTasks(), dir)
  const run = (input: FileStorageCommand, path?: string) => service.command(input, async () => path, async () => '')
  const apply = async (path: string, keepCustom = true) => {
    const { preview } = await run({ action: 'choose' }, path)
    return run({ action: 'apply', token: preview!.token, keepCustom })
  }
  return { root, dir, old, run, apply, archive, manager, layout, media, attachments, store, paths, invalidate: () => revision++ }
}

test('legacy routing is opt-in; overrides survive restart, and earlier tasks keep their destinations', async t => {
  const { root, old, run, apply, archive, manager, layout, media, attachments, paths } = await fixture(t)
  await manager.setDefaultWorkspaceDirectory(old)
  await media.configure(old, () => {})
  await archive.configure(owner, old, false, () => {})
  await attachments.storage({ action: 'choose' }, old)
  const before = await manager.createTask('old', '')
  assert.equal(before.workDir, join(old, '任务工作区', before.id))
  assert.equal((await run({ action: 'choose' })).root, undefined)
  assert.equal(await layout.read(owner), undefined)
  const selected = await apply(root)
  assert.equal(selected.custom.length, 4)
  assert.equal(selected.paths?.archive, old)
  assert.equal(await media.prepare(), old)
  const unified = await run({ action: 'reset' })
  const restarted = await new StorageLayout(paths).read(owner)
  assert.deepEqual(restarted?.paths, unified.paths)
  assert.equal(await layout.read(other), undefined)
  assert.equal((await archive.settingAt(owner, before.createdAt))?.root, old)
  assert.equal((await archive.settingAt(owner, Date.now()))?.root, unified.paths?.archive)
  const task = await manager.createTask('new', '')
  assert.equal(task.workDir, join(unified.paths!.workspace, task.id))
  assert.equal((await manager.getTask(before.id))?.workDir, before.workDir)
  assert.equal(await media.prepare(), unified.paths?.temp)
  assert.ok((await attachments.storage({ action: 'get' })).path.startsWith(unified.paths!.attachments))
  await writeFile(join(task.workDir!, 'data'), '123')
  assert.equal((await run({ action: 'usage' })).usage?.workspace, 3)
  await run({ action: 'customize', kind: 'workspace' }, old)
  assert.equal(await manager.getDefaultWorkspaceDirectory(), old)
  await run({ action: 'follow', kind: 'workspace' })
  assert.equal(await manager.getDefaultWorkspaceDirectory(), unified.paths?.workspace)
})

test('legacy workspace paths normalize trailing separators and a missing override can be dropped on retry', async t => {
  const { root, old, run, apply, manager, layout } = await fixture(t)
  await manager.setDefaultWorkspaceDirectory(old + sep)
  const selected = await apply(root)
  assert.equal(selected.paths?.workspace, old)
  await rm(old, { recursive: true })
  const { preview } = await run({ action: 'choose' }, root)
  assert.deepEqual(preview?.unavailable, ['workspace'])
  const token = preview!.token
  await assert.rejects(run({ action: 'apply', token, keepCustom: true }), /STORAGE_OVERRIDE_UNAVAILABLE/)
  assert.equal((await layout.read(owner))?.paths.workspace, old)
  const retry = await run({ action: 'apply', token, keepCustom: false })
  assert.deepEqual(retry.custom, [])
  assert.ok(retry.paths?.workspace.startsWith(root))
  await assert.rejects(run({ action: 'apply', token, keepCustom: false }), { code: 'INVALID_STATE' })
})

test('usage follows a relocated profile and reports incomplete work without discarding verified bytes', async t => {
  const { dir, root, old, archive, manager, paths, run } = await fixture(t)
  const profile = join(root, 'relocated-profile')
  await symlink(dir, profile, 'junction')
  const healthy = await manager.createTask('healthy', '')
  await writeFile(join(healthy.workDir!, 'data'), '123')
  const blocked = await manager.createTask('blocked', '')
  const linkedParent = join(dir, 'linked-parent')
  await symlink(old, linkedParent, 'junction')
  await mkdir(join(old, blocked.id))
  await writeFile(join(old, blocked.id, 'external'), 'do not count')
  await writeFile(join(old, 'source'), '12345')
  const identity = 'archive-result'
  const version = '1'
  await archive.enqueue(owner, healthy.id, identity, {
    root: old, when: Date.now(), title: 'healthy', request: { taskId: healthy.id, assetId: 'asset' }, name: 'result.txt', version,
  }, () => {})
  const entry = (await archive.entry(owner, healthy.id, identity))!
  await archive.copy(owner, healthy.id, identity, { entry, source: { path: join(old, 'source') } }, () => {})
  const taskDir = paths.taskDir(owner, blocked.id)
  await mkdir(taskDir, { recursive: true })
  await writeFile(join(taskDir, 'result-archive.json'), '{')
  const tasks = [
    { ...blocked, workDir: join(profile, 'linked-parent', blocked.id) },
    { ...healthy, workDir: join(profile, healthy.workDir!.slice(dir.length + 1)) },
    { id: 'explicit', workDir: old },
  ]
  for (const current of [profile, dir]) {
    assert.deepEqual(await taskUsage(owner, tasks, archive, current, () => {}), {
      usage: { workspace: 3, archive: 5 },
      incomplete: { workspace: 1, archive: 1 },
    })
  }
  assert.equal((await run({ action: 'usage' })).incompleteUsage?.archive, 1)
  assert.equal(await readFile(join(taskDir, 'result-archive.json'), 'utf8'), '{')
})

test('workspace aliases require the active profile and unlinked descendants', async t => {
  const { dir, root, old, archive } = await fixture(t)
  const alias = join(root, 'alias'), foreign = join(root, 'foreign')
  await symlink(dir, alias, 'junction')
  await symlink(old, foreign, 'junction')
  const paths = new ScopePath(alias)
  const outside = new ScopePath(foreign).defaultWorkspaceDir(owner, 'outside')
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'private'), 'skip')
  await mkdir(paths.defaultWorkspaceRoot(owner), { recursive: true })
  const linked = paths.defaultWorkspaceDir(owner, 'linked')
  await symlink(outside, linked, 'junction')
  const measured = await taskUsage(owner, [
    { id: 'outside', workDir: outside }, { id: 'linked', workDir: linked },
    { id: 'missing', workDir: paths.defaultWorkspaceDir(owner, 'missing') },
  ], archive, dir, () => {})
  assert.equal(measured.usage.workspace, 0)
  assert.equal(measured.incomplete.workspace, 3)
})

test('backend profile resolves once for media and video while task links remain blocked', async t => {
  const { dir, root, old, paths } = await fixture(t)
  const alias = join(root, 'alias')
  await symlink(dir, alias, 'junction')
  const profile = await prepareUserDataDirectory(alias)
  assert.equal(profile, dir)
  const media = new MediaStore(profile), video = new VideoFiles(profile)
  await new MediaStore(dir).archive(owner, 'archived')
  assert.equal(await media.isArchived(owner, 'archived'), true)
  assert.equal(await media.isArchived(other, 'archived'), false)
  assert.equal(await media.isArchived(owner, 'normal'), false)
  await video.assertPath(join(paths.taskDir(owner, 'normal'), 'video'))
  const linked = paths.taskDir(owner, 'linked')
  await symlink(old, linked, 'junction')
  await assert.rejects(media.isArchived(owner, 'linked'))
  await assert.rejects(video.assertPath(join(linked, 'video')))
})

test('old default attachment locations must match both the profile and the owner', async t => {
  const { dir, root, old, paths, store } = await fixture(t)
  const alias = join(root, 'alias')
  await symlink(dir, alias, 'junction')
  const home = join(paths.ownerRoot(owner), 'attachment-storage')
  await mkdir(home, { recursive: true })
  const file = join(home, 'index.json')
  const ledger = (location: string) => JSON.stringify({ version: 1, options: {}, records: [
    { hash: 'a'.repeat(64), size: 3, location, stored: true, used: 1, refs: [] },
  ] })
  const original = ledger(join(new ScopePath(alias).ownerRoot(owner), 'attachment-storage', 'files'))
  await writeFile(file, original)
  const settings = await store.pool.settings(owner, { action: 'get' })
  assert.equal(settings.usedBytes, 3)
  assert.equal(settings.path, join(home, 'files'))
  assert.equal(await readFile(file, 'utf8'), original)
  for (const wrong of [new ScopePath(alias).ownerRoot(other), new ScopePath(old).ownerRoot(owner)]) {
    await writeFile(file, ledger(join(wrong, 'attachment-storage', 'files')))
    await assert.rejects(store.pool.settings(owner, { action: 'get' }), /ATTACHMENT_INDEX_INVALID/)
  }
})

test('usage isolates unavailable inputs and cleanup requires readable settings', async t => {
  const { run, manager, media, store } = await fixture(t)
  const task = await manager.createTask('healthy', '')
  await writeFile(join(task.workDir!, 'data'), '123')
  const failure = async () => { throw new Error('unavailable') }
  const settings = t.mock.method(media, 'settings', failure)
  assert.deepEqual((await run({ action: 'usage' })).usage, { workspace: 3, archive: 0, temp: null, attachments: 0 })
  await assert.rejects(run({ action: 'clean-temp' }), /unavailable/)
  settings.mock.restore()
  t.mock.method(manager, 'getAllTasks', failure)
  assert.deepEqual((await run({ action: 'usage' })).usage, { workspace: null, archive: null, temp: 0, attachments: 0 })
  t.mock.method(store.pool, 'settings', failure)
  assert.deepEqual((await run({ action: 'usage' })).usage, { workspace: null, archive: null, temp: 0, attachments: null })
})

test('usage rejects stale sessions and explicit scope failures', async t => {
  const { run, manager, media, invalidate } = await fixture(t)
  const tasks = t.mock.method(manager, 'getAllTasks', async () => { throw new TaskScopeError() })
  await assert.rejects(run({ action: 'usage' }), TaskScopeError)
  tasks.mock.restore()
  const settings = t.mock.method(media, 'settings', async () => { throw new AppError('AUTH_REQUIRED') })
  await assert.rejects(run({ action: 'usage' }), { code: 'AUTH_REQUIRED' })
  settings.mock.restore()
  t.mock.method(manager, 'getAllTasks', async () => { invalidate(); throw new Error('unavailable') })
  await assert.rejects(run({ action: 'usage' }), { code: 'AUTH_REQUIRED' })
})

test('first adoption keeps the effective archive workspace instead of a dormant workspace preference', async t => {
  const { root, dir, old, run, archive, manager } = await fixture(t)
  await manager.setDefaultWorkspaceDirectory(join(dir, 'dormant'))
  await archive.configure(owner, old, false, () => {})
  const { preview } = await run({ action: 'choose' }, root)
  assert.deepEqual(preview?.unavailable, [])
  const workspace = join(old, '任务工作区')
  await assert.rejects(realpath(workspace), { code: 'ENOENT' })
  await run({ action: 'apply', token: preview!.token, keepCustom: true })
  const task = await manager.createTask('after', '')
  assert.equal(task.workDir, join(workspace, task.id))
})

test('cancellation, invalid selections, changed identity and unknown versions do not overwrite settings', async t => {
  const { root, old, run, layout, paths, invalidate } = await fixture(t)
  assert.equal(fileStorageCommand.safeParse({ action: 'apply', path: old, keepCustom: false }).success, false)
  const { preview } = await run({ action: 'choose' }, root)
  invalidate()
  await assert.rejects(run({ action: 'apply', token: preview!.token, keepCustom: false }))
  assert.equal(await layout.read(owner), undefined)
  const { preview: next } = await run({ action: 'choose' }, root)
  await writeFile(join(root, '附件副本'), 'not a directory')
  await assert.rejects(run({ action: 'apply', token: next!.token, keepCustom: true }))
  assert.equal(await layout.read(owner), undefined)
  const path = join(paths.ownerRoot(owner), 'storage-layout.json')
  await mkdir(paths.ownerRoot(owner), { recursive: true })
  for (const text of ['{', JSON.stringify({ version: 2, root })]) {
    await writeFile(path, text)
    await assert.rejects(run({ action: 'reset' }), /STORAGE_LAYOUT_INVALID/)
    assert.equal(await readFile(path, 'utf8'), text)
  }
})

test('migration switches verified snapshots only, leaves originals and pinned copies alone, and rolls back a conflict', async t => {
  const { dir, root, run, apply, attachments, store } = await fixture(t)
  const source = join(dir, 'original.txt')
  await writeFile(source, 'hello')
  const { sessionId } = await attachments.beginSession({ kind: 'conversation', taskId: 'task' })
  await store.importFileBatch(owner, sessionId, [{ displayName: 'original.txt', bytes: await readFile(source), original: await selectedAttachmentOriginal(source) }], () => {})
  const { attachmentId, sha256 } = (await attachments.listSession(sessionId))!.attachments[0]!
  const file = { attachmentId, sha256, taskId: 'task' }
  await attachments.claimTask(sessionId, 'task', [{ attachmentId, sha256 }])
  await attachments.cancelSession(sessionId)
  const path = () => store.taskReadPath(owner, 'task', attachmentId)
  const previous = await path()
  await apply(root)
  assert.equal(await path(), previous)
  await attachments.storage({ action: 'pin', file })
  assert.match((await run({ action: 'migrate' })).message!, /跳过 1/)
  await attachments.storage({ action: 'unpin', file })
  const dest = join((await attachments.storage({ action: 'get' })).path, sha256)
  await mkdir(dest, { recursive: true })
  await writeFile(join(dest, 'source'), 'different')
  await assert.rejects(run({ action: 'migrate' }), /ATTACHMENT_INTEGRITY_MISMATCH/)
  assert.equal(await path(), previous)
  assert.equal(await readFile(previous, 'utf8'), 'hello')
  await rm(join(dest, 'source'))
  assert.match((await run({ action: 'migrate' })).message!, /已迁移 1/)
  assert.equal(await path(), join(dest, 'source'))
  assert.equal(await readFile(source, 'utf8'), 'hello')
  assert.equal((await store.readTask(owner, 'task', attachmentId)).toString(), 'hello')
  assert.equal((await attachments.externalFile(owner, file)).path, source)
  const other = join(dir, 'previous')
  await mkdir(other)
  await apply(other)
  await run({ action: 'migrate' })
  assert.ok((await path()).startsWith(other))
  await apply(root)
  await run({ action: 'migrate' })
  assert.equal(await path(), join(dest, 'source'))
  assert.deepEqual(await readFile(await path()), Buffer.from('hello'))
})

test('downgrade materializes verified snapshots once, counts them, and refuses conflicting content', async t => {
  const { dir, root, run, apply, paths, attachments, store } = await fixture(t)
  const path = join(dir, '新附件.mp4')
  await writeFile(path, 'example')
  const { sessionId } = await attachments.beginSession({ kind: 'conversation', taskId: 'newtask' })
  await attachments.importSelectedFiles(sessionId, 'select', [path, path])
  const snapshot = await attachments.claimTask(sessionId, 'newtask', (await attachments.listSession(sessionId))!.attachments)
  await attachments.cancelSession(sessionId)
  await rm(path)
  const usage = () => attachments.storage({ action: 'get' })
  assert.equal((await usage()).usedBytes, 7)
  const first = paths.attachmentTaskBlob(owner, 'newtask', snapshot.attachments[0]!.attachmentId)
  const second = paths.attachmentTaskBlob(owner, 'newtask', snapshot.attachments[1]!.attachmentId)
  await mkdir(join(second, '..'), { recursive: true })
  await writeFile(second, 'changed')
  assert.match((await run({ action: 'prepare-downgrade' })).message!, /1 个附件无法准备/)
  assert.equal(await readFile(first, 'utf8'), 'example')
  assert.equal(await readFile(second, 'utf8'), 'changed')
  await rm(second)
  assert.deepEqual(await store.pool.prepareDowngrade(owner, () => {}), { created: 1, failed: 0 })
  assert.deepEqual(await store.pool.prepareDowngrade(owner, () => {}), { created: 0, failed: 0 })
  assert.equal((await usage()).usedBytes, 21)
  assert.equal((await usage()).legacyBytes, 14)
  assert.ok((await store.readTaskMetadata(owner, 'newtask')).items.every(item => !('localReference' in item)))
  await apply(root)
  assert.match((await run({ action: 'migrate' })).message!, /跳过 2/)
  assert.equal(await readFile(first, 'utf8'), 'example')
})

test('scratch cleanup requires matching directory identity and owner, and skips active and unmarked data', async t => {
  const { root } = await fixture(t)
  const dir = await mkdtemp(join(root, 'csep-media-'))
  const unrelated = await mkdtemp(join(root, 'csep-chain-'))
  await writeFile(join(unrelated, 'keep'), 'keep')
  await writeFile(join(dir, 'temp'), 'data')
  await registerScratch(dir, owner)
  await utimes(join(dir, '.csep-scratch-owner'), 1, 1)
  assert.equal(await scratchUsage(owner, root, () => {}, true), 0)
  await releaseScratch(dir)
  assert.equal(await scratchUsage(other, root, () => {}, true), 0)
  assert.equal(await scratchUsage(owner, root, () => {}, true), 4)
  assert.equal(await readFile(join(unrelated, 'keep'), 'utf8'), 'keep')
})
