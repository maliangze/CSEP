import { randomUUID } from 'node:crypto'
import { storageKinds, type FileStorageCommand, type FileStorageState } from '../../src/shared/file-storage'
import type { AttachmentPool } from '../data/attachment-pool'
import { TaskScopeError } from '../data/scope-path'
import { checkStorageFolder, legacyOverrides, unavailableOverrides, type StorageLayout, type StorageOverrides } from '../data/storage-layout'
import { scratchUsage, taskUsage } from '../data/storage-usage'
import { resolveUnlinkedDirectory } from '../data/workspace-result-path'
import { appError, isAppError } from '../errors/app-error'
import type { ResultArchiveService } from './result-archive-service'
import type { LocalMediaSettingsService } from './local-media-settings-service'
import { requireScope, type ScopeSource } from './scope-guard'

export class FileStorageService {
  private pending?: { token: string; root: string; assert: () => void; expires: number; snapshot: string }
  constructor(private readonly source: ScopeSource, private readonly layout: StorageLayout,
    private readonly pool: AttachmentPool, private readonly archive: ResultArchiveService,
    private readonly media: LocalMediaSettingsService,
    private readonly workspace: () => Promise<string | null>,
    private readonly tasks: () => Promise<{ id: string; workDir: string | null }[]>,
    private readonly profile: string) {}

  async command(input: FileStorageCommand, pick: () => Promise<string | undefined>, open: (path: string) => Promise<string>): Promise<FileStorageState> {
    const owner = requireScope(this.source), assert = this.archive.assertOwner(owner)
    const layout = await this.layout.read(owner)
    assert()
    const state: FileStorageState = { root: layout?.root, paths: layout?.paths, custom: storageKinds.filter(kind => layout?.overrides[kind]) }
    let inheritedRoot: string | undefined
    const legacy = async () => {
      const overrides: StorageOverrides = {}
      const [workspace, archive, temp, attachments] = await Promise.all([
        this.workspace(), this.archive.settings(), this.media.settings(), this.pool.legacyDirectory(owner),
      ])
      assert()
      if (archive.mode === 'custom' || (workspace && archive.mode === 'system')) {
        inheritedRoot = archive.path
        overrides.workspace = this.archive.store.legacyWorkspace(archive.path)
      } else if (workspace) overrides.workspace = workspace
      if (archive.mode === 'custom') overrides.archive = archive.path
      if (temp.custom) overrides.temp = temp.path
      if (attachments) overrides.attachments = attachments
      return legacyOverrides(overrides)
    }
    if (input.action === 'get') return state
    if (input.action === 'usage' || input.action === 'clean-temp') {
      const unavailable = (error: unknown) => {
        assert()
        if (error instanceof TaskScopeError || (isAppError(error) && error.code === 'AUTH_REQUIRED')) throw error
        return null
      }
      const clean = input.action === 'clean-temp'
      const temp = clean ? await this.media.settings() : await this.media.settings().catch(unavailable)
      assert()
      if (clean) {
        if (!temp?.supported) throw appError('INVALID_STATE')
        const freed = await scratchUsage(owner, temp.path, assert, true)
        state.message = freed ? `已清理 ${(freed / 1024 ** 2).toFixed(2)} MB 临时文件。` : '没有可安全清理的临时文件。'
      }
      const tasks = await this.tasks().catch(unavailable)
      assert()
      const measured = tasks && await taskUsage(owner, tasks, this.archive.store, this.profile, assert)
      assert()
      state.incompleteUsage = measured?.incomplete
      const scratch = temp?.supported ? await scratchUsage(owner, temp.path, assert).catch(unavailable) : temp ? 0 : null
      assert()
      state.usage = {
        workspace: measured?.usage.workspace ?? null,
        archive: measured?.usage.archive ?? null,
        temp: scratch,
        attachments: await this.pool.settings(owner, { action: 'get' }).then(data => data.usedBytes, unavailable),
      }
      assert()
      return state
    }
    if (input.action === 'open') {
      if (!layout) throw appError('INVALID_STATE')
      const path = await resolveUnlinkedDirectory(layout.root)
      assert()
      if (await open(path)) throw new Error('STORAGE_DIRECTORY_INVALID')
      return state
    }
    if (input.action === 'prepare-downgrade') {
      const result = await this.pool.prepareDowngrade(owner, assert)
      assert()
      state.message = `已为旧版准备 ${result.created} 个附件。` + (result.failed ? `另有 ${result.failed} 个附件无法准备，请勿回退，检查原文件及磁盘空间后重试。` : '')
      return state
    }
    if (input.action === 'migrate') {
      if (!layout) throw appError('INVALID_STATE')
      const result = await this.pool.migrate(owner, assert)
      assert()
      state.message = `已迁移 ${result.moved} 个附件副本，跳过 ${result.skipped} 个受保护副本。` + (result.retained ? `另有 ${result.retained} 个旧副本未删除。` : '')
      return state
    }
    let selected: string | undefined
    if (input.action === 'choose' || input.action === 'customize') {
      const path = await pick()
      assert()
      if (!path) return state
      const { root, free } = await checkStorageFolder(path).catch(() => { throw new Error('STORAGE_DIRECTORY_INVALID') })
      assert()
      if (input.action === 'choose') {
        const custom = layout?.overrides ?? await legacy()
        const unavailable = await unavailableOverrides(inheritedRoot ? { ...custom, workspace: inheritedRoot } : custom)
        assert()
        const token = randomUUID()
        this.pending = { token, root, assert, expires: Date.now() + 300000, snapshot: JSON.stringify([layout, custom]) }
        return { ...state, custom: storageKinds.filter(kind => custom[kind]), preview: { token, root, free, unavailable } }
      }
      selected = root
    }
    let root = layout?.root
    let overrides: StorageOverrides = { ...layout?.overrides }
    if (input.action === 'apply') {
      const pending = this.pending
      if (!pending || pending.token !== input.token || pending.expires < Date.now()) throw appError('INVALID_STATE')
      pending.assert()
      const custom = layout?.overrides ?? await legacy()
      if (JSON.stringify([layout, custom]) !== pending.snapshot) throw appError('CONFLICT')
      if (input.keepCustom) {
        if (inheritedRoot) await this.archive.store.ensureLegacyWorkspace(inheritedRoot, assert).catch(() => {
          assert()
          throw new Error('STORAGE_OVERRIDE_UNAVAILABLE')
        })
        if ((await unavailableOverrides(custom)).length) throw new Error('STORAGE_OVERRIDE_UNAVAILABLE')
      }
      root = pending.root
      overrides = input.keepCustom ? custom : {}
    } else if (input.action === 'reset') overrides = {}
    else if (input.action === 'follow') delete overrides[input.kind]
    else if (input.action === 'customize') overrides[input.kind] = selected
    if (!root) throw appError('INVALID_STATE')
    const destination = root
    await this.layout.change(owner, previous => {
      if (JSON.stringify(previous) !== JSON.stringify(layout)) throw appError('CONFLICT')
      return { root: destination, overrides }
    }, assert)
    if (input.action === 'apply' && this.pending?.token === input.token) this.pending = undefined
    assert()
    return this.command({ action: 'get' }, pick, open)
  }
}
