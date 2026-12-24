import { lstat, opendir } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import { AttachmentPool } from './attachment-pool'
import { backupPath } from './atomic-file'
import { maxMacProfiles } from './mac-direct-profiles'
import { inspectPythonFile, pythonDirectory, pythonErrno, pythonFileIdentity, pythonPathKey, pythonSameFile } from './python-file-tree'
import { archiveStorageRoots } from './result-archive-store'
import { encodeTaskScopeSegment, ScopePath } from './scope-path'
import { StorageLayout } from './storage-layout'

export interface MacStorageProfile { readonly path: string; readonly identity: string }
const invalid = () => new Error('Invalid macOS direct file scope.')
const settings = z.object({ version: z.literal(1), path: z.string().nullable() }).strict()

function inside(parent: string, child: string): boolean {
  return parent === child || child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

// Read only routing metadata, never task manifests or attachment payloads. A budget is shared
// by every profile in one sample. An incomplete sample cannot authorize direct access.
export async function verifyMacStorage(profiles: readonly MacStorageProfile[], files: string, excluded: readonly string[], signal?: AbortSignal): Promise<void> {
  const key = pythonPathKey(files)
  const protect = (path: string) => {
    if (!isAbsolute(path) || resolve(path) !== path || path.includes('\0')) throw invalid()
    const other = pythonPathKey(path)
    if (inside(key, other) || inside(other, key)) throw invalid()
  }
  let entries = 128, remaining = 4 * 1024 * 1024
  const optional = async (path: string) => {
    signal?.throwIfAborted()
    return lstat(path, { bigint: true }).catch(error => {
      if (!pythonErrno(error, 'ENOENT')) throw error
    })
  }
  const directory = async (path: string) => {
    const stat = await optional(path)
    if (!stat) return false
    if (!pythonSameFile(stat, await pythonDirectory(path))) throw invalid()
    return true
  }
  const read = async (path: string, visit: (text: string) => void) => {
    for (const file of [path, backupPath(path)]) {
      const before = await optional(file)
      if (!before) continue
      const { info, bytes } = await inspectPythonFile(file, remaining)
      remaining -= bytes.length
      signal?.throwIfAborted()
      if (!pythonSameFile(before, info) || !pythonSameFile(info, await lstat(file, { bigint: true }))) throw invalid()
      visit(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    }
  }
  async function* scopes(path: string) {
    const before = await pythonDirectory(path)
    for await (const entry of await opendir(path)) {
      signal?.throwIfAborted()
      if (--entries < 0) throw invalid()
      if (entry.isFile() && entry.name === '.DS_Store') continue
      const id = Buffer.from(entry.name, 'base64url').toString('utf8')
      if (!entry.isDirectory() || encodeTaskScopeSegment(id, 'storage') !== entry.name) throw invalid()
      yield id
    }
    const after = await pythonDirectory(path)
    if (!pythonSameFile(before, after) || before.ctimeNs !== after.ctimeNs) throw invalid()
  }
  try {
    if (!profiles.length || profiles.length > maxMacProfiles) throw invalid()
    excluded.forEach(protect)
    for (const { path, identity } of profiles) {
      signal?.throwIfAborted()
      protect(path)
      if (pythonFileIdentity(await pythonDirectory(path)) !== identity) throw invalid()
      for (const name of ['workspace', 'local-media']) {
        const folder = join(path, name)
        if (await directory(folder)) await read(join(folder, 'settings.json'), text => {
          const { path } = settings.parse(JSON.parse(text))
          if (path !== null) protect(path)
        })
      }
      const paths = new ScopePath(path), layout = new StorageLayout(paths), pool = new AttachmentPool(paths)
      const root = paths.dataRoot()
      if (await directory(dirname(root)) && await directory(root)) {
        for await (const enterpriseId of scopes(root)) {
          const enterprise = join(root, encodeTaskScopeSegment(enterpriseId, 'enterpriseId'))
          for await (const memberId of scopes(enterprise)) {
            const scope = { enterpriseId, memberId }, member = paths.ownerRoot(scope)
            const before = await pythonDirectory(member)
            await read(join(member, 'storage-layout.json'), text => {
              const current = layout.parse(scope, text)
              protect(current.root)
              Object.values(current.paths).forEach(protect)
              for (const item of current.archives) protect(item.root)
            })
            await read(join(member, 'result-archive.json'), text => archiveStorageRoots(text).forEach(protect))
            const attachments = join(member, 'attachment-storage')
            if (await directory(attachments)) await read(join(attachments, 'index.json'), text => pool.storageRoots(scope, text).forEach(protect))
            if (!pythonSameFile(before, await pythonDirectory(member))) throw invalid()
          }
        }
      }
      if (pythonFileIdentity(await pythonDirectory(path)) !== identity) throw invalid()
    }
    signal?.throwIfAborted()
  } catch {
    signal?.throwIfAborted()
    throw invalid()
  }
}
