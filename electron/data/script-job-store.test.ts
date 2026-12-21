import * as assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { ScopePath } from './scope-path'
import { ScriptJobStore, type ScriptJobRecord } from './script-job-store'

const scope = { enterpriseId: 'tenant-a', memberId: 'member-a' }
const other = { ...scope, enterpriseId: 'tenant-b' }
function job(patch: Partial<ScriptJobRecord> = {}): ScriptJobRecord {
  const jobId = randomUUID()
  return { jobId, callKey: jobId.replaceAll('-', '').repeat(2), taskId: 'task', runId: 'run', purpose: 'Report', state: 'queued',
    engine: 'python', background: true, timeoutMs: 1_800_000, createdAt: 1, version: 1, ...patch }
}

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'csep-job-store-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return { home, store: new ScriptJobStore(home), index: new ScopePath(home).scriptJobIndexFile(scope) }
}

it('recovers queued work as interrupted and running work as unknown without replaying or changing another scope', async t => {
  const { store, home } = await fixture(t)
  const queued = job(), running = job({ state: 'running', startedAt: 2, version: 3 })
  const finished = job({ state: 'finished', startedAt: 2, endedAt: 3, version: 5 })
  await Promise.all([queued, running, finished].map(row => store.put(scope, row)))
  const reopened = new ScriptJobStore(home)
  assert.deepEqual(await reopened.recover(other), [])
  const recovered = await reopened.recover(scope)
  assert.deepEqual(Object.fromEntries(recovered.map(row => [row.jobId, [row.state, row.version]])), {
    [queued.jobId]: ['interrupted', 2], [running.jobId]: ['unknown', 4], [finished.jobId]: ['finished', 5],
  })
  assert.deepEqual(new Map((await reopened.recover(scope)).map(row => [row.jobId, row])), new Map(recovered.map(row => [row.jobId, row])))
})

it('rejects owner changes, keeps the latest version, and leaves no normal short-script history', async t => {
  const { store, index } = await fixture(t)
  const first = job({ background: false, state: 'running', version: 3 })
  await store.put(scope, first)
  await store.put(scope, { ...first, state: 'queued', version: 1 })
  await assert.rejects(store.put(scope, { ...first, taskId: 'other', version: 4 }), /ownership/)
  const recorded = JSON.parse(await readFile(index, 'utf8'))
  assert.equal(recorded.jobs[0].state, 'running')
  await store.put(scope, { ...first, state: 'finished', version: 4, endedAt: 10 })
  assert.deepEqual(await store.recover(scope), [])
})

it('does not treat a corrupted index as empty or overwrite recovery evidence', async t => {
  const { store, index } = await fixture(t)
  await store.put(scope, job())
  await writeFile(index, 'invalid')
  await assert.rejects(store.recover(scope))
  await assert.rejects(store.put(scope, job()))
  assert.equal(await readFile(index, 'utf8'), 'invalid')
})
