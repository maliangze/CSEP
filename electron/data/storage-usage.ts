import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { resolveTaskWorkspace, resolveUnlinkedChild, resolveUnlinkedDirectory } from './workspace-result-path'
import type { ResultArchiveStore } from './result-archive-store'
import type { TaskOwnerScope } from './scope-path'

const scratch = /^csep-(?:media|path-media|chain)-[a-zA-Z0-9]{6}$/
const marker = '.csep-scratch-owner'
const active = new Set<string>()
const started = Date.now()

async function identity(path: string) {
  const info = await lstat(path, { bigint: true })
  if (!info.ino || !info.isDirectory() || info.isSymbolicLink()) throw new Error('STORAGE_DIRECTORY_INVALID')
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`
}

function ownerTag(owner: TaskOwnerScope) {
  return createHash('sha256').update(JSON.stringify([owner.enterpriseId, owner.memberId])).digest('hex').slice(0, 24)
}

export async function registerScratch(path: string, owner?: TaskOwnerScope | null) {
  if (!owner) return
  active.add(path)
  try { await writeFile(join(path, marker), `${ownerTag(owner)}:${await identity(path)}`, { flag: 'wx', mode: 0o600 }) }
  catch { /* Unmarked scratch must never be selected for manual cleanup. */ }
}

export async function releaseScratch(path: string, removeMarker = false) {
  active.delete(path)
  if (removeMarker) await unlink(join(path, marker)).catch(() => undefined)
}

async function bytes(canonicalRoot: string, assert: () => void, scratchOnly = false) {
  let total = 0
  const stack = [canonicalRoot]
  while (stack.length) {
    assert()
    const directory = stack.pop()!
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || (scratchOnly && entry.name === marker)) continue
      if (entry.isDirectory()) stack.push((await resolveUnlinkedChild(directory, entry.name, 'directory')).path)
      if (entry.isFile()) total += (await resolveUnlinkedChild(directory, entry.name, 'file')).stat.size
    }
  }
  return total
}

export async function scratchUsage(owner: TaskOwnerScope, path: string, assert: () => void, clean = false) {
  let total = 0
  const root = await resolveUnlinkedDirectory(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!root) return 0
  for (const name of await readdir(root)) {
    if (!scratch.test(name)) continue
    const dir = (await resolveUnlinkedChild(root, name, 'directory').catch(() => undefined))?.path
    if (!dir) continue
    const tag = await resolveUnlinkedChild(dir, marker, 'file').catch(() => undefined)
    if (!tag || tag.stat.size > 128 || tag.stat.nlink !== 1) continue
    const id = await readFile(tag.path, 'utf8')
    if (id !== `${ownerTag(owner)}:${await identity(dir)}`) continue
    if (clean && (active.has(dir) || tag.stat.mtimeMs >= started)) continue
    const size = await bytes(dir, assert, true)
    if (clean) {
      if (active.has(dir) || id !== `${ownerTag(owner)}:${await identity(dir)}`) continue
      assert()
      await rm(dir, { recursive: true })
    }
    total += size
  }
  return total
}

export async function taskUsage(scope: TaskOwnerScope, tasks: { id: string; workDir: string | null }[],
  archive: ResultArchiveStore, profile: string, assert: () => void) {
  let workspace = 0, generated = 0
  const incomplete = { workspace: 0, archive: 0 }
  const saved = new Set<string>()
  for (const task of tasks) {
    assert()
    // Never walk an explicitly shared project or a whole drive.
    if (task.workDir && isAbsolute(task.workDir) && basename(task.workDir) === task.id) {
      try { workspace += await bytes(await resolveTaskWorkspace(task.workDir, profile), assert) } catch {
        assert()
        incomplete.workspace++
      }
    }
    try {
      const result = await archive.savedFiles(scope, task.id)
      if (result.incomplete) incomplete.archive++
      for (const { path: file, size } of result.files) {
        if (saved.has(file)) continue
        generated += size
        saved.add(file)
      }
    } catch {
      assert()
      incomplete.archive++
    }
  }
  return { usage: { workspace, archive: generated }, incomplete }
}
