import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { lstat, opendir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { checkPrivate, identity, macDirectJournalDirectory, writeExclusive } from './mac-direct-account'
import { inspectPythonFile, pythonDirectory, pythonErrno, pythonFileIdentity, pythonSameFile } from './python-file-tree'

export const maxMacProfiles = 8
const limit = 8192
const invalid = () => new Error('Invalid macOS direct profile registry.')
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const record = z.object({ version: z.literal(1), path: z.string(), binding: z.string() }).strict()

async function registry(account: string, create = false) {
  const parent = await pythonDirectory(account, create)
  checkPrivate(parent)
  const path = join(account, 'profiles-v1')
  const stat = await pythonDirectory(path, create)
  checkPrivate(stat)
  return { path, stat }
}

function encode(path: string, root: BigIntStats, folder: BigIntStats, file: BigIntStats): string {
  checkPrivate(file)
  const binding = digest(JSON.stringify([path, identity(root), identity(folder), identity(file)]))
  const text = JSON.stringify({ version: 1, path, binding })
  if (Buffer.byteLength(text) > limit) throw invalid()
  return text
}

async function readEntry(file: string, folder: BigIntStats, expected?: string) {
  const { info, bytes } = await inspectPythonFile(file, limit)
  checkPrivate(info)
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const { path } = record.parse(JSON.parse(text))
  if (resolve(path) !== path || dirname(path) === path || (expected !== undefined && path !== expected) ||
      file !== join(dirname(file), digest(path) + '.json')) throw invalid()
  const root = await pythonDirectory(path)
  if (text !== encode(path, root, folder, info) || !pythonSameFile(info, await lstat(file, { bigint: true }))) throw invalid()
  return { path, identity: pythonFileIdentity(root), proof: digest(text) }
}

/** Only the host's canonical Electron profile is registered. Never overwrite a stale binding. */
export async function registerMacProfile(path: string, account = macDirectJournalDirectory()): Promise<void> {
  try {
    if (dirname(path) === path) throw invalid()
    const root = await pythonDirectory(path)
    const folder = await registry(account, true)
    const file = join(folder.path, digest(path) + '.json')
    try { await writeExclusive(file, info => encode(path, root, folder.stat, info)) }
    catch (error) { if (!pythonErrno(error, 'EEXIST')) throw error }
    const entry = await readEntry(file, folder.stat, path)
    if (entry.identity !== pythonFileIdentity(root) || !pythonSameFile(folder.stat, (await registry(account)).stat)) throw invalid()
  } catch { throw invalid() }
}

/** Pin the entire inventory for one grant. Even a new, unrelated profile requires fresh admission. */
export async function readMacProfiles(account: string, current: string, signal?: AbortSignal) {
  try {
    signal?.throwIfAborted()
    const folder = await registry(account)
    const entries = []
    for await (const entry of await opendir(folder.path)) {
      signal?.throwIfAborted()
      if (entries.length >= maxMacProfiles || !entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) throw invalid()
      entries.push(await readEntry(join(folder.path, entry.name), folder.stat))
    }
    const after = (await registry(account)).stat
    if (!pythonSameFile(folder.stat, after) || folder.stat.ctimeNs !== after.ctimeNs ||
        new Set(entries.map(item => item.identity)).size !== entries.length) throw invalid()
    const own = entries.find(item => item.path === current)
    if (!own) throw invalid()
    signal?.throwIfAborted()
    const proof = digest(JSON.stringify([pythonFileIdentity(after), entries.map(item => item.proof).sort()]))
    const profiles = [own, ...entries.filter(item => item !== own)].map(({ path, identity }) => Object.freeze({ path, identity }))
    return Object.freeze({ proof, profiles: Object.freeze(profiles) })
  } catch {
    signal?.throwIfAborted()
    throw invalid()
  }
}
