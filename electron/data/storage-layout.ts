import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rmdir, statfs } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { storageKinds, storageLabels, type StorageKind } from '../../src/shared/file-storage'
import { writeJsonAtomic } from './atomic-file'
import type { ScopePath, TaskOwnerScope } from './scope-path'
import { resolveUnlinkedChild, resolveUnlinkedDirectory } from './workspace-result-path'
import { WriteChain } from './write-chain'

const directory = z.string().refine(path => isAbsolute(path) && resolve(path) === path)
const layoutSchema = z.object({
  version: z.literal(1), root: directory,
  overrides: z.partialRecord(z.enum(storageKinds), directory).default({}),
  archives: z.array(z.object({ root: directory, since: z.number().int().nonnegative() }).strict()).min(1),
}).strict()
type Layout = z.infer<typeof layoutSchema>
export type StorageOverrides = Partial<Record<StorageKind, string>>
const writes = new WriteChain()

export function legacyOverrides(paths: StorageOverrides) {
  const result: StorageOverrides = {}
  for (const kind of storageKinds) {
    const path = paths[kind]
    if (path && isAbsolute(path)) result[kind] = resolve(path)
  }
  return result
}

export async function unavailableOverrides(paths: StorageOverrides) {
  const unavailable: StorageKind[] = []
  for (const kind of storageKinds) {
    const path = paths[kind]
    if (path && !await checkStorageFolder(path).catch(() => false)) unavailable.push(kind)
  }
  return unavailable
}

export async function checkStorageFolder(path: string) {
  const root = await resolveUnlinkedDirectory(path)
  if (process.platform === 'win32' && !/^[a-z]:\\/i.test(root)) throw new Error('STORAGE_DIRECTORY_INVALID')
  const probe = await mkdtemp(join(root, '.csep-write-'))
  await rmdir(probe)
  const { bavail, bsize } = await statfs(root)
  return { root, free: bavail * bsize }
}

// The absence of this opt-in file means all legacy routing rules still apply.
export class StorageLayout {
  constructor(private readonly paths: ScopePath) {}
  private file(scope: TaskOwnerScope) { return join(this.paths.ownerRoot(scope), 'storage-layout.json') }

  async read(scope: TaskOwnerScope) {
    let text: string
    try { text = await readFile(this.file(scope), 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new Error('STORAGE_LAYOUT_UNAVAILABLE')
    }
    return this.parse(scope, text)
  }

  /** Validate an already captured snapshot without reopening the configuration file. */
  parse(scope: TaskOwnerScope, text: string) {
    let layout: Layout
    try { layout = layoutSchema.parse(JSON.parse(text)) } catch { throw new Error('STORAGE_LAYOUT_INVALID') }
    const paths = this.directories(scope, layout.root, layout.overrides)
    if (layout.archives.at(-1)?.root !== paths.archive) throw new Error('STORAGE_LAYOUT_INVALID')
    return { ...layout, paths }
  }

  private directories(scope: TaskOwnerScope, root: string, overrides: StorageOverrides) {
    const account = createHash('sha256').update(this.paths.scopeKey(scope)).digest('hex').slice(0, 20)
    const path = (kind: StorageKind) => overrides[kind] ?? join(root, storageLabels[kind], account)
    return { workspace: path('workspace'), archive: path('archive'), attachments: path('attachments'), temp: path('temp') }
  }

  async change(scope: TaskOwnerScope, update: (previous?: Layout) => { root: string; overrides: StorageOverrides }, assert: () => void) {
    const file = this.file(scope)
    await writes.run(file, async () => {
      const previous = await this.read(scope)
      const { root, overrides } = update(previous)
      assert()
      const paths = this.directories(scope, root, overrides)
      const changedRoot = previous?.root !== root
      if (changedRoot) await checkStorageFolder(root)
      for (const kind of storageKinds) {
        if (previous?.paths[kind] === paths[kind]) continue
        assert()
        if (!overrides[kind]) {
          let parent = await resolveUnlinkedDirectory(root)
          for (const name of [storageLabels[kind], basename(paths[kind])]) {
            await mkdir(join(parent, name), { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
            parent = (await resolveUnlinkedChild(parent, name, 'directory')).path
          }
        }
        await checkStorageFolder(paths[kind])
      }
      const archives = previous?.archives ?? []
      if (archives.at(-1)?.root !== paths.archive) archives.push({ since: Date.now(), root: paths.archive })
      const next = layoutSchema.parse({ version: 1, root, overrides, archives })
      assert()
      await writeJsonAtomic(file, next, { durable: true })
    })
  }
}
