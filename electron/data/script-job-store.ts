import { dirname, resolve } from 'node:path'
import { lstat, readFile } from 'node:fs/promises'
import { z } from 'zod'
import { writeJsonAtomic } from './atomic-file'
import { assertSafeId, ScopePath, type TaskOwnerScope } from './scope-path'
import { WriteChain } from './write-chain'
import { pythonDirectory, pythonErrno } from './python-file-tree'

const time = z.number().int().nonnegative()
const entry = z.strictObject({
  jobId: z.uuid(), taskId: z.string().min(1).max(128), runId: z.string().min(1).max(128),
  callKey: z.string().regex(/^[0-9a-f]{64}$/u), engine: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u),
  purpose: z.string().max(254), background: z.boolean(),
  state: z.enum(['queued', 'starting', 'running', 'cancelling', 'finished', 'failed', 'timed-out', 'cancelled', 'interrupted', 'unknown']),
  timeoutMs: z.number().int().min(1).max(7_200_000),
  createdAt: time, startedAt: time.optional(), handedOffAt: time.optional(), endedAt: time.optional(), version: z.number().int().positive(),
  execution: z.strictObject({ status: z.enum(['finished', 'timed-out', 'cancelled']),
    exitCode: z.number().int().nullable(), truncated: z.boolean() }).optional(),
  delivery: z.strictObject({ status: z.enum(['not_requested', 'saved', 'partial', 'failed']), receipt: z.string().regex(/^[0-9a-f]{64}$/u).optional() }).optional(),
  continuation: z.enum(['pending', 'processing', 'done', 'needs-review', 'cancelled']).optional(),
})
const index = z.strictObject({ version: z.literal(1), jobs: z.array(entry).max(1024) })
export type ScriptJobRecord = z.infer<typeof entry>
const writes = new WriteChain()
const historyLimit = 128
const holdsResources = (job: ScriptJobRecord) => job.endedAt === undefined || job.state === 'unknown' || job.continuation === 'pending' || job.continuation === 'processing'

export class ScriptJobStore {
  private readonly paths: ScopePath

  constructor(userDataDir: string) { this.paths = new ScopePath(resolve(userDataDir)) }

  put(scope: TaskOwnerScope, record: ScriptJobRecord): Promise<void> {
    const job = entry.parse(record)
    assertSafeId(job.taskId, 'taskId')
    assertSafeId(job.runId, 'runId')
    const file = this.paths.scriptJobIndexFile(scope)
    return writes.run(file, async () => {
      const jobs = await this.read(file)
      const prior = jobs.find(item => item.jobId === job.jobId)
      if (prior && (prior.taskId !== job.taskId || prior.runId !== job.runId || prior.callKey !== job.callKey)) {
        throw new Error('Script job ownership does not match.')
      }
      if (prior && prior.version >= job.version) return
      const remaining = jobs.filter(item => item.jobId !== job.jobId)
      if (job.endedAt === undefined || job.background || job.state === 'unknown') remaining.push(job)
      await this.write(file, remaining)
    })
  }

  /** No process identifications or execution inputs are restored. */
  recover(scope: TaskOwnerScope): Promise<ScriptJobRecord[]> {
    const file = this.paths.scriptJobIndexFile(scope)
    return writes.run(file, async () => {
      const jobs = await this.read(file)
      const now = Date.now()
      const recovered = jobs.map((job): ScriptJobRecord => job.endedAt !== undefined
        ? job.continuation === 'pending' || job.continuation === 'processing' ? { ...job, continuation: 'needs-review', version: job.version + 1 } : job : {
        ...job, state: job.state === 'queued' ? 'interrupted' : 'unknown', endedAt: now, version: job.version + 1,
      })
      if (recovered.some((job, i) => job !== jobs[i])) await this.write(file, recovered)
      return recovered
    })
  }

  private async read(file: string): Promise<ScriptJobRecord[]> {
    try {
      await pythonDirectory(dirname(file))
      const stat = await lstat(file)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error('Invalid script job index.')
    } catch (error) {
      if (pythonErrno(error, 'ENOENT')) return []
      throw error
    }
    const { jobs } = index.parse(JSON.parse(await readFile(file, 'utf8')) as unknown)
    for (const job of jobs) {
      assertSafeId(job.taskId, 'taskId')
      assertSafeId(job.runId, 'runId')
    }
    if (new Set(jobs.map(job => job.jobId)).size !== jobs.length ||
        new Set(jobs.map(job => job.callKey)).size !== jobs.length) throw new Error('Duplicate script job record.')
    return jobs
  }

  private async write(file: string, jobs: ScriptJobRecord[]): Promise<void> {
    const active = jobs.filter(holdsResources)
    const history = jobs.filter(job => !holdsResources(job)).sort((a, b) => b.endedAt! - a.endedAt!).slice(0, historyLimit)
    await pythonDirectory(dirname(file), true)
    await writeJsonAtomic(file, index.parse({ version: 1, jobs: [...active, ...history] }), { backup: false, durable: true })
  }
}
