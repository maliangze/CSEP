import { lstat, readFile, readdir } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { z } from 'zod'
import { attachmentImportSessionSchema, attachmentRefSchema, attachmentViewSchema, type AttachmentView } from '../../src/shared/attachment-contracts'
import type { ScopePath, TaskOwnerScope } from './scope-path'
import { resolveUnlinkedChild, resolveUnlinkedDirectory } from './workspace-result-path'
import { backupPath, diagnoseJsonWithBackup, readJsonFile, writeJsonAtomic } from './atomic-file'
import { WriteChain } from './write-chain'

export const attachmentWrites = new WriteChain()

const snapshot = z.object({ attachments: z.array(attachmentRefSchema) })
const manifest = z.object({ snapshot: snapshot.optional(), snapshots: z.array(snapshot).optional(), items: z.array(attachmentViewSchema) })
const savedSnapshot = snapshot.extend({ snapshotId: z.string().min(1), inputDigest: z.string() })
export const savedManifest = manifest.extend({
  snapshot: savedSnapshot.optional(), snapshots: z.array(savedSnapshot).optional(),
  extractionTextById: z.record(z.string(), z.string()).optional(),
}).refine(value => {
  const history = value.snapshots ?? (value.snapshot ? [value.snapshot] : [])
  if (!history.length || (value.snapshot && JSON.stringify(history.at(-1)) !== JSON.stringify(value.snapshot))) return false
  const items = new Map(value.items.map(item => [item.attachmentId, item.sha256]))
  return history.every(entry => entry.attachments.every(ref => items.get(ref.attachmentId) === ref.sha256))
})

export type TaskManifest = z.infer<typeof savedManifest>

function historyRefs(data: TaskManifest) {
  return (data.snapshots ?? (data.snapshot ? [data.snapshot] : [])).flatMap(entry => entry.attachments)
}

// A backup can lag behind the last send. It is safe for historical reads, never
// as the starting point for overwriting an unreadable or missing primary.
export async function taskManifest(paths: ScopePath, scope: TaskOwnerScope, task: string, writing = false): Promise<TaskManifest | null> {
  const file = paths.attachmentTaskManifest(scope, task)
  try {
    const current = savedManifest.parse(JSON.parse(await readFile(file, 'utf8')))
    if (writing) {
      const prior = savedManifest.safeParse(await readJsonFile(backupPath(file)))
      if (prior.success) {
        const refs = new Map(historyRefs(current).map(ref => [ref.attachmentId, ref.sha256]))
        if (historyRefs(prior.data).some(ref => refs.get(ref.attachmentId) !== ref.sha256)) {
          throw new Error('ATTACHMENT_MANIFEST_INVALID')
        }
      }
    }
    return current
  } catch (error) {
    const result = await diagnoseJsonWithBackup(file, value => savedManifest.safeParse(value).data ?? null)
    if (result.state === 'missing' && (error as NodeJS.ErrnoException).code === 'ENOENT') return null
    if (!writing && result.state === 'found') return result.value
    throw new Error('ATTACHMENT_MANIFEST_INVALID')
  }
}
export type LegacyCopy = { task: string; path: string; size: number; hash: string }

const oldClaim = z.object({
  schemaVersion: z.literal(1), kind: z.literal('task'), status: z.literal('prepared'), ledgerRecovery: z.undefined().optional(),
  taskId: z.string(), sessionId: z.string(), snapshotId: z.string(), attachments: z.array(attachmentRefSchema),
})

// Older ledgers did not record a transaction. Only reconcile a lone first-send
// journal with its own session: an existing task or a second claim is ambiguous.
export async function interruptedClaims(paths: ScopePath, scope: TaskOwnerScope, tasks: Set<string>) {
  const root = await resolveUnlinkedDirectory(paths.attachmentJournalsRoot(scope)).catch(() => undefined)
  if (!root) return []
  const names = await readdir(root).catch(() => [])
  const files = new Set(names)
  const claims = []
  for (const name of names) {
    if (!name.endsWith('.json') || !name.includes('-snapshot-') || files.has(backupPath(name))) continue
    const task = name.slice(0, name.lastIndexOf('-snapshot-'))
    if (!tasks.has(task)) continue
    try {
      const file = await resolveUnlinkedChild(root, name, 'file')
      const claim = oldClaim.safeParse(JSON.parse(await readFile(file.path, 'utf8')))
      if (!claim.success) continue
      const { taskId, sessionId, snapshotId, attachments } = claim.data
      // The journal root has already been verified and may have expanded from an 8.3 alias.
      if (taskId !== task || basename(paths.attachmentJournalFile(scope, `${task}-${snapshotId}`)) !== name) continue
      if (names.some(other => other !== name && other.startsWith(`${task}-snapshot-`))) continue
      if (await taskManifest(paths, scope, task, true)) continue
      const dir = await resolveUnlinkedDirectory(paths.attachmentImportDir(scope, sessionId))
      const source = await resolveUnlinkedChild(dir, 'manifest.json', 'file')
      const session = attachmentImportSessionSchema.parse(JSON.parse(await readFile(source.path, 'utf8')))
      if (session.sessionId !== sessionId || session.status !== 'cancelled') continue
      if (attachments.every(ref => session.attachments.some(item => item.attachmentId === ref.attachmentId && item.sha256 === ref.sha256))) {
        claims.push({ task, attachments })
      }
    } catch { /* Uncertain ownership: preserve the bindings. */ }
  }
  return claims
}
export type LegacyInventory = { bytes: number; copies: LegacyCopy[] }

export function taskView(item: AttachmentView) {
  const view = { ...item }
  delete view.localReference
  return view
}

// Imports (including cancelled sessions and drafts) count towards quota only. They
// must never authorize a task read, eviction of another copy, or migration.
async function importBytes(paths: ScopePath, scope: TaskOwnerScope) {
  const root = await resolveUnlinkedDirectory(paths.attachmentImportsRoot(scope)).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!root) return 0
  let bytes = 0
  for (const session of await readdir(root, { withFileTypes: true })) {
    if (!session.isDirectory() || session.isSymbolicLink()) continue
    try {
      const dir = await resolveUnlinkedChild(root, session.name, 'directory')
      const items = await resolveUnlinkedChild(dir.path, 'items', 'directory')
      for (const entry of await readdir(items.path, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        const item = await resolveUnlinkedChild(items.path, entry.name, 'directory').catch(() => undefined)
        if (!item) continue
        const file = await resolveUnlinkedChild(item.path, 'source', 'file').catch(() => undefined)
        if (file?.stat.nlink === 1) bytes += file.stat.size
      }
    } catch { /* Empty or inaccessible sessions do not block the rest of the inventory. */ }
  }
  return bytes
}

// Discover only confirmed task snapshots. Never adopt arbitrary files from an items folder.
export async function scanLegacyAttachments(paths: ScopePath, scope: TaskOwnerScope): Promise<LegacyInventory> {
  const inventory: LegacyInventory = { bytes: await importBytes(paths, scope), copies: [] }
  const root = await resolveUnlinkedDirectory(paths.attachmentTasksRoot(scope)).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!root) return inventory
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const task = entry.name
    try {
      const dir = (await resolveUnlinkedChild(root, task, 'directory')).path
      const file = await resolveUnlinkedChild(dir, 'manifest.json', 'file')
      const data = manifest.parse(JSON.parse(await readFile(file.path, 'utf8')))
      const refs = new Map((data.snapshots ?? (data.snapshot ? [data.snapshot] : [])).flatMap(s => s.attachments.map(r => [r.attachmentId, r.sha256] as const)))
      for (const item of data.items) {
        if (refs.get(item.attachmentId) !== item.sha256) continue
        refs.delete(item.attachmentId)
        const path = paths.attachmentTaskBlob(scope, task, item.attachmentId)
        const info = await lstat(path).catch(() => undefined)
        if (!info?.isFile() || info.nlink !== 1 || info.size !== item.byteLength) continue
        if (!await resolveUnlinkedDirectory(dirname(path)).catch(() => undefined)) continue
        inventory.copies.push({ task, path, size: info.size, hash: item.sha256 })
        inventory.bytes += info.size
      }
    } catch { /* An unreadable old task must not disable unrelated attachments. */ }
  }
  return inventory
}

export async function confirmedTaskItem(paths: ScopePath, scope: TaskOwnerScope, task: string, id: string, hash: string, assert?: () => void) {
  const dir = await resolveUnlinkedDirectory(paths.attachmentTaskDir(scope, task))
  const read = async (name: string) => {
    const file = await resolveUnlinkedChild(dir, name, 'file')
    const raw = JSON.parse(await readFile(file.path, 'utf8')) as Record<string, unknown>
    return { file, raw, data: manifest.parse(raw) }
  }
  const { file, raw, data } = await read('manifest.json').catch(async error => {
    if (assert) throw error
    return read(backupPath('manifest.json'))
  })
  const snapshots = data.snapshots ?? (data.snapshot ? [data.snapshot] : [])
  if (!snapshots.some(s => s.attachments.some(r => r.attachmentId === id && r.sha256 === hash))) return
  const item = data.items.find(item => item.attachmentId === id && item.sha256 === hash)
  if (assert && item && data.items.some(view => view.localReference)) {
    assert()
    await writeJsonAtomic(file.path, { ...raw, items: data.items.map(taskView) }, { durable: true })
  }
  return item
}
