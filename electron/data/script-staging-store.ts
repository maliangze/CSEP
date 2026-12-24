import { createHash, randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, opendir, realpath, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { writeJsonAtomic } from './atomic-file'
import { pythonDirectory, pythonErrno, pythonFileIdentity } from './python-file-tree'
import { ScopePath, type TaskOwnerScope } from './scope-path'
import { WriteChain } from './write-chain'

const identity = z.string().regex(/^\d+:\d+:-?\d+$/u).max(100)
const ownerSchema = z.object({ version: z.literal(1), control: identity, parent: identity, root: identity }).strict()
const terminalId = /^([a-f0-9]{32})\.stopped\.json$/u
const maxRecordBytes = 512n
const writes = new WriteChain()

export interface ScriptStagingLease {
  readonly root: string
  assertActive?: () => void
  record: (parent: BigIntStats, root: BigIntStats) => Promise<ScriptStageRecoveryTarget>
  forget: () => Promise<void>
}

export interface ScriptStageStopBinding {
  readonly id: string
  readonly ownershipDigest: string
}

export interface ScriptStageRecoveryTarget extends ScriptStageStopBinding {
  readonly terminalFile: string
}

/** Verifies a trusted backend terminal receipt for this lease after host disconnect, not just process exit. */
export type VerifyScriptStageStop = (binding: ScriptStageStopBinding, evidence: unknown) => Promise<boolean>
export type DirectRecordWriter = (stage: string, file: BigIntStats) => Promise<string>

export class ScriptStagingStore {
  private readonly paths: ScopePath

  constructor(userDataDir: string) { this.paths = new ScopePath(resolve(userDataDir)) }

  /** Per-run staging is not part of the restart recovery inventory. */
  async allocateActiveRoot(scope: TaskOwnerScope): Promise<string> {
    const active = join(this.paths.scriptStagingScopeDir(scope), 'active')
    await pythonDirectory(active, true)
    return join(active, randomUUID().replaceAll('-', ''))
  }

  /** Crash journal only. The Windows broker independently serializes live full-local workers. */
  async acquireDirectLease(scope: TaskOwnerScope, root: string, encode?: DirectRecordWriter): Promise<() => Promise<void>> {
    const scopeDir = this.paths.scriptStagingScopeDir(scope)
    const directory = dirname(scopeDir)
    const id = basename(root)
    if (!/^[a-f0-9]{32}$/u.test(id) || root !== join(scopeDir, 'active', id)) throw new Error('Invalid direct script stage.')
    const parent = pythonFileIdentity(await pythonDirectory(directory))
    const file = join(directory, 'direct-pending-v1.json')
    let record: string
    const handle = await open(file, 'wx', 0o600)
    try {
      try {
        record = encode ? await encode(root, await handle.stat({ bigint: true })) : JSON.stringify({ version: 1, owner: digest(scopeDir), id })
        await handle.writeFile(record)
        await handle.sync()
      } catch (error) {
        // No broker has been called. Only undo our own exclusive creation, never a replacement.
        try {
          const created = await handle.stat({ bigint: true })
          if (parent === pythonFileIdentity(await pythonDirectory(directory)) && unchanged(created, await stat(file))) {
            await rm(file)
          }
        } catch { /* Leave ambiguous records for offline inspection. */ }
        throw error
      }
      const identity = pythonFileIdentity(await handle.stat({ bigint: true }))
      return async () => {
        if (parent !== pythonFileIdentity(await pythonDirectory(directory)) ||
            (await readStagingRecord(file)).digest !== digest(record) || identity !== pythonFileIdentity(await lstat(file, { bigint: true }))) {
          throw new Error('Direct script lease changed.')
        }
        await rm(file)
      }
    } finally { await handle.close() }
  }

  async allocate(scope: TaskOwnerScope): Promise<ScriptStagingLease> {
    const { stages, control } = this.locate(scope)
    const controlIdentity = pythonFileIdentity(await pythonDirectory(control, true))
    const parentIdentity = pythonFileIdentity(await pythonDirectory(stages, true))
    const id = randomUUID().replaceAll('-', '')
    const root = join(stages, id), file = join(control, `${id}.json`)
    let recorded = false
    return Object.freeze({ root,
      record: async (parent: BigIntStats, stage: BigIntStats) => {
        if (recorded || pythonFileIdentity(parent) !== parentIdentity ||
            pythonFileIdentity(await pythonDirectory(control)) !== controlIdentity ||
            pythonFileIdentity(await pythonDirectory(root)) !== pythonFileIdentity(stage) || await stat(file)) {
          throw new Error('Script staging ownership changed.')
        }
        const owner = { version: 1, control: controlIdentity, parent: parentIdentity, root: pythonFileIdentity(stage) }
        await writeJsonAtomic(file, owner, { backup: false, durable: true })
        recorded = true
        return Object.freeze({ id, ownershipDigest: digest(JSON.stringify(owner)), terminalFile: join(control, `${id}.stopped.json`) })
      },
      forget: async () => {
        if (recorded && pythonFileIdentity(await pythonDirectory(control)) === controlIdentity) await rm(file, { force: true })
      },
    })
  }

  /** Internal recovery examines only terminal records, never existing staging directories or task history. */
  async recover(scope: TaskOwnerScope, verify: VerifyScriptStageStop, assertCurrent: () => void): Promise<void> {
    const { directory, stages, control } = this.locate(scope)
    await writes.run(directory, async () => {
      assertCurrent()
      let controlIdentity: string
      try { controlIdentity = pythonFileIdentity(await pythonDirectory(control)) }
      catch (error) { if (pythonErrno(error, 'ENOENT')) return; throw error }
      assertCurrent()
      const entries = await opendir(control)
      for await (const entry of entries) {
        assertCurrent()
        const id = terminalId.exec(entry.name)?.[1]
        if (!id || !entry.isFile()) continue
        try {
          const terminal = join(control, entry.name), owner = join(control, `${id}.json`), root = join(stages, id)
          const ownership = await readStagingRecord(owner)
          const record = ownerSchema.parse(ownership.value)
          const evidence = await readStagingRecord(terminal)
          if (record.control !== controlIdentity || !await verify({ id, ownershipDigest: ownership.digest }, evidence.value)) continue
          assertCurrent()
          if ((await readStagingRecord(owner)).digest !== ownership.digest || (await readStagingRecord(terminal)).digest !== evidence.digest) continue
          if (record.control !== pythonFileIdentity(await pythonDirectory(control)) ||
              record.parent !== pythonFileIdentity(await pythonDirectory(stages)) ||
              record.root !== pythonFileIdentity(await pythonDirectory(root))) continue
          assertCurrent()
          await rm(root, { recursive: true, force: false })
          if (record.control !== pythonFileIdentity(await pythonDirectory(control))) continue
          assertCurrent()
          await rm(terminal)
          await rm(owner)
        } catch {
          // Missing or malformed evidence, a changed directory, or failed deletion must never authorize another target.
          assertCurrent()
        }
      }
    })
  }

  private locate(scope: TaskOwnerScope) {
    const directory = this.paths.scriptStagingScopeDir(scope)
    return { directory, stages: join(directory, 'stages'), control: join(directory, 'control') }
  }
}

const stat = (path: string): Promise<BigIntStats | undefined> => lstat(path, { bigint: true }).catch(error => {
  if (!pythonErrno(error, 'ENOENT')) throw error
  return undefined
})
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

function unchanged(a: BigIntStats, b: BigIntStats | undefined): boolean {
  return !!b?.isFile() && b.nlink === 1n && a.ino !== 0n && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && pythonFileIdentity(a) === pythonFileIdentity(b)
}

export async function readStagingRecord(file: string): Promise<{ value: unknown; digest: string; stat: BigIntStats }> {
  const before = await stat(file)
  if (!before || !unchanged(before, before) || before.size < 1n || before.size > maxRecordBytes ||
      await realpath(dirname(file)) !== dirname(file)) throw new Error('Invalid script staging record.')
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!unchanged(before, await handle.stat({ bigint: true }))) throw new Error('Script staging record changed.')
    const bytes = Buffer.alloc(Number(before.size))
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new Error('Script staging record changed.')
      offset += bytesRead
    }
    if (!unchanged(before, await handle.stat({ bigint: true })) || !unchanged(before, await stat(file))) {
      throw new Error('Script staging record changed.')
    }
    return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown,
      digest: digest(bytes), stat: before }
  } finally { await handle.close() }
}
