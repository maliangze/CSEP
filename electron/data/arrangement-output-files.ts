import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { basename, isAbsolute, relative, sep } from 'node:path'
import type { ArrangementOutputFile, ClientTask, TaskReadView } from '../../src/shared/types'
import { isSafeDeliveryPath } from '../domain/arrangement-plan'
import type { TaskOwnerScope } from './scope-path'
import { resolveTaskWorkspace, resolveUnlinkedChild, resolveWorkspaceResult } from './workspace-result-path'

const MAX_ENTRIES = 2_000
const MAX_DEPTH = 12
const temporaryName = /(?:\.tmp|\.temp|\.part|\.partial|\.crdownload|~)$/i

function isOutputPath(path: string): boolean {
  return isSafeDeliveryPath(path) && !path.split(/[\\/]/).some(name => name.startsWith('.') || temporaryName.test(name))
}

export function arrangementOutputVersion(stat: { size: number; ino: number; mtimeMs: number; ctimeMs: number }): string {
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
}

/** Only a per-occurrence workspace can be enumerated; a shared workspace may contain unrelated files. */
async function scheduledFiles(task: ClientTask, workspace: string, profile?: string): Promise<string[]> {
  const occurrenceId = task.scheduledOrigin?.occurrenceId
  if (!occurrenceId || basename(workspace) !== `scheduled-${occurrenceId}`) return []
  const canonicalWorkspace = await resolveTaskWorkspace(workspace, profile).catch(() => null)
  if (!canonicalWorkspace) return []
  const root = canonicalWorkspace
  const files: string[] = []
  let remaining = MAX_ENTRIES
  async function visit(directory: string, depth: number): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (remaining-- <= 0) return
      if (!isOutputPath(entry.name)) continue
      if (!entry.isFile() && !(entry.isDirectory() && depth < MAX_DEPTH)) continue
      const child = await resolveUnlinkedChild(directory, entry.name, entry.isFile() ? 'file' : 'directory').catch(() => null)
      if (!child) continue
      if (entry.isDirectory()) await visit(child.path, depth + 1)
      else files.push(relative(root, child.path))
    }
  }
  await visit(root, 0)
  return files
}

export async function listArrangementOutputFiles(task: ClientTask, profile?: string): Promise<ArrangementOutputFile[]> {
  const workspace = task.workDir
  if (!workspace || !isAbsolute(workspace)) return []
  const candidates = new Set([...task.files.filter(Boolean), ...await scheduledFiles(task, workspace, profile)])
  const files = new Map<string, ArrangementOutputFile>()
  for (const candidate of candidates) {
    const source = await resolveWorkspaceResult(workspace, candidate).catch(() => null)
    if (!source || source.stat.nlink !== 1) continue
    const path = relative(source.root, source.path).split(sep).join('/')
    if (!isOutputPath(path)) continue
    const id = 'output-' + createHash('sha256').update(path).digest('hex')
    files.set(id, { id, path, version: arrangementOutputVersion(source.stat) })
  }
  return [...files.values()]
}

export async function resolveArrangementOutput(scope: TaskOwnerScope, task: TaskReadView, id: string, profile: string) {
  if (!/^output-[a-f0-9]{64}$/.test(id) || !task.workDir || task.ownerId !== scope.memberId || task.ownerEnterpriseId !== scope.enterpriseId ||
    task.workType.state !== 'resolved' || task.workType.kind !== 'arrangement') return null
  const file = (await listArrangementOutputFiles(task, profile)).find(file => file.id === id)
  if (!file) return null
  const source = await resolveWorkspaceResult(task.workDir, file.path)
  return source.stat.nlink === 1 ? source : null
}
