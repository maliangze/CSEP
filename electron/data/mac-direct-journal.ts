import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { lstat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import { pythonDirectory, pythonErrno, pythonSameFile } from './python-file-tree'
import { readStagingRecord } from './script-staging-store'
import { checkPrivate, identity, writeExclusive } from './mac-direct-account'
export { macDirectJournalDirectory } from './mac-direct-account'

const invalid = () => new Error('Missing, unsafe or changed macOS direct script journal.')
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const bootId = z.string().uuid().refine(value => !/^0{8}-0{4}-0{4}-0{4}-0{12}$/u.test(value)).transform(value => value.toLowerCase())
const schema = z.object({ version: z.literal(1), id: z.string().regex(/^[a-f0-9]{32}$/u), scope: digest,
  boot: bootId, binding: digest }).strict()
type RecordData = z.infer<typeof schema>

async function encodeLocal(root: string, file: BigIntStats, boot: string): Promise<string> {
  const member = dirname(dirname(root)), directory = dirname(member), data = dirname(dirname(directory))
  const fields = schema.omit({ binding: true }).parse({ version: 1, id: basename(root), scope: basename(member), boot })
  if (root !== join(data, 'script-staging', 'v1', fields.scope, 'active', fields.id)) throw invalid()
  checkPrivate(file)
  const parents = await Promise.all([data, directory, member, dirname(root), root].map(path => pythonDirectory(path)))
  return JSON.stringify({ ...fields, binding: hash(JSON.stringify([root, fields.boot, identity(file), ...parents.map(identity)])) })
}

async function localEvidence(data: string) {
  const directory = join(data, 'script-staging', 'v1'), file = join(directory, 'direct-pending-v1.json')
  const local = await readStagingRecord(file)
  const record = schema.parse(local.value)
  const root = join(directory, record.scope, 'active', record.id)
  const content = await encodeLocal(root, local.stat, record.boot)
  if (local.digest !== hash(content)) throw invalid()
  return { root, file, record, binding: local.digest }
}

/** One account-wide fence across all app profiles. No age/PID-based takeover. */
export class MacDirectJournal {
  private readonly pending: string

  constructor(readonly directory: string, private readonly bootSession: () => Promise<string>) {
    this.pending = join(directory, 'pending.json')
  }

  readonly encodeLocal = async (root: string, file: BigIntStats): Promise<string> =>
    encodeLocal(root, file, await this.bootSession())

  private async inspect(data: string, expected?: string) {
    const parent = await pythonDirectory(this.directory)
    checkPrivate(parent)
    const shared = await readStagingRecord(this.pending)
    checkPrivate(shared.stat)
    const record = schema.parse(shared.value)
    const text = JSON.stringify(record)
    if (shared.digest !== hash(text) || (expected !== undefined && text !== expected)) throw invalid()
    const local = await localEvidence(data)
    if (record.id !== local.record.id || record.scope !== local.record.scope || record.boot !== local.record.boot ||
        record.binding !== binding(record, parent, shared.stat, local.binding)) throw invalid()
    const current = await readStagingRecord(this.pending)
    if (shared.digest !== current.digest || !pythonSameFile(shared.stat, current.stat) ||
        !pythonSameFile(parent, await pythonDirectory(this.directory))) throw invalid()
    return { record, text, local }
  }

  async acquire(data: string, stage: string): Promise<{ verify(): Promise<void>; release(): Promise<void> }> {
    const id = basename(stage), scope = basename(dirname(dirname(stage)))
    const boot = bootId.parse(await this.bootSession())
    const fields = schema.omit({ binding: true }).parse({ version: 1, id, scope, boot })
    const local = await localEvidence(data)
    if (local.root !== stage || local.record.boot !== boot) throw invalid()
    const parent = await pythonDirectory(this.directory, true)
    checkPrivate(parent)
    const text = await writeExclusive(this.pending, info => JSON.stringify({ ...fields,
      binding: binding(fields, parent, info, local.binding) }))
    const verify = async () => { await this.inspect(data, text) }
    return { verify, release: async () => { await verify(); await unlink(this.pending) } }
  }

  async review(data: string, reviewedRun?: string) {
    const current = bootId.parse(await this.bootSession())
    const sharedExists = async () => lstat(this.pending).then(() => true, error => {
      if (!pythonErrno(error, 'ENOENT')) throw error
      return false
    })
    // A crash between the profile and account writes (or unlinks) leaves only the profile record.
    if (!await sharedExists()) {
      const local = await localEvidence(data)
      const run = local.record.id, priorBoot = current !== local.record.boot
      if (reviewedRun === undefined) return { run, priorBoot, action: 'inspect-only', profileOnly: true }
      if (!priorBoot || run !== reviewedRun) throw invalid()
      const archive = join(dirname(local.file), `direct-reviewed-${run}.json`)
      await writeExclusive(archive, () => JSON.stringify(local.record))
      if ((await readStagingRecord(archive)).digest !== local.binding || (await localEvidence(data)).binding !== local.binding ||
          await sharedExists()) throw invalid()
      await unlink(local.file)
      return { run, action: 'archived', outcome: 'unknown', profileOnly: true }
    }
    const { record, text, local } = await this.inspect(data)
    const run = record.id, priorBoot = current !== record.boot
    if (reviewedRun === undefined) return { run, priorBoot, action: 'inspect-only' }
    if (!priorBoot || reviewedRun !== run) throw new Error('Restart macOS and confirm the matching run before archiving.')
    // Exclusive creation also arbitrates concurrent reviewers. Never overwrite an earlier review.
    const archive = join(this.directory, `reviewed-${run}.json`)
    // Both records share version, run, scope and boot. Store those once within the staging record limit.
    const saved = await writeExclusive(archive, () => JSON.stringify({ ...record, localBinding: local.record.binding }))
    if ((await readStagingRecord(archive)).digest !== hash(saved)) throw invalid()
    await this.inspect(data, text)
    await unlink(this.pending)
    if ((await localEvidence(data)).binding !== local.binding) throw invalid()
    await unlink(local.file)
    return { run, action: 'archived', outcome: 'unknown' }
  }
}

function binding(record: Omit<RecordData, 'binding'>, parent: BigIntStats, file: BigIntStats, local: string): string {
  return hash(JSON.stringify([record.boot, record.scope, record.id, identity(parent), identity(file), local]))
}
