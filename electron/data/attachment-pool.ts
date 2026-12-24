import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, statfs, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { attachmentStorageOptions, type AttachmentRef, type AttachmentStorageAction, type AttachmentStorageState, type AttachmentView } from '../../src/shared/attachment-contracts'
import { isUnlinkedAttachmentPath, localAttachment, scanAttachment, verifyLocalAttachment, type LocalAttachment } from './attachment-original'
import { writeJsonAtomic } from './atomic-file'
import type { ScopePath, TaskOwnerScope } from './scope-path'
import { WriteChain } from './write-chain'
import { StorageLayout } from './storage-layout'
import { resolveUnlinkedDirectory } from './workspace-result-path'
import { attachmentWrites, confirmedTaskItem, interruptedClaims, savedManifest, scanLegacyAttachments, taskManifest, type LegacyInventory, type TaskManifest } from './legacy-attachments'

const directory = z.string().refine(path => isAbsolute(path) && resolve(path) === path)
const binding = z.object({
  id: z.string(), session: z.string().optional(), expires: z.number(), tasks: z.array(z.string()),
  original: z.object({ path: directory, identity: z.string(), version: z.string().optional() }).optional(), pinned: z.boolean().optional(),
  fixedTasks: z.array(z.string()).optional(),
})
const record = z.object({
  hash: z.string().regex(/^[a-f0-9]{64}$/), size: z.number().int().positive(), location: directory,
  stored: z.boolean(), used: z.number(), refs: z.array(binding), retired: z.array(directory).default([]),
})
const exported = record.pick({ hash: true, size: true, location: true, used: true }).extend({
  name: z.string().refine(name => !!name && !/[\\/:\p{Cc}]/u.test(name) && !/[ .]$/u.test(name)),
  folder: z.string().uuid(),
})
const indexSchema = z.object({
  version: z.literal(1), options: attachmentStorageOptions, custom: directory.optional(), records: z.array(record),
  pending: z.array(z.object({
    task: z.string(), before: z.string().nullable(), after: z.string(),
    added: z.array(z.object({ hash: record.shape.hash, id: z.string(), task: z.boolean(), fixed: z.boolean() })),
  })).optional(),
  // Early v1 indexes predate named export copies. Only a missing list is compatible.
  exports: z.array(exported).default(() => []),
})
type Index = z.infer<typeof indexSchema> & { managed?: string; legacy?: LegacyInventory }
type Entry = z.infer<typeof record>
type Binding = z.infer<typeof binding>
type Original = Binding['original']
const writes = new WriteChain()
const day = 86400000
const size = (index: Index) => index.records.reduce((n, row) => n + (row.stored ? row.size * (1 + row.retired.length) : 0), 0) + index.exports.reduce((n, copy) => n + copy.size, 0) + (index.legacy?.bytes ?? 0)
const limit = (index: Index) => index.options.limitGB * 1024 ** 3
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const manifestVersion = (data: TaskManifest | null) => data && hash(Buffer.from(JSON.stringify(data)))
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const mismatch = () => new Error('ATTACHMENT_INTEGRITY_MISMATCH')

async function checked(path: string, entry: Pick<Entry, 'size' | 'hash'>): Promise<LocalAttachment> {
  await lstat(path)
  const source = await localAttachment(path).catch(() => { throw mismatch() })
  if (source.size !== entry.size) throw mismatch()
  await scanAttachment(source, { expected: entry.hash })
  return source
}

async function verifiedOriginal(original: Original, entry: Entry): Promise<LocalAttachment | undefined> {
  if (!original) return
  try {
    const source = await localAttachment(original.path)
    if (source.identity !== original.identity || source.size !== entry.size) return
    if (original.version) {
      if (source.version !== original.version) return
    } else await scanAttachment(source, { expected: entry.hash })
    return source
  } catch { /* An unavailable original must never authorize eviction. */ }
}

async function ensureDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  await resolveUnlinkedDirectory(path).catch(() => { throw new Error('ATTACHMENT_STORAGE_UNAVAILABLE') })
}

type Payload = Uint8Array | { source: LocalAttachment; expected: string }
export type TaskAttachment = { item: AttachmentView; source: LocalAttachment; kind: 'local' | 'session' | 'fixed' | 'pin' }
async function createFile(path: string, bytes: Payload) {
  await ensureDirectory(dirname(path))
  // Per-owner writes are serialized. Reclaim only this destination's interrupted stage.
  const part = join(dirname(path), `.csep-${hash(Buffer.from(basename(path)))}.part`)
  await unlink(part).catch(error => { if (!missing(error)) throw error })
  const checkFree = async () => {
    const existing = await lstat(path).catch(error => { if (!missing(error)) throw error })
    if (existing) throw Object.assign(new Error('Attachment already exists'), { code: 'EEXIST' })
  }
  await checkFree()
  const file = await open(part, 'wx', 0o600)
  try {
    try {
      if ('source' in bytes) await scanAttachment(bytes.source, { output: file, expected: bytes.expected })
      else await file.writeFile(bytes)
      await file.sync()
    } finally { await file.close() }
    // Publish without replacing an existing snapshot. Some removable volumes lack hard links.
    try { await link(part, path) }
    catch (error) {
      if (!['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      await checkFree()
      await rename(part, path)
    }
  } finally {
    await unlink(part).catch(error => { if (!missing(error)) throw error })
  }
}

export type AttachmentBusy = (scope: TaskOwnerScope, taskId: string, sha256: string) => Promise<boolean>

/** Private per-owner ledger. Neither the selected paths nor the cache locations enter task manifests. */
export class AttachmentPool {
  private readonly inventories = new Map<string, LegacyInventory>()
  constructor(private readonly paths: ScopePath, private readonly busy?: AttachmentBusy) {}

  private home(scope: TaskOwnerScope) { return join(this.paths.ownerRoot(scope), 'attachment-storage') }
  private root(scope: TaskOwnerScope, index: Index) {
    const base = index.managed ?? index.custom
    return base ? join(base, '.csep-attachments', hash(Buffer.from(this.paths.scopeKey(scope)))) : join(this.home(scope), 'files')
  }
  private path(entry: Entry) { return join(entry.location, entry.hash, 'source') }
  private exportPath(copy: z.infer<typeof exported>) { return join(copy.location, 'exports', copy.folder, copy.name) }
  /** Only inspect the captured ledger. Never recover transactions or visit user originals here. */
  storageRoots(scope: TaskOwnerScope, text: string): Set<string> {
    const index = indexSchema.parse(JSON.parse(text))
    const roots = this.locations(scope, index)
    if (index.custom) roots.add(index.custom)
    return roots
  }
  private locations(scope: TaskOwnerScope, index: Index) {
    const locations = new Set([...index.records, ...index.exports].map(row => row.location))
    for (const row of index.records) {
      if (row.retired.some(path => !relative(path, row.location)) || (!row.stored && row.retired.length)) throw new Error('ATTACHMENT_INDEX_INVALID')
      for (const path of row.retired) locations.add(path)
    }
    for (const location of locations) {
      if (location !== join(this.home(scope), 'files') && location !== this.root(scope, { ...index, custom: dirname(dirname(location)) })) {
        throw new Error('ATTACHMENT_INDEX_INVALID')
      }
    }
    return locations
  }
  /** Older ledgers use the original profile spelling even after Electron switches drives. */
  private async restoreDefaultLocations(scope: TaskOwnerScope, index: Index): Promise<void> {
    const profile = this.paths.userDataDir
    const current = join(this.home(scope), 'files')
    const suffix = sep + relative(profile, current)
    const aliases = new Set<string>()
    const locations = new Set([...index.records, ...index.exports].map(row => row.location))
    for (const row of index.records) for (const path of row.retired) locations.add(path)
    for (const path of locations) {
      if (path === current || !path.endsWith(suffix)) continue
      const prefix = path.slice(0, -suffix.length)
      if (isAbsolute(prefix) && await realpath(prefix).catch(() => null) === profile) aliases.add(path)
    }
    if (!aliases.size) return
    const normalize = (path: string) => aliases.has(path) ? current : path
    for (const row of [...index.records, ...index.exports]) row.location = normalize(row.location)
    for (const row of index.records) row.retired = [...new Set(row.retired.map(normalize))]
  }

  private async run<T>(scope: TaskOwnerScope, fn: (index: Index, save: () => Promise<void>) => Promise<T>, refresh = false) {
    const file = join(this.home(scope), 'index.json')
    return writes.run(file, async () => {
      let index: Index
      try { index = indexSchema.parse(JSON.parse(await readFile(file, 'utf8'))) }
      catch (error) {
        if (error instanceof SyntaxError || error instanceof z.ZodError) throw new Error('ATTACHMENT_INDEX_INVALID')
        if (!missing(error)) throw new Error('ATTACHMENT_STORAGE_UNAVAILABLE')
        index = { version: 1, options: attachmentStorageOptions.parse({}), records: [], exports: [] }
      }
      await this.restoreDefaultLocations(scope, index)
      this.locations(scope, index)
      const layout = await new StorageLayout(this.paths).read(scope)
      if (layout) Object.defineProperty(index, 'managed', { value: layout.paths.attachments })
      // Old snapshots are counted in place, never put on the eviction or relocation lists.
      if (refresh || !this.inventories.has(file)) this.inventories.set(file, await scanLegacyAttachments(this.paths, scope))
      Object.defineProperty(index, 'legacy', { value: this.inventories.get(file) })
      const save = () => writeJsonAtomic(file, index, { durable: true })
      if (index.pending?.length) await this.recover(scope, index, save)
      return fn(index, save)
    })
  }

  // A crash can leave the ledger one atomic rename ahead of the task manifest.
  // Never infer failure from an unreadable, partially recovered or unrelated file.
  private async recover(scope: TaskOwnerScope, index: Index, save: () => Promise<void>) {
    const pending = index.pending ?? []
    const count = pending.length
    for (const tx of [...pending]) {
      let current: string | null
      try { current = manifestVersion(await taskManifest(this.paths, scope, tx.task, true)) }
      catch { continue }
      if (current !== tx.after && current !== tx.before) continue
      if (current === tx.before && current !== tx.after) {
        for (const change of tx.added) {
          const row = index.records.find(entry => entry.hash === change.hash)
          const ref = row?.refs.find(entry => entry.id === change.id)
          if (!row || !ref) continue
          if (change.task) ref.tasks = ref.tasks.filter(task => task !== tx.task)
          if (change.fixed) ref.fixedTasks = ref.fixedTasks?.filter(task => task !== tx.task)
          if (!ref.tasks.length && !ref.session && !ref.pinned) row.refs = row.refs.filter(entry => entry !== ref)
        }
      }
      pending.splice(pending.indexOf(tx), 1)
    }
    if (pending.length === count) return
    if (!pending.length) delete index.pending
    await save()
  }

  private async discard(row: Entry) {
    const path = this.path(row)
    try {
      await checked(path, row)
      await rm(path)
    } catch (error) { if (!missing(error)) return false }
    row.stored = false
    return true
  }

  private async cleanRetired(scope: TaskOwnerScope, index: Index, save: () => Promise<void>, assert?: () => void) {
    let changed = false
    for (const row of index.records) {
      if (!row.stored || !row.retired.length || await this.protected(scope, row, Date.now())) continue
      // A disconnected or changed destination must never cost the last good copy.
      try { await checked(this.path(row), row) } catch { continue }
      const remaining: string[] = []
      for (const location of row.retired) {
        const old = { ...row, location, retired: [] }
        try {
          await resolveUnlinkedDirectory(location)
          if (!await this.discardAfterCheck(old, assert)) remaining.push(location)
        } catch { remaining.push(location) }
      }
      if (remaining.length !== row.retired.length) { row.retired = remaining; changed = true }
    }
    if (changed) await save()
  }

  private async discardAfterCheck(old: Entry, assert?: () => void) {
    try { await checked(this.path(old), old) } catch (error) { return missing(error) }
    assert?.()
    await rm(this.path(old))
    return true
  }

  private async protected(scope: TaskOwnerScope, row: Entry, now: number) {
    for (const ref of row.refs) {
      if (ref.pinned || (ref.session && (ref.expires > now || await this.hasDraft(scope, ref.session)))) return true
      for (const task of ref.tasks) if (await this.busy?.(scope, task, row.hash)) return true
    }
    return false
  }

  private async clean(scope: TaskOwnerScope, index: Index, save: () => Promise<void>, mode: 'manual' | 'age' | 'quota', required = 0, except?: Entry, reserved?: ReadonlyMap<string, number>) {
    const before = size(index)
    const now = Date.now()
    let changed = false
    for (const copy of [...index.exports].sort((a, b) => a.used - b.used)) {
      if (mode === 'quota' && size(index) + required <= limit(index)) break
      if (mode !== 'manual' && now - copy.used < index.options.days * day) continue
      const source = index.records.find(r => r.hash === copy.hash)
      if (source && await this.protected(scope, source, now)) continue
      const path = this.exportPath(copy)
      if (source?.stored) {
        try { await checked(this.path(source), source) } catch { continue }
      } else {
        const legacy = index.legacy?.copies.filter(item => item.hash === copy.hash) ?? []
        if (!legacy.length) continue
        let verified = false, inUse = false
        for (const item of legacy) {
          if (await this.busy?.(scope, item.task, item.hash)) { inUse = true; break }
          if (!verified) verified = !!await checked(item.path, copy).catch(() => undefined)
        }
        if (!verified || inUse) continue
      }
      try {
        await checked(path, copy)
        await rm(path)
      } catch (error) { if (!missing(error)) continue }
      index.exports.splice(index.exports.indexOf(copy), 1)
      changed = true
    }
    for (const row of [...index.records].sort((a, b) => a.used - b.used)) {
      if (mode === 'quota' && size(index) + required <= limit(index)) break
      if (!row.stored || row.retired.length || row === except || reserved?.has(row.hash)) continue
      if (mode === 'age' && row.refs.some(ref => ref.tasks.length) && now - row.used < index.options.days * day) continue
      if (await this.protected(scope, row, now)) continue
      let safe = true
      for (const ref of row.refs) {
        if (ref.fixedTasks?.length || (ref.tasks.length && !await verifiedOriginal(ref.original, row))) { safe = false; break }
      }
      if (!safe || !await this.discard(row)) continue
      changed = true
      row.refs = row.refs.filter(ref => ref.tasks.length)
    }
    if (changed) {
      index.records = index.records.filter(row => row.refs.length || row.stored)
      await save()
    }
    return before - size(index)
  }

  private async hasDraft(scope: TaskOwnerScope, session: string) {
    const root = this.paths.attachmentDraftsRoot(scope)
    try {
      for (const name of await readdir(root)) {
        if (name.endsWith('.json') && JSON.parse(await readFile(join(root, name), 'utf8')).sessionId === session) return true
      }
      return false
    } catch (error) { return !missing(error) }
  }

  private async store(scope: TaskOwnerScope, index: Index, row: Entry, bytes: Payload, save: () => Promise<void>, created?: Entry[]) {
    if (row.stored) { await checked(this.path(row), row); return }
    if (size(index) + row.size > limit(index) && index.options.automatic) await this.clean(scope, index, save, 'quota', row.size, row)
    if (size(index) + row.size > limit(index)) throw new Error('ATTACHMENT_STORAGE_FULL')
    row.location = this.root(scope, index)
    const path = this.path(row)
    try { await createFile(path, bytes); created?.push(row) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      await checked(path, row)
    }
    row.stored = true
  }

  async checkSpace(scope: TaskOwnerScope, bytes: number) {
    await this.run(scope, async index => {
      if (index.managed) await resolveUnlinkedDirectory(index.managed)
      const path = this.root(scope, index)
      await ensureDirectory(path)
      const { bavail, bsize } = await statfs(path)
      if (bavail * bsize < bytes) throw new Error('ATTACHMENT_DISK_FULL')
    })
  }

  async add(scope: TaskOwnerScope, session: string, expires: number, item: AttachmentView, bytes: Uint8Array, original?: Original) {
    await this.run(scope, async (index, save) => {
      const row = index.records.find(r => r.hash === item.sha256) ?? {
        hash: item.sha256, size: item.byteLength, used: Date.now(), stored: false, location: this.root(scope, index), refs: [] as Binding[], retired: [] as string[],
      }
      await this.store(scope, index, row, bytes, save)
      if (!index.records.includes(row)) index.records.push(row)
      row.used = Date.now()
      row.refs.push({ id: item.attachmentId, session, expires, tasks: [], original })
      await save()
    })
  }

  async bindTask(scope: TaskOwnerScope, task: string, items: readonly TaskAttachment[], publish: () => Promise<void>,
    transaction?: { prior: TaskManifest | null; next: TaskManifest }) {
    await this.run(scope, async (index, save) => {
      const tx: NonNullable<Index['pending']>[number] | undefined = transaction ? {
        task, before: manifestVersion(transaction.prior), after: manifestVersion(savedManifest.parse(transaction.next))!, added: [],
      } : undefined
      if (index.pending?.some(entry => entry.task === task)) throw new Error('ATTACHMENT_MANIFEST_INVALID')
      if (tx && !tx.before && index.records.some(row => row.refs.some(ref => ref.tasks.includes(task)))) throw new Error('ATTACHMENT_MANIFEST_INVALID')
      const unique = new Map(items.map(({ item }) => [item.sha256, item.byteLength]))
      const required = [...unique].reduce((n, [digest, bytes]) => n + (index.records.some(r => r.hash === digest && r.stored) ? 0 : bytes), 0)
      if (required && size(index) + required > limit(index) && index.options.automatic) {
        await this.clean(scope, index, save, 'quota', required, undefined, unique)
      }
      if (required && size(index) + required > limit(index)) throw new Error('ATTACHMENT_STORAGE_FULL')
      if (required && index.managed) await resolveUnlinkedDirectory(index.managed)
      // Quota cleanup is already durable. Roll back only the bindings made below,
      // while the same ledger lock still excludes pins, cleanup and other sends.
      const prior = structuredClone(index.records)
      const created: Entry[] = []
      let saved = false
      try {
        for (const { item, source, kind } of items) {
          await verifyLocalAttachment(source)
          let row = index.records.find(r => r.hash === item.sha256)
          if (!row) {
            row = { hash: item.sha256, size: item.byteLength, used: Date.now(), stored: false, location: this.root(scope, index), refs: [], retired: [] }
            index.records.push(row)
          }
          if (row.size !== source.size || row.size !== item.byteLength) throw mismatch()
          await this.store(scope, index, row, { source, expected: item.sha256 }, save, created)
          row.used = Date.now()
          let ref = row.refs.find(r => r.id === item.attachmentId)
          if (!ref) {
            ref = { id: item.attachmentId, expires: 0, tasks: [] }
            if (kind === 'local') ref.original = { path: source.path, identity: source.identity, version: source.version }
            row.refs.push(ref)
          }
          const add = !ref.tasks.includes(task), fixed = kind === 'fixed' && !ref.fixedTasks?.includes(task)
          if (add || fixed) tx?.added.push({ hash: row.hash, id: ref.id, task: add, fixed })
          if (add) ref.tasks.push(task)
          if (fixed) (ref.fixedTasks ??= []).push(task)
        }
        if (tx && manifestVersion(await taskManifest(this.paths, scope, task, true)) !== tx.before) throw new Error('ATTACHMENT_MANIFEST_INVALID')
        if (tx) (index.pending ??= []).push(tx)
        await save()
        saved = true
        await publish()
        if (tx) {
          index.pending!.pop()
          if (!index.pending!.length) delete index.pending
          // A successful manifest rename is final. The next access can also clear this marker.
          await save().catch(() => undefined)
        }
      } catch (error) {
        if (saved) {
          if (tx) index.pending!.pop()
          index.records = prior
          await save()
        }
        for (const row of created) await this.discard(row)
        if (['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new Error('ATTACHMENT_DISK_FULL')
        throw error
      }
    })
  }

  async bind(scope: TaskOwnerScope, task: string, item: AttachmentView, bytes: { source: LocalAttachment; expected: string }) {
    if (item.sha256 !== bytes.expected) throw mismatch()
    await this.bindTask(scope, task, [{ item, source: bytes.source, kind: 'pin' }], async () => {})
  }

  async release(scope: TaskOwnerScope, target: { session: string; id?: string } | { task: string }) {
    await this.run(scope, async (index, save) => {
      for (const row of index.records) {
        for (const ref of row.refs) {
          if ('task' in target) {
            ref.tasks = ref.tasks.filter(task => task !== target.task)
            if (ref.fixedTasks) ref.fixedTasks = ref.fixedTasks.filter(task => task !== target.task)
          }
          else if (ref.session === target.session && (!target.id || target.id === ref.id)) ref.session = undefined
        }
        row.refs = row.refs.filter(ref => ref.session || ref.tasks.length)
        if (!row.refs.length && row.stored && !row.retired.length) await this.discard(row)
      }
      index.records = index.records.filter(row => row.refs.length || row.stored)
      await save()
    })
  }

  private async legacyTaskPath(scope: TaskOwnerScope, task: string, item: AttachmentRef, row?: Entry) {
    const path = this.paths.attachmentTaskBlob(scope, task, item.attachmentId)
    const view = await confirmedTaskItem(this.paths, scope, task, item.attachmentId, item.sha256)
    if (!view || (row && view.byteLength !== row.size)) throw mismatch()
    await checked(path, { size: view.byteLength, hash: item.sha256 })
    return path
  }

  // Do not restore evicted copies or grant changed originals during history discovery.
  async describe(scope: TaskOwnerScope, task: string, refs: readonly AttachmentRef[], active = false) {
    return this.run(scope, async index => {
      const paths = new Map<string, { path: string; version?: string }>()
      for (const item of refs) {
        const row = index.records.find(r => r.hash === item.sha256)
        const ref = row?.refs.find(r => r.id === item.attachmentId && r.tasks.includes(task))
        if (row && ref?.original?.version && !ref.fixedTasks?.includes(task)) {
          const source = await verifiedOriginal(ref.original, row)
          if (source) { paths.set(item.attachmentId, { path: source.path, version: source.version }); continue }
        }
        // Active reads without a versioned original go through resolve().
        if (active) continue
        if (row && ref && !row.stored) {
          const path = await this.legacyTaskPath(scope, task, item, row).catch(() => undefined)
          if (path) paths.set(item.attachmentId, { path })
        } else paths.set(item.attachmentId, { path: row && ref ? this.path(row) : this.paths.attachmentTaskBlob(scope, task, item.attachmentId) })
      }
      return paths
    })
  }

  async resolve(scope: TaskOwnerScope, owner: { session: string } | { task: string }, item: AttachmentRef, legacy: string) {
    return this.run(scope, async (index, save) => {
      const row = index.records.find(r => r.hash === item.sha256)
      const ref = row?.refs.find(r => r.id === item.attachmentId && ('session' in owner ? r.session === owner.session : r.tasks.includes(owner.task)))
      if (!row || !ref) return 'task' in owner ? this.legacyTaskPath(scope, owner.task, item) : legacy
      const fallback = async (error: unknown) => {
        if ('task' in owner) {
          try { return await this.legacyTaskPath(scope, owner.task, item, row) }
          catch (failure) { if (!missing(failure)) throw failure }
        }
        throw error
      }
      if (row.stored && ref.original?.version && 'task' in owner && !ref.fixedTasks?.includes(owner.task)) {
        const original = await verifiedOriginal(ref.original, row)
        if (original) {
          if (Date.now() - row.used > 60000) { row.used = Date.now(); await save() }
          return original.path
        }
      }
      if (!row.stored) {
        const source = await verifiedOriginal(ref.original, row)
        if (!source) return fallback(new Error('ATTACHMENT_ORIGINAL_MISSING'))
        if (ref.original?.version) return source.path
        await this.store(scope, index, row, { source, expected: row.hash }, save)
        row.used = Date.now()
        await save()
      } else if (Date.now() - row.used > 60000) { row.used = Date.now(); await save() }
      const path = this.path(row)
      try {
        const info = await lstat(path)
        if (!info.isFile() || info.nlink !== 1 || info.size !== row.size || !await isUnlinkedAttachmentPath(path).catch(() => false)) throw mismatch()
      } catch (error) { return fallback(error) }
      return path
    })
  }

  async original(scope: TaskOwnerScope, task: string, item: AttachmentRef) {
    return this.run(scope, async (index, save) => {
      const row = index.records.find(r => r.hash === item.sha256)
      const ref = row?.refs.find(r => r.id === item.attachmentId && r.tasks.includes(task))
      if (!row || !ref?.original || !await verifiedOriginal(ref.original, row)) return
      if (Date.now() - row.used > 60000) { row.used = Date.now(); await save() }
      return ref.original.path
    })
  }

  async external(scope: TaskOwnerScope, item: AttachmentView, bytes: Payload) {
    return this.run(scope, async (index, save) => {
      const row = index.records.find(r => r.hash === item.sha256)
      // External applications may edit this copy. Never expose a writable alias of the shared snapshot.
      let name = basename(item.displayName.replaceAll('\\', '/')).replace(/[<>:"|?*\p{Cc}]/gu, '_').replace(/[ .]+$/u, '') || 'attachment'
      if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = '_' + name
      for (const copy of index.exports.filter(copy => copy.hash === item.sha256 && copy.name === name)) {
        const path = this.exportPath(copy)
        try { await checked(path, copy) } catch (error) {
          if (missing(error)) index.exports.splice(index.exports.indexOf(copy), 1)
          continue
        }
        copy.used = Date.now()
        await save()
        return { path, fallback: true }
      }
      if (size(index) + item.byteLength > limit(index) && index.options.automatic) await this.clean(scope, index, save, 'quota', item.byteLength, row)
      if (size(index) + item.byteLength > limit(index)) throw new Error('ATTACHMENT_STORAGE_FULL')
      const copy = { location: this.root(scope, index), hash: item.sha256, name, folder: randomUUID(), size: item.byteLength, used: Date.now() }
      const path = this.exportPath(copy)
      await createFile(path, bytes)
      index.exports.push(copy)
      await save()
      return { path, fallback: true }
    })
  }

  async settings(scope: TaskOwnerScope, action: AttachmentStorageAction, selected?: string): Promise<AttachmentStorageState> {
    return this.run(scope, async (index, save) => {
      if (index.managed && (action.action === 'choose' || action.action === 'use-default')) throw new Error('STORAGE_LAYOUT_ACTIVE')
      let pinned: boolean | undefined
      let freedBytes = 0
      if (action.action === 'configure') index.options = attachmentStorageOptions.parse(action.options)
      if (action.action === 'choose' && selected) {
        const path = await realpath(resolve(selected))
        if (!(await lstat(path)).isDirectory()) throw new Error('ATTACHMENT_STORAGE_UNAVAILABLE')
        index.custom = path
        await ensureDirectory(this.root(scope, index))
      }
      if (action.action === 'use-default') index.custom = undefined
      if ('file' in action) {
        const row = index.records.find(r => r.hash === action.file.sha256)
        const ref = row?.refs.find(r => r.id === action.file.attachmentId && r.tasks.includes(action.file.taskId))
        if (action.action === 'pin-status') pinned = !!ref?.pinned
        else {
          if (!row?.stored || !ref) throw new Error('ATTACHMENT_NOT_FOUND')
          pinned = ref.pinned = action.action === 'pin'
        }
      }
      if (action.action === 'clean') freedBytes = await this.clean(scope, index, save, 'manual')
      else if (action.action !== 'get' && action.action !== 'pin-status') await save()
      return { ...index.options, path: this.root(scope, index), custom: !!index.custom, usedBytes: size(index), legacyBytes: index.legacy?.bytes, freedBytes, pinned }
    }, action.action === 'get' || action.action === 'clean')
  }

  async legacyDirectory(scope: TaskOwnerScope) {
    return this.run(scope, async index => index.custom)
  }

  async migrate(scope: TaskOwnerScope, assert: () => void) {
    return this.run(scope, async (index, save) => {
      if (!index.managed) throw new Error('STORAGE_LAYOUT_UNAVAILABLE')
      const root = this.root(scope, index)
      await resolveUnlinkedDirectory(index.managed)
      const rows = index.records.filter(row => row.stored && relative(row.location, root) !== '')
      // Exported paths may already be in use by external applications.
      const eligible: Entry[] = []
      for (const row of rows) {
        assert()
        if (!row.refs.some(ref => ref.session) && !await this.protected(scope, row, Date.now())) eligible.push(row)
      }
      const disk = await statfs(index.managed)
      const required = eligible.reduce((sum, row) => sum + row.size, 0)
      if (disk.bsize * disk.bavail < required) throw new Error('ATTACHMENT_DISK_FULL')
      const moved: Entry[] = []
      const created: Entry[] = []
      try {
        for (const row of eligible) {
          assert()
          if (row.refs.some(ref => ref.session) || await this.protected(scope, row, Date.now())) continue
          const next = { ...row, location: root }
          const source = await checked(this.path(row), row)
          try { await createFile(this.path(next), { source, expected: row.hash }); created.push(next) }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
          await checked(this.path(next), next)
          moved.push({ ...row })
          row.retired = [...row.retired.filter(path => relative(path, root) !== ''), row.location]
          row.location = root
        }
        const current = await new StorageLayout(this.paths).read(scope)
        if (current?.paths.attachments !== index.managed) throw new Error('STORAGE_LAYOUT_ACTIVE')
        assert()
        if (moved.length) await save()
      } catch (error) {
        for (const row of created) await this.discard(row)
        throw error
      }
      // Old copies are expendable only after the new ledger is durable.
      await this.cleanRetired(scope, index, save, assert)
      const retained = index.records.reduce((n, row) => n + row.retired.length, 0)
      return { moved: moved.length, skipped: rows.length - moved.length + (index.legacy?.copies.length ?? 0), retained }
    }, true)
  }

  async prepareDowngrade(scope: TaskOwnerScope, assert: () => void) {
    return attachmentWrites.run(this.paths.scopeKey(scope), () => this.run(scope, async index => {
      let created = 0, failed = 0
      for (const row of index.records) for (const ref of row.refs) for (const task of ref.tasks) {
        assert()
        try {
          if (await this.busy?.(scope, task, row.hash)) { failed++; continue }
          const item = await confirmedTaskItem(this.paths, scope, task, ref.id, row.hash, assert)
          if (!item || item.byteLength !== row.size) {
            failed++
            continue
          }
          const path = this.paths.attachmentTaskBlob(scope, task, ref.id)
          try { await checked(path, row); continue } catch (error) { if (!missing(error)) throw error }
          if (size(index) + row.size > limit(index)) { failed++; continue }
          const source = row.stored ? await localAttachment(this.path(row)) : await verifiedOriginal(ref.original, row)
          if (!source) { failed++; continue }
          assert()
          await createFile(path, { source, expected: row.hash })
          index.legacy!.copies.push({ task, path, hash: row.hash, size: row.size })
          index.legacy!.bytes += row.size
          await checked(path, row)
          created++
        } catch { assert(); failed++ }
      }
      return { created, failed }
    }, true))
  }

  async maintain(scope: TaskOwnerScope) {
    await this.run(scope, async (index, save) => {
      const tasks = new Set(index.records.flatMap(row => row.refs.flatMap(ref => ref.tasks)))
      for (const tx of index.pending ?? []) tasks.delete(tx.task)
      const claims = await interruptedClaims(this.paths, scope, tasks)
      let changed = false
      for (const { task, attachments } of claims) for (const { attachmentId, sha256 } of attachments) {
        const row = index.records.find(entry => entry.hash === sha256)
        const ref = row?.refs.find(entry => entry.id === attachmentId && entry.tasks.includes(task))
        if (!ref || ref.pinned || ref.fixedTasks?.includes(task)) continue
        ref.tasks = ref.tasks.filter(id => id !== task)
        changed = true
      }
      if (changed) await save()
      await this.cleanRetired(scope, index, save)
      if (index.options.automatic) {
        await this.clean(scope, index, save, 'age')
        if (size(index) > limit(index)) await this.clean(scope, index, save, 'quota')
      }
    })
  }
}
