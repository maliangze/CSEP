import * as assert from 'node:assert/strict'
import { it } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { scriptJobDeferred, ScriptJobManager, type ScriptJobSnapshot } from './script-job-manager'
import type { ScriptExecutionResult } from './script-execution'

const owner = { scopeKey: 'user-a', taskId: 'task-a' }
const ok = { status: 'finished', exitCode: 0, stdout: 'once', stderr: '', truncated: false } as const
const cancelled = { ...ok, status: 'cancelled', exitCode: 122 } as const
const request = { ...owner, runId: 'turn-1', callId: 'call-1', engine: 'python', purpose: 'test', assertEligible() {} }

it('returns a short execution directly and deduplicates its tool call', async () => {
  const manager = new ScriptJobManager()
  let starts = 0
  const submit = () => manager.submit({ ...request, run: async ({ started }) => { starts++; started(); return ok } })
  assert.equal(submit(), submit())
  assert.equal((await submit()).type, 'terminal')
  assert.equal(starts, 1)
  assert.deepEqual(manager.list(owner), [])
})

it('automatically promotes the same running job while retaining its original deadline', async () => {
  const manager = new ScriptJobManager({ frontWaitMs: 5 })
  const turn = new AbortController()
  const completion = scriptJobDeferred<ScriptExecutionResult>()
  let starts = 0
  let runnerSignal: AbortSignal | undefined
  const receipt = await manager.submit({ ...request, timeoutMs: 3_000, turnSignal: turn.signal,
    run: async ({ started, signal, timeoutMs }) => {
      starts++; started(); runnerSignal = signal
      assert.equal(timeoutMs, 3_000)
      return completion.promise
    } })
  assert.equal(receipt.type, 'background')
  turn.abort()
  assert.equal(runnerSignal?.aborted, false)
  assert.equal(manager.promote(owner, receipt.job.jobId), false)
  assert.equal(manager.get({ ...owner, scopeKey: 'user-b' }, receipt.job.jobId), undefined)
  completion.resolve(ok)
  await setImmediate()
  assert.equal(manager.get(owner, receipt.job.jobId)?.state, 'finished')
  assert.equal(starts, 1)
})

it('does not move a script to the background when its total deadline comes first', async () => {
  const manager = new ScriptJobManager({ frontWaitMs: 10 })
  const timed = { ...ok, status: 'timed-out', exitCode: 124 } as const
  const result = await manager.submit({ ...request, timeoutMs: 10, run: async ({ started }) => { started(); return timed } })
  assert.equal(result.type, 'terminal')
  assert.equal(result.job.state, 'timed-out')
  for (const bad of [0, 0.5, Number.NaN, 7_200_001]) {
    assert.throws(() => manager.submit({ ...request, timeoutMs: bad, run: async () => assert.fail('started') }))
  }
})

it('shares a per-work limit across engines, and claims cancellation only after acknowledgement', async () => {
  const updates: ScriptJobSnapshot[] = []
  const manager = new ScriptJobManager({ onChange: update => updates.push(update) })
  const gates = [0, 1, 2].map(() => scriptJobDeferred<ScriptExecutionResult>())
  const starts: number[] = []
  const receipts = await Promise.all(gates.map((gate, index) => manager.submit({ ...request, callId: `call-${index}`,
    engine: index === 1 ? 'powershell' : 'python', background: true,
    run: async ({ started }) => { starts.push(index); started(); return gate.promise } })))
  const first = receipts[0]!.job.jobId
  const last = receipts[2]!.job.jobId
  assert.deepEqual(starts, [0, 1])
  assert.equal(manager.cancel({ ...owner, taskId: 'other' }, first), false)
  assert.equal(manager.get(owner, last)?.state, 'queued')
  assert.equal(manager.cancel(owner, first), true)
  assert.equal(manager.get(owner, first)?.state, 'cancelling')
  gates[0]!.resolve(cancelled)
  await setImmediate()
  assert.deepEqual(starts, [0, 1, 2])
  assert.equal(manager.get(owner, first)?.state, 'cancelled')
  gates[1]!.resolve(ok)
  gates[2]!.resolve(ok)
  await setImmediate()
  assert.equal(updates.filter(job => job.jobId === first && job.endedAt !== undefined).length, 1)
})

it('keeps uncertain reaping distinct from a confirmed cancellation', async () => {
  const manager = new ScriptJobManager()
  const receipt = await manager.submit({ ...request, background: true, run: async ({ started, signal }) => {
    started()
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    throw new Error('no termination receipt')
  } })
  await manager.stopAll()
  assert.equal(manager.get(owner, receipt.job.jobId)?.state, 'unknown')
  assert.throws(() => manager.submit({ ...request, run: async () => ok }), /shutting down/)
})

it('does not promote a process that has exited while output is still being collected', async () => {
  const manager = new ScriptJobManager({ frontWaitMs: 1 })
  const collecting = scriptJobDeferred<void>()
  const response = manager.submit({ ...request, run: async ({ started, exited }) => {
    started()
    exited()
    await collecting.promise
    return ok
  } })
  await setImmediate()
  const [job] = manager.list(owner)
  assert.equal(manager.promote(owner, job!.jobId), false)
  collecting.resolve()
  assert.equal((await response).type, 'terminal')
})

it('does not start an explicit background task or release a receipt before registration', async () => {
  const registration = scriptJobDeferred<void>()
  const manager = new ScriptJobManager({ persist: job => job.version === 1 ? registration.promise : Promise.resolve() })
  let started = false, returned = false
  const receipt = manager.submit({ ...request, background: true, run: async () => { started = true; return ok } })
    .then(value => { returned = true; return value })
  await setImmediate()
  assert.equal(started, false)
  assert.equal(returned, false)
  registration.reject(new Error('could not write'))
  const result = await receipt
  assert.equal(result.type, 'terminal')
  assert.equal(result.job.state, 'failed')
  assert.equal(started, false)
})

it('keeps the foreground receipt when exit wins while the handoff is being stored', async () => {
  const handoff = scriptJobDeferred<void>()
  const done = scriptJobDeferred<void>()
  const written: ScriptJobSnapshot[] = []
  const manager = new ScriptJobManager({ persist: async job => {
    if (job.background) await handoff.promise
    written.push(job)
  } })
  const response = manager.submit({ ...request, run: async ({ started, exited }) => {
    started()
    await done.promise
    exited()
    return ok
  } })
  await setImmediate()
  const [job] = manager.list(owner)
  assert.equal(manager.promote(owner, job!.jobId), true)
  assert.equal(manager.promote(owner, job!.jobId), false)
  done.resolve()
  await setImmediate()
  handoff.resolve()
  assert.equal((await response).type, 'terminal')
  assert.equal(written.at(-1)?.background, false)
  assert.equal(written.at(-1)?.state, 'finished')
  assert.deepEqual(written.map(job => job.version), [1, 2, 3, 4, 5])
})

it('retains a concurrency slot when no reaping evidence exists, even without a startup frame', async () => {
  const manager = new ScriptJobManager()
  const active = scriptJobDeferred<ScriptExecutionResult>()
  const first = await manager.submit({ ...request, run: async ({ reapUnknown }) => {
    reapUnknown()
    throw new Error('broker disconnected')
  } })
  assert.equal(first.job.state, 'unknown')
  await manager.submit({ ...request, callId: 'active', background: true, run: async ({ started }) => {
    started()
    return active.promise
  } })
  const queued = await manager.submit({ ...request, callId: 'queued', background: true, run: async () => assert.fail('overlap') })
  assert.equal(manager.get(owner, queued.job.jobId)?.state, 'queued')
  assert.equal(manager.cancel(owner, queued.job.jobId), true)
  active.resolve(ok)
  await manager.stopWork(owner)
})

it('consumes a detached result once, only after terminal and processing checkpoints are durable', async () => {
  const summary = scriptJobDeferred<boolean>()
  const called = scriptJobDeferred<void>()
  const finished = scriptJobDeferred<void>()
  const persisted: ScriptJobSnapshot[] = []
  let starts = 0, summaries = 0
  const manager = new ScriptJobManager({ persist: async job => { persisted.push(job) }, onChange: job => {
    if (job.continuation === 'done') finished.resolve()
  } })
  const start = () => manager.submit({ ...request, background: true, async run() { starts++; return ok }, async summarize(job) {
    summaries++
    assert.equal(job.execution?.stdout, 'once')
    assert.equal(persisted.at(-2)?.continuation, 'pending')
    assert.equal(persisted.at(-1)?.continuation, 'processing')
    called.resolve()
    return summary.promise
  } })
  assert.equal(start(), start())
  const { job } = await start()
  await called.promise
  summary.resolve(true)
  await finished.promise
  assert.equal(manager.get(owner, job.jobId)?.continuation, 'done')
  assert.equal(manager.get(owner, job.jobId)?.state, 'finished')
  assert.equal(starts, 1)
  assert.equal(summaries, 1)
  await manager.stopAll()
})

it('stopping a pending continuation preserves the confirmed execution result', async () => {
  const entered = scriptJobDeferred<void>()
  const manager = new ScriptJobManager()
  const { job } = await manager.submit({ ...request, background: true, run: async () => ok,
    async summarize(_job, signal) {
      entered.resolve()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      return false
    } })
  await entered.promise
  assert.equal(manager.cancel(owner, job.jobId), true)
  assert.equal(manager.cancel(owner, job.jobId), false)
  await manager.stopWork(owner)
  const view = manager.get(owner, job.jobId)
  assert.equal(view?.state, 'finished')
  assert.equal(view?.continuation, 'cancelled')
})

it('does not expose a final result until its terminal checkpoint commits', async () => {
  const entered = scriptJobDeferred<void>(), commit = scriptJobDeferred<void>()
  const manager = new ScriptJobManager({ persist: async job => {
    if (job.endedAt !== undefined) { entered.resolve(); await commit.promise }
  } })
  const { job } = await manager.submit({ ...request, background: true, async run({ started, delivered }) {
    started()
    delivered({ status: 'saved', files: [] })
    return ok
  } })
  await entered.promise
  assert.equal(manager.get(owner, job.jobId)?.delivery, undefined)
  assert.equal(manager.listScope(owner.scopeKey)[0]?.endedAt, undefined)
  commit.resolve()
  await setImmediate()
  assert.equal(manager.get(owner, job.jobId)?.state, 'finished')
  assert.equal(manager.get(owner, job.jobId)?.delivery?.result.status, 'saved')
})

it('both stop paths wait for the terminal write and discard without cancelling a finished job', async () => {
  const writing = scriptJobDeferred<void>(), commit = scriptJobDeferred<void>()
  const discarding = scriptJobDeferred<void>(), release = scriptJobDeferred<void>()
  const manager = new ScriptJobManager({ persist: async job => {
    if (job.endedAt !== undefined) { writing.resolve(); await commit.promise }
  } })
  const { job } = await manager.submit({ ...request, background: true, run: async () => ok,
    async discard() { discarding.resolve(); await release.promise } })
  await writing.promise
  await manager.stopWork({ ...owner, taskId: 'other' })
  const stopped: string[] = []
  const work = manager.stopWork(owner).then(() => stopped.push('work'))
  const all = manager.stopAll().then(() => stopped.push('all'))
  await setImmediate()
  assert.deepEqual(stopped, [])
  assert.equal(manager.hasActiveBackground(), true)
  commit.resolve()
  await discarding.promise
  await setImmediate()
  assert.deepEqual(stopped, [])
  release.resolve()
  await Promise.all([work, all])
  assert.equal(manager.hasActiveBackground(), false)
  assert.equal(manager.get(owner, job.jobId)?.state, 'finished')
})

it('shutdown waits for the review checkpoint after a terminal write failure', async () => {
  const reviewing = scriptJobDeferred<void>(), commit = scriptJobDeferred<void>()
  const manager = new ScriptJobManager({ persist: async job => {
    if (job.continuation === 'pending') throw new Error('write failed')
    if (job.continuation === 'needs-review') { reviewing.resolve(); await commit.promise }
  } })
  const { job } = await manager.submit({ ...request, background: true, run: async () => ok,
    summarize: async () => assert.fail('no summary before a durable terminal write') })
  await reviewing.promise
  let stopped = false
  const stop = manager.stopAll().then(() => { stopped = true })
  await setImmediate()
  assert.equal(stopped, false)
  commit.resolve()
  await stop
  assert.equal(manager.get(owner, job.jobId)?.continuation, 'needs-review')
})

it('rechecks a queued job authorization without starting a revoked script', async () => {
  const manager = new ScriptJobManager()
  const gates = [0, 1].map(() => scriptJobDeferred<ScriptExecutionResult>())
  await Promise.all(gates.map((gate, index) => manager.submit({ ...request, callId: `occupy-${index}`, background: true,
    run: async ({ started }) => { started(); return gate.promise } })))
  let authorized = true, started = false
  const { job } = await manager.submit({ ...request, background: true, async reauthorize() {
    if (!authorized) throw new Error('permission changed')
  }, async run() { started = true; return ok } })
  assert.equal(manager.get(owner, job.jobId)?.state, 'queued')
  authorized = false
  for (const gate of gates) gate.resolve(ok)
  await setImmediate()
  assert.equal(started, false)
  assert.equal(manager.get(owner, job.jobId)?.state, 'failed')
})
