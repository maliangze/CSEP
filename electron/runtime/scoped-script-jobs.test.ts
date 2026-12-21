import * as assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { TaskManager } from './task-manager'
import { ScopedScriptJobs } from './scoped-script-jobs'
import { scriptJobDeferred } from './script-job-manager'

it('revokes captured controls on identity change and restores only the old scope record', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'csep-scoped-jobs-'))
  const tasks = new TaskManager(root)
  await tasks.initialize()
  await tasks.setCurrentUser('member', 'company-a')
  const jobs = new ScopedScriptJobs(root, tasks)
  jobs.enable()
  t.after(async () => {
    await jobs.stopAll()
    const target = await realpath(root)
    assert.equal(target, root)
    await rm(target, { recursive: true, force: true })
  })
  const old = await jobs.forWork('work')
  const ready = scriptJobDeferred<void>()
  const result = await old.submit({ callId: 'call', runId: 'run', purpose: 'Simulated report', engine: 'python', background: true,
    assertEligible() {}, async run({ started, signal }) {
      started()
      ready.resolve()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      return { status: 'cancelled', exitCode: null, truncated: false, stdout: 'private value', stderr: '' }
    } })
  await ready.promise
  await tasks.setCurrentUser('member', 'company-b')
  assert.throws(() => old.get(result.job.jobId))
  assert.deepEqual(await jobs.view(), [])
  const foreign = await jobs.forWork('work')
  assert.equal(foreign.cancel(result.job.jobId), false)
  await jobs.stopAll()
  await tasks.setCurrentUser('member', 'company-a')
  const restarted = new ScopedScriptJobs(root, tasks)
  restarted.enable()
  const [record] = await restarted.view()
  assert.equal(record.jobId, result.job.jobId)
  assert.equal(record.state, 'cancelled')
  const restored = await restarted.forWork('work')
  assert.equal(restored.get(record.jobId)?.execution?.stdout, '')
  const duplicate = await restored.submit({ callId: 'call', runId: 'run', purpose: 'Same call', engine: 'python',
    assertEligible() {}, async run() { assert.fail('must not replay a restored call') } })
  assert.equal(duplicate.job.jobId, record.jobId)
  assert.throws(() => old.list())
})
