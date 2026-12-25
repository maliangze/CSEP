import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConversationQueueStore } from '../data/conversation-queue-store'
import { ConversationQueueService } from './conversation-queue-service'
import type { ClientTask } from '../../src/shared/types'
import { ConversationRecoveryError } from '../runtime/conversation-recovery-error'
import { conversationQueueInputSchema } from '../../src/shared/conversation-queue'
import { AppError } from '../errors/app-error'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'conversation-queue-'))
  let scope: { memberId: string; enterpriseId: string } | null = { memberId: 'member', enterpriseId: 'enterprise' }
  const task = { id: 'task', prompt: 'initial', ownerId: 'member', ownerEnterpriseId: 'enterprise', subscriptionId: 'employee', status: 'running', activeRunId: 'initial' } as ClientTask
  const started: string[] = []
  let prepares = 0
  const store = new ConversationQueueStore(root)
  const options = { scope: { currentScope: () => scope }, store,
    getTask: async () => scope?.memberId === task.ownerId ? structuredClone(task) : null,
    start: async (_taskId: string, entry: { id: string; runId: string }, signal: AbortSignal) => {
      signal.throwIfAborted(); started.push(entry.id); task.activeRunId = entry.runId; task.status = 'running'
    },
    retry: async () => { task.activeRunId = 'retry-initial'; task.status = 'running' },
  }
  const service = new ConversationQueueService(options)
  const enqueue = (id: string) => service.enqueue('task', { id, prompt: id }, async () => { prepares++; return {} })
  const finish = async (failed = false) => { const runId = task.activeRunId!; task.lastRunId = runId; task.activeRunId = null; task.status = failed ? 'failed' : 'completed'; await service.settled('task', runId) }
  return { service, store, options, task, started, enqueue, finish, prepares: () => prepares,
    setScope: (next: typeof scope) => { scope = next }, cleanup: () => rm(root, { recursive: true, force: true }) }
}

test('accepts ten waiting messages atomically, deduplicates and rejects overflow before preparing attachments', async () => {
  const f = await fixture()
  try {
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => f.enqueue(`message-${i}`)))
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 10)
    assert.equal(f.prepares(), 10)
    await f.enqueue('message-0')
    assert.equal(f.prepares(), 10)
    assert.equal((await f.service.view('task')).items.length, 10)
    assert.deepEqual(f.started, [])
  } finally { await f.cleanup() }
})

test('initial preparation returns immediately, deduplicates starts and keeps follow-ups behind the initial run', async () => {
  const f = await fixture()
  let release!: () => void
  let starts = 0
  const ready = new Promise<void>(resolve => { release = resolve })
  const service = new ConversationQueueService({ ...f.options, startInitial: async (_id, signal) => {
    starts++
    await ready
    signal.throwIfAborted()
    f.task.activeRunId = 'initial'
    f.task.status = 'running'
  } })
  try {
    f.task.activeRunId = null; f.task.status = 'pending'
    service.scheduleInitial('task')
    service.scheduleInitial('task')
    assert.equal((await service.view('task')).preparing, true)
    await service.enqueue('task', { id: 'later', prompt: 'later' }, async () => ({}))
    await service.view('task')
    assert.deepEqual(f.started, [])
    assert.equal(starts, 1)
    release()
    await new Promise(resolve => setTimeout(resolve, 10))
    f.task.lastRunId = 'initial'; f.task.activeRunId = null; f.task.status = 'completed'
    await service.settled('task', 'initial')
    assert.equal((await service.view('task')).preparing, false)
    assert.deepEqual(f.started, ['later'])
  } finally { release(); service.stop(); await f.cleanup() }
})

test('cancelling initial preparation prevents a late launch and does not report a startup error', async () => {
  const f = await fixture()
  let release!: () => void
  let admitted = false
  let failed = false
  const ready = new Promise<void>(resolve => { release = resolve })
  const service = new ConversationQueueService({ ...f.options, startInitial: async (_id, signal) => {
    await ready; signal.throwIfAborted(); admitted = true
  }, onInitialFailure: async () => { failed = true } })
  try {
    f.task.activeRunId = null; f.task.status = 'pending'
    service.scheduleInitial('task')
    await service.cancel('task', async () => { f.task.status = 'paused' })
    release()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(admitted, false)
    assert.equal(failed, false)
    assert.equal((await service.view('task')).paused, true)
  } finally { release(); service.stop(); await f.cleanup() }
})

test('a detached initial failure pauses pending messages and records the failure in the current account only', async () => {
  const f = await fixture()
  let release!: () => void
  let failure: unknown
  const ready = new Promise<void>(resolve => { release = resolve })
  const service = new ConversationQueueService({ ...f.options, startInitial: async () => {
    await ready; throw new Error('Request timed out.')
  }, onInitialFailure: async (_id, error) => { failure = error; f.task.executionHealth = 'start-failed' } })
  try {
    f.task.activeRunId = null; f.task.status = 'pending'
    service.scheduleInitial('task')
    await service.enqueue('task', { id: 'later', prompt: 'later' }, async () => ({}))
    release()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal((failure as Error)?.message, 'Request timed out.')
    assert.equal((await service.view('task')).paused, true)
    assert.deepEqual(f.started, [])
  } finally { release(); service.stop(); await f.cleanup() }
})

test('logout fences initial preparation even after signing into the same account again', async () => {
  const f = await fixture()
  let release!: () => void
  let admitted = false
  let failed = false
  const ready = new Promise<void>(resolve => { release = resolve })
  const service = new ConversationQueueService({ ...f.options, startInitial: async (_id, signal) => {
    await ready; signal.throwIfAborted(); admitted = true
  }, onInitialFailure: async () => { failed = true } })
  try {
    f.task.activeRunId = null; f.task.status = 'pending'
    service.scheduleInitial('task')
    service.stop(); service.start()
    release()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(admitted, false)
    assert.equal(failed, false)
  } finally { release(); service.stop(); await f.cleanup() }
})

test('a restored attachment-only initial turn runs before queued follow-ups on explicit resume', async () => {
  const f = await fixture()
  let starts = 0
  const service = new ConversationQueueService({ ...f.options, hasInitialAttachments: async () => true, startInitial: async () => {
    starts++; f.task.activeRunId = 'initial'; f.task.status = 'running'
  } })
  try {
    f.task.activeRunId = null; f.task.status = 'pending'; f.task.prompt = ''
    assert.equal((await service.view('task')).preparing, false)
    const attachmentRefs = [{ attachmentId: 'file-a', sha256: 'a'.repeat(64) }]
    const queued = await service.enqueue('task', { id: 'later', prompt: '' }, async () => ({ attachmentRefs, attachmentNames: ['brief.pdf'] }))
    assert.equal(queued.queued, true)
    assert.equal(queued.items[0]?.prompt, '')
    assert.deepEqual(queued.items[0]?.attachmentNames, ['brief.pdf'])
    await service.view('task')
    assert.equal(starts, 0)
    assert.deepEqual(f.started, [])
    await service.resume('task')
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(starts, 1)
    assert.deepEqual(f.started, [])
    f.task.lastRunId = 'initial'; f.task.activeRunId = null; f.task.status = 'completed'
    await service.settled('task', 'initial')
    assert.deepEqual(f.started, ['later'])
  } finally { service.stop(); await f.cleanup() }
})

test('starts one message at a time after cleanup, preserves order, pauses on failure and retries before continuing', async () => {
  const f = await fixture()
  try {
    await f.enqueue('one'); await f.enqueue('two')
    await f.finish()
    assert.deepEqual(f.started, ['one'])
    await f.finish(true)
    assert.deepEqual(f.started, ['one'])
    assert.equal((await f.service.view('task')).paused, true)
    await f.service.resume('task')
    assert.deepEqual(f.started, ['one', 'one'])
    await f.finish()
    assert.deepEqual(f.started, ['one', 'one', 'two'])
    await f.finish()
    assert.equal((await f.service.view('task')).items.length, 0)
    await f.enqueue('one')
    assert.deepEqual(f.started, ['one', 'one', 'two'])
  } finally { await f.cleanup() }
})

test('prioritizes a waiting message, interrupts outside the queue lock, and preserves the remaining order', async () => {
  const f = await fixture()
  const service = new ConversationQueueService({ ...f.options, interruptCurrent: async taskId => {
    assert.equal(taskId, 'task')
    f.task.activeRunId = null
    f.task.lastRunId = 'initial'
    f.task.status = 'interrupted'
    await service.settled(taskId, 'initial')
  } })
  try {
    await f.enqueue('message-a')
    await f.enqueue('message-b')
    await f.enqueue('message-c')
    assert.deepEqual(f.started, [])

    await service.prioritize('task', 'message-b')

    assert.deepEqual(f.started, ['message-b'])
    assert.deepEqual((await service.view('task')).items.map(item => item.id), ['message-a', 'message-c'])
  } finally { service.stop(); await f.cleanup() }
})

test('allows a second priority request when the previous run settles after its replacement starts', async () => {
  const f = await fixture()
  const interruptedRuns: string[] = []
  const service = new ConversationQueueService({ ...f.options, interruptCurrent: async (_taskId, runId) => {
    interruptedRuns.push(runId)
    f.task.activeRunId = null
    f.task.lastRunId = runId
    f.task.status = 'interrupted'
  } })
  try {
    await f.enqueue('message-a')
    await f.enqueue('message-b')
    await f.enqueue('message-c')
    await f.enqueue('message-d')

    await service.prioritize('task', 'message-a')
    assert.equal(f.task.activeRunId, 'message-a')

    // The old marker still exists until its asynchronous settlement callback arrives.
    await service.prioritize('task', 'message-b')
    assert.equal(f.task.activeRunId, 'message-b')

    await service.settled('task', 'initial')
    await service.prioritize('task', 'message-c')
    assert.equal(f.task.activeRunId, 'message-c')

    // A stale settlement must not clear the marker for the currently interrupted run.
    await service.settled('task', 'message-a')
    await service.settled('task', 'message-b')
    await service.prioritize('task', 'message-d')

    assert.deepEqual(interruptedRuns, ['initial', 'message-a', 'message-b', 'message-c'])
    assert.equal(f.task.activeRunId, 'message-d')
    assert.deepEqual((await service.view('task')).items, [])
  } finally { service.stop(); await f.cleanup() }
})

for (const outcome of ['completed', 'failed', 'cancelled', 'logout'] as const) {
  test(`an empty-queue retry clears the old pause and handles ${outcome} without losing follow-ups`, async () => {
    const f = await fixture()
    let retries = 0
    const service = new ConversationQueueService({ ...f.options, retry: async () => {
      retries++; await f.options.retry()
    } })
    try {
      f.task.lastRunId = 'initial'; f.task.activeRunId = null; f.task.status = 'failed'
      await service.settled('task', 'initial')
      assert.equal((await service.view('task')).paused, true)
      await Promise.all([service.resume('task', { retryOriginal: true }), service.resume('task', { retryOriginal: true })])
      assert.equal(retries, 1)
      assert.equal((await service.view('task')).paused, false)
      await service.enqueue('task', { id: 'later', prompt: 'later' }, async () => ({}))
      await service.enqueue('task', { id: 'last', prompt: 'last' }, async () => ({}))
      assert.deepEqual(f.started, [])
      if (outcome === 'cancelled') await service.cancel('task')
      if (outcome === 'logout') service.stop()
      f.task.lastRunId = 'retry-initial'; f.task.activeRunId = null
      f.task.status = outcome === 'failed' ? 'failed' : 'completed'
      await service.settled('task', 'retry-initial')
      assert.deepEqual(f.started, outcome === 'completed' ? ['later'] : [])
      if (outcome === 'failed') assert.equal((await service.view('task')).paused, true)
      if (outcome === 'completed') {
        f.task.lastRunId = 'later'; f.task.activeRunId = null
        await service.settled('task', 'later')
        assert.deepEqual(f.started, ['later', 'last'])
      }
    } finally { service.stop(); await f.cleanup() }
  })
}

test('empty-queue retry admission failure restores the pause and preserves the error, while a fresh message runs immediately', async () => {
  const f = await fixture()
  const failure = new Error('worker unavailable')
  const service = new ConversationQueueService({ ...f.options, retry: async () => { throw failure } })
  try {
    f.task.status = 'failed'; f.task.activeRunId = null; f.task.lastRunId = 'initial'
    await assert.rejects(service.resume('task', { retryOriginal: true }), error => error === failure)
    assert.equal((await service.view('task')).paused, true)
    const sent = await service.enqueue('task', { id: 'later', prompt: 'later' }, async () => ({}))
    assert.equal(sent.queued, false)
    assert.equal((await service.view('task')).paused, false)
    assert.deepEqual(f.started, ['later'])
  } finally { service.stop(); await f.cleanup() }
})

for (const kind of ['original', 'failed message'] as const) {
  test(`unconfirmed media blocks replay of the ${kind} without changing the queue`, async () => {
    const f = await fixture()
    const owner = { memberId: 'member', enterpriseId: 'enterprise' }
    let blocked = true
    const service = new ConversationQueueService({ ...f.options, assertReplayAllowed: async (scope, task, runId) => {
      assert.deepEqual(scope, owner)
      assert.equal(task.id, 'task')
      assert.equal(runId, kind === 'original' ? 'initial' : 'original-run')
      if (blocked) throw new AppError('MEDIA_REPLAY_BLOCKED')
    } })
    try {
      f.task.status = 'failed'; f.task.activeRunId = null; f.task.lastRunId = 'initial'
      if (kind === 'failed message') await f.store.save(owner, { version: 1, taskId: 'task', owner, paused: true, entries: [{
        id: 'old-message', runId: 'original-run', prompt: 'original request', status: 'failed', createdAt: 1,
        attachmentNames: [], recoveryConfirmationRequired: true,
      }] })
      await service.view('task')
      const before = await f.store.get(owner, 'task')
      const options = kind === 'original' ? { retryOriginal: true } : { messageId: 'old-message', confirmed: true as const }
      await assert.rejects(service.resume('task', options), { code: 'MEDIA_REPLAY_BLOCKED' })
      assert.deepEqual(await f.store.get(owner, 'task'), before)
      assert.equal(f.task.activeRunId, null)
      assert.deepEqual(f.started, [])
      blocked = false
      await service.resume('task', options)
      assert.ok(f.task.activeRunId)
      assert.deepEqual(f.started, kind === 'original' ? [] : ['old-message'])
    } finally { service.stop(); await f.cleanup() }
  })
}

for (const kind of ['original', 'follow-up'] as const) {
  test(`skipping a blocked ${kind} preserves history and only starts a newly sent prompt`, async () => {
    const f = await fixture()
    const owner = { memberId: 'member', enterpriseId: 'enterprise' }
    const options = { ...f.options, retry: async () => { assert.fail('the original must not be replayed') },
      assertReplayAllowed: async () => { throw new AppError('MEDIA_REPLAY_BLOCKED') } }
    let service = new ConversationQueueService(options)
    try {
      f.task.status = 'failed'; f.task.activeRunId = null; f.task.lastRunId = 'failed-run'
      await f.store.save(owner, { version: 1, taskId: 'task', owner, paused: true, entries: [
        { id: 'history', runId: 'history', status: 'completed', prompt: 'saved answer', createdAt: 1, attachmentNames: [] },
        ...(kind === 'follow-up' ? [{ id: 'unfinished', runId: 'failed-run', status: 'failed' as const, prompt: 'export document', createdAt: 2, attachmentNames: [] }] : []),
        { id: 'old-waiting', runId: 'old-waiting', status: 'waiting', prompt: 'export document', createdAt: 3, attachmentNames: [] },
      ] })
      await assert.rejects(service.resume('task'), { code: 'MEDIA_REPLAY_BLOCKED' })
      const { skipToken } = await service.view('task')
      assert.ok(skipToken)
      const skipped = await service.skip('task', skipToken)
      assert.equal(skipped.skipped, true)
      assert.equal(skipped.paused, false)
      assert.equal(skipped.failed, null)
      assert.deepEqual(skipped.items, [])
      assert.equal(f.task.status, 'failed')
      assert.deepEqual((await f.store.get(owner, 'task'))?.entries.map(entry => entry.status),
        kind === 'follow-up' ? ['completed', 'cancelled', 'cancelled'] : ['completed', 'cancelled'])
      service.stop()
      service = new ConversationQueueService(options)
      await service.settled('task', 'failed-run') // A late callback must not re-pause the skipped run.
      assert.equal((await service.view('task')).paused, false)
      assert.equal((await service.view('task')).skipped, true)
      await assert.rejects(service.resume('task', { retryOriginal: true }), { code: 'INVALID_STATE' })
      await service.enqueue('task', { id: 'old-waiting', prompt: 'export document' }, async () => assert.fail('cancelled messages must not be re-enqueued'))
      await service.view('task')
      assert.deepEqual(f.started, [])
      assert.equal((await service.enqueue('task', { id: 'fresh', prompt: 'only export a Word file' }, async () => ({}))).queued, false)
      await service.view('task')
      assert.deepEqual(f.started, ['fresh'])
      f.task.activeRunId = null; f.task.lastRunId = 'fresh'; f.task.status = 'failed'
      await service.settled('task', 'fresh')
      const failedAgain = await service.view('task')
      assert.equal(failedAgain.skipped, undefined)
      assert.equal(failedAgain.paused, true)
      assert.equal(failedAgain.failed?.id, 'fresh')
      await assert.rejects(service.resume('task'), { code: 'MEDIA_REPLAY_BLOCKED' })
    } finally { service.stop(); await f.cleanup() }
  })
}

test('skip rejects stale confirmations and refuses to interrupt an active or disposing run', async () => {
  const f = await fixture()
  let busy = false
  const service = new ConversationQueueService({
    ...f.options,
    isBusy: () => busy,
    assertReplayAllowed: async () => { throw new AppError('MEDIA_REPLAY_BLOCKED') },
  })
  try {
    f.task.status = 'failed'; f.task.activeRunId = null; f.task.lastRunId = 'failed-run'
    const { skipToken } = await service.view('task')
    assert.ok(skipToken)
    await service.enqueue('task', { id: 'newly-queued', prompt: 'queued elsewhere' }, async () => ({}))
    await assert.rejects(service.skip('task', skipToken), { code: 'INVALID_STATE' })
    const updated = await service.view('task')
    assert.ok(updated.skipToken)
    assert.equal(updated.items[0]?.id, 'newly-queued')
    busy = true
    await assert.rejects(service.skip('task', updated.skipToken), { code: 'INVALID_STATE' })
    busy = false; f.task.activeRunId = 'another-run'
    await assert.rejects(service.skip('task', updated.skipToken), { code: 'INVALID_STATE' })
    f.task.activeRunId = null
    assert.deepEqual(await service.view('task'), updated)
  } finally { service.stop(); await f.cleanup() }
})

test('submission distinguishes an idle send from a running task with an empty queue', async () => {
  const f = await fixture()
  try {
    f.task.status = 'completed'; f.task.activeRunId = null; f.task.lastRunId = 'initial'
    assert.equal((await f.enqueue('immediate')).queued, false)
    await f.service.view('task')
    assert.deepEqual(f.started, ['immediate'])
    assert.equal((await f.enqueue('waiting')).queued, true)
    assert.equal((await f.enqueue('last')).queued, true)
    await f.service.view('task')
    assert.deepEqual(f.started, ['immediate'])
  } finally { f.service.stop(); await f.cleanup() }
})

test('worker cleanup still requires waiting even after the active run id is cleared', async () => {
  const f = await fixture()
  const service = new ConversationQueueService({ ...f.options, isBusy: () => true })
  try {
    f.task.status = 'completed'; f.task.activeRunId = null; f.task.lastRunId = 'initial'
    assert.equal((await service.enqueue('task', { id: 'later', prompt: 'later' }, async () => ({}))).queued, true)
    await service.view('task')
    assert.deepEqual(f.started, [])
  } finally { service.stop(); await f.cleanup() }
})

test('an existing waiting message reports queuing even when no run is active', async () => {
  const f = await fixture()
  try {
    await f.enqueue('waiting')
    await f.finish(true)
    assert.equal((await f.enqueue('later')).queued, true)
    assert.deepEqual(f.started, [])
  } finally { f.service.stop(); await f.cleanup() }
})

test('restores a paused queue, keeps account isolation and cancels pending work on stop', async () => {
  const f = await fixture()
  try {
    await f.enqueue('one')
    f.service.stop()
    f.task.activeRunId = null; f.task.status = 'interrupted'
    const restored = new ConversationQueueService(f.options)
    assert.equal((await restored.view('task')).paused, true)
    assert.deepEqual(f.started, [])
    await restored.cancel('task')
    await restored.resume('task')
    assert.deepEqual(f.started, [])
    f.setScope({ memberId: 'other', enterpriseId: 'enterprise' })
    await assert.rejects(() => restored.view('task'))
  } finally { await f.cleanup() }
})

test('an account change during preparation cannot save or launch an old message', async () => {
  const f = await fixture()
  try {
    await assert.rejects(() => f.service.enqueue('task', { id: 'late', prompt: 'late' }, async () => {
      f.service.stop(); f.setScope(null); return {}
    }))
    f.setScope({ memberId: 'member', enterpriseId: 'enterprise' })
    f.service.start()
    assert.equal((await f.service.view('task')).items.length, 0)
    assert.deepEqual(f.started, [])
  } finally { await f.cleanup() }
})

test('logout prevents late settlements and dispatch until a new login explicitly starts the queue service', async () => {
  const f = await fixture()
  try {
    await f.enqueue('one')
    f.service.stop()
    await f.finish()
    assert.deepEqual(f.started, [])
    await assert.rejects(() => f.enqueue('two'))
    f.service.start()
    assert.equal((await f.service.view('task')).paused, true)
    await f.service.resume('task')
    assert.deepEqual(f.started, ['one'])
  } finally { await f.cleanup() }
})

test('failure retry does not turn ten waiting items into eleven, and worker cleanup blocks early dispatch', async () => {
  const f = await fixture()
  try {
    let busy = true
    const service = new ConversationQueueService({ ...f.options, isBusy: () => busy })
    f.task.status = 'completed'; f.task.activeRunId = null; f.task.lastRunId = 'initial'
    await service.enqueue('task', { id: 'one', prompt: 'one' }, async () => ({}))
    await service.view('task')
    assert.deepEqual(f.started, [])
    busy = false
    await service.settled('task', 'initial')
    assert.deepEqual(f.started, ['one'])
    const failedRun = f.task.activeRunId!
    await service.enqueue('task', { id: 'next-0', prompt: 'next-0' }, async () => ({}))
    f.task.lastRunId = failedRun; f.task.activeRunId = null; f.task.status = 'failed'
    await service.settled('task', failedRun)
    for (let i = 1; i < 10; i++) await service.enqueue('task', { id: `next-${i}`, prompt: `next-${i}` }, async () => ({}))
    await service.resume('task')
    assert.equal((await service.view('task')).items.length, 10)
    assert.deepEqual(f.started, ['one', 'one'])
  } finally { await f.cleanup() }
})

test('deduplication includes attachment and knowledge fingerprint, and stopped conversations accept fresh messages', async () => {
  const f = await fixture()
  try {
    const requestKey = 'a'.repeat(64)
    await f.service.enqueue('task', { id: 'same', prompt: 'same', requestKey }, async () => ({}))
    await assert.rejects(() => f.service.enqueue('task', { id: 'same', prompt: 'same', requestKey: 'b'.repeat(64) }, async () => ({})))
    await f.service.cancel('task', async () => { f.task.activeRunId = null; f.task.status = 'paused' })
    await f.enqueue('fresh')
    await f.service.view('task')
    assert.deepEqual(f.started, ['fresh'])
  } finally { await f.cleanup() }
})

test('failed persistence never acknowledges or launches a message; restored completed active entries are not replayed', async () => {
  const f = await fixture()
  try {
    const broken = new ConversationQueueService({ ...f.options, store: {
      get: (...args) => f.store.get(...args), async save() { throw new Error('disk unavailable') },
    } })
    await assert.rejects(() => broken.enqueue('task', { id: 'unsaved', prompt: 'unsaved' }, async () => ({})))
    assert.deepEqual(f.started, [])
    assert.equal(await f.store.get({ memberId: 'member', enterpriseId: 'enterprise' }, 'task'), null)
    await f.enqueue('finished')
    await f.finish()
    const runId = f.task.activeRunId!
    // Simulate a crash between persisting the task's completion and updating the queue.
    f.task.lastRunId = runId; f.task.activeRunId = null; f.task.status = 'completed'
    const restored = new ConversationQueueService(f.options)
    const view = await restored.view('task')
    assert.equal(view.failed, null)
    assert.equal(view.items.length, 0)
    await restored.resume('task')
    assert.deepEqual(f.started, ['finished'])
  } finally { await f.cleanup() }
})

test('damaged session recovery requires confirmation for the failed message and preserves FIFO inputs after restart', async () => {
  const f = await fixture()
  const attempts: Array<{ id: string; confirmed?: boolean; attachmentRefs?: unknown; knowledge?: unknown }> = []
  const refs = [{ attachmentId: 'image', sha256: 'a'.repeat(64) }]
  const knowledge = { mode: 'none' as const, knowledgeBaseIds: [] }
  const options = { ...f.options, start: async (_id: string, entry: import('../data/conversation-queue-store').ConversationQueueEntry, signal: AbortSignal) => {
    attempts.push({ id: entry.id, confirmed: entry.confirmed, attachmentRefs: entry.attachmentRefs, knowledge: entry.knowledge })
    if (!entry.confirmed) throw new ConversationRecoveryError('RECOVERY_CONFIRMATION_REQUIRED', 'damaged session')
    await f.options.start(_id, entry, signal)
  } }
  const service = new ConversationQueueService(options)
  try {
    await service.enqueue('task', { id: 'one', prompt: 'one' }, async () => ({ attachmentRefs: refs, knowledge }))
    await service.enqueue('task', { id: 'two', prompt: 'two' }, async () => ({ confirmed: true }))
    f.task.lastRunId = 'initial'; f.task.activeRunId = null; f.task.status = 'completed'
    await service.settled('task', 'initial')
    assert.equal((await service.view('task')).failed?.recoveryConfirmationRequired, true)
    service.stop()
    const restored = new ConversationQueueService(options)
    assert.equal((await restored.view('task')).failed?.recoveryConfirmationRequired, true)
    await assert.rejects(() => restored.resume('task'), { code: 'RECOVERY_CONFIRMATION_REQUIRED' })
    await assert.rejects(() => restored.resume('task', { messageId: 'two', confirmed: true }), { code: 'INVALID_STATE' })
    assert.equal(attempts.length, 1)
    await restored.resume('task', { messageId: 'one', confirmed: true })
    assert.equal((await restored.view('task')).failed, null)
    assert.deepEqual(attempts[1], { id: 'one', confirmed: true, attachmentRefs: refs, knowledge })
    assert.deepEqual(f.started, ['one'])
    const runId = f.task.activeRunId!
    f.task.lastRunId = runId; f.task.activeRunId = null; f.task.status = 'completed'
    await restored.settled('task', runId)
    assert.deepEqual(f.started, ['one', 'two'])
    restored.stop()
  } finally { service.stop(); await f.cleanup() }
})

test('queue recovery IPC requires explicit confirmation and a concrete failed message identity', () => {
  assert.equal(conversationQueueInputSchema.safeParse({ taskId: 'task', action: 'recover', messageId: 'one', confirmRecovery: true }).success, true)
  for (const invalid of [
    { taskId: 'task', action: 'recover', messageId: 'one' },
    { taskId: 'task', action: 'recover', messageId: 'one', confirmRecovery: false },
    { taskId: 'task', action: 'recover', messageId: 'one', confirmRecovery: true, extra: true },
    { taskId: 'task', action: 'recover', confirmRecovery: true },
    { taskId: 'task', action: 'resume', confirmRecovery: true },
  ]) assert.equal(conversationQueueInputSchema.safeParse(invalid).success, false)
})

for (const settleTiming of ['during-interrupt', 'after-interrupt'] as const) {
  test(`prioritizing a queued message cancels the interrupted follow-up without leaving a zombie failed item (${settleTiming})`, async () => {
    const f = await fixture()
    const service = new ConversationQueueService({
      ...f.options,
      interruptCurrent: async (taskId, runId) => {
        f.task.activeRunId = null
        f.task.lastRunId = runId
        f.task.status = 'interrupted'
        if (settleTiming === 'during-interrupt') await service.settled(taskId, runId)
      },
    })
    try {
      f.task.status = 'completed'; f.task.activeRunId = null; f.task.lastRunId = 'initial'
      await service.enqueue('task', { id: 'first', prompt: '我打开了，你现在可以尝试操控我的电脑' }, async () => ({}))
      await service.view('task')
      assert.equal(f.task.activeRunId, 'first')

      await service.enqueue('task', { id: 'second', prompt: '先帮我查一下今天的日程' }, async () => ({}))
      await service.prioritize('task', 'second')
      assert.equal(f.task.activeRunId, 'second')

      if (settleTiming === 'after-interrupt') await service.settled('task', 'first')

      f.task.activeRunId = null
      f.task.lastRunId = 'second'
      f.task.status = 'completed'
      await service.settled('task', 'second')

      const view = await service.view('task')
      assert.equal(view.paused, false)
      assert.equal(view.failed, null)
      assert.deepEqual(view.items, [])
      let idleRan = false
      await service.whenIdle('task', async () => { idleRan = true })
      assert.equal(idleRan, true)
    } finally { service.stop(); await f.cleanup() }
  })
}

test('prioritize pauses the queue and preserves the failed item when context rollback fails', async () => {
  const f = await fixture()
  const service = new ConversationQueueService({
    ...f.options,
    interruptCurrent: async (_taskId, runId) => {
      f.task.activeRunId = null
      f.task.lastRunId = runId
      f.task.status = 'failed'
    },
  })
  try {
    f.task.status = 'completed'; f.task.activeRunId = null; f.task.lastRunId = 'initial'
    await service.enqueue('task', { id: 'first', prompt: '原消息' }, async () => ({}))
    await service.view('task')
    await service.enqueue('task', { id: 'second', prompt: '插队消息' }, async () => ({}))

    await service.prioritize('task', 'second')

    const view = await service.view('task')
    assert.equal(view.paused, true)
    assert.equal(view.failed?.id, 'first')
    assert.deepEqual(view.items.map(item => item.id), ['second'])
    assert.equal(f.task.activeRunId, null)
  } finally { service.stop(); await f.cleanup() }
})

test('waiting messages can be edited, reordered, and deleted individually while a turn is running', async () => {
  const f = await fixture()
  const refs = [{ attachmentId: 'doc-1', sha256: 'a'.repeat(64) }]
  const scheduleDraftAction = { kind: 'review' as const, draft: { id: '11111111-1111-4111-8111-111111111111', revision: 1 } }
  try {
    await f.service.enqueue('task', { id: 'one', prompt: '第一条' }, async () => ({}))
    await f.service.enqueue('task', { id: 'two', prompt: '第二条' }, async () => ({ attachmentRefs: refs, attachmentNames: ['材料.pdf'] }))
    await f.service.enqueue('task', { id: 'three', prompt: '第三条' }, async () => ({ scheduleDraftAction }))

    const initial = await f.service.view('task')
    assert.equal(initial.items[0]?.editable, undefined)
    assert.equal(initial.items[2]?.editable, false)

    const updated = await f.service.update('task', 'one', '修改后的第一条')
    assert.equal(updated.items[0]?.prompt, '修改后的第一条')
    await assert.rejects(() => f.service.update('task', 'one', '   '), { code: 'INVALID_ARGUMENT' })
    const attachmentOnly = await f.service.update('task', 'two', '  ')
    assert.equal(attachmentOnly.items[1]?.prompt, '')
    assert.deepEqual(attachmentOnly.items[1]?.attachmentNames, ['材料.pdf'])
    await assert.rejects(() => f.service.update('task', 'three', '改草稿'), { code: 'INVALID_STATE' })

    const reordered = await f.service.reorder('task', 'three', 0)
    assert.deepEqual(reordered.items.map(item => item.id), ['three', 'one', 'two'])

    const removed = await f.service.remove('task', 'three')
    assert.deepEqual(removed.items.map(item => item.id), ['one', 'two'])
    // Removing an already-cancelled item is idempotent and never reports a missing work.
    assert.deepEqual((await f.service.remove('task', 'three')).items.map(item => item.id), ['one', 'two'])
    await assert.rejects(() => f.service.update('task', 'three', '不存在'), { code: 'CONFLICT' })
    await assert.rejects(() => f.service.reorder('task', 'three', 0), { code: 'CONFLICT' })

    await f.finish()
    assert.deepEqual(f.started, ['one'])
    await f.finish()
    assert.deepEqual(f.started, ['one', 'two'])
    await f.finish()
    assert.deepEqual((await f.service.view('task')).items, [])
  } finally { await f.cleanup() }
})

test('removing the last waiting item on a paused completed task clears the stale pause', async () => {
  const f = await fixture()
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  try {
    f.task.status = 'completed'; f.task.activeRunId = null; f.task.lastRunId = 'initial'
    await f.store.save(owner, {
      version: 1, taskId: 'task', owner, paused: true,
      entries: [{ id: 'waiting-only', runId: 'waiting-only', prompt: '待发消息', createdAt: 1, status: 'waiting', attachmentNames: [] }],
    })
    const before = await f.service.view('task')
    assert.equal(before.paused, true)
    assert.equal(before.items.length, 1)

    const after = await f.service.remove('task', 'waiting-only')
    assert.equal(after.paused, false)
    assert.deepEqual(after.items, [])
  } finally { await f.cleanup() }
})

test('deleting a message right as it starts interrupts execution instead of failing with missing work', async () => {
  const f = await fixture()
  const interrupted: string[] = []
  const service = new ConversationQueueService({
    ...f.options,
    interruptCurrent: async (taskId, runId) => {
      interrupted.push(runId)
      f.task.activeRunId = null
      f.task.lastRunId = runId
      f.task.status = 'interrupted'
      await service.settled(taskId, runId)
    },
  })
  try {
    f.task.status = 'completed'; f.task.activeRunId = null; f.task.lastRunId = 'initial'
    await service.enqueue('task', { id: 'just-started', prompt: '删除我，不要执行' }, async () => ({}))
    await service.view('task')
    assert.equal(f.task.activeRunId, 'just-started')

    await service.enqueue('task', { id: 'next-safe', prompt: '下一条正常消息' }, async () => ({}))
    const view = await service.remove('task', 'just-started')
    assert.deepEqual(interrupted, ['just-started'])
    assert.equal(view.failed, null)
    assert.equal(view.paused, false)
    assert.equal(f.task.activeRunId, 'next-safe')
    assert.deepEqual(f.started, ['just-started', 'next-safe'])
  } finally { service.stop(); await f.cleanup() }
})

test('deleting a message while its start handshake is still in flight aborts before execution', async () => {
  const f = await fixture()
  let releaseStart!: () => void
  const startEntered = new Promise<void>(resolve => {
    const original = f.options.start
    f.options.start = async (taskId, entry, signal) => {
      if (entry.id === 'in-flight') {
        resolve()
        await new Promise<void>(r => { releaseStart = r })
        signal.throwIfAborted()
      }
      await original(taskId, entry, signal)
    }
  })
  const service = new ConversationQueueService(f.options)
  try {
    f.task.status = 'completed'; f.task.activeRunId = null; f.task.lastRunId = 'initial'
    const enqueuePromise = service.enqueue('task', { id: 'in-flight', prompt: '还没真正开始的危险指令' }, async () => ({}))
    await startEntered
    const removePromise = service.remove('task', 'in-flight')
    releaseStart()
    await enqueuePromise
    const view = await removePromise
    assert.equal(f.task.activeRunId, null)
    assert.deepEqual(f.started, [])
    assert.equal(view.failed, null)
    assert.equal(view.paused, false)
    assert.deepEqual(view.items, [])
  } finally { service.stop(); await f.cleanup() }
})

test('prioritize exposes switching state during interrupt handoff and clears it after draining', async () => {
  const f = await fixture()
  let releaseInterrupt!: () => void
  const interruptEntered = new Promise<void>(resolve => { releaseInterrupt = resolve })
  let resumeInterrupt!: () => void
  const interruptGate = new Promise<void>(resolve => { resumeInterrupt = resolve })
  const service = new ConversationQueueService({
    ...f.options,
    interruptCurrent: async (taskId, runId) => {
      releaseInterrupt()
      await interruptGate
      f.task.activeRunId = null
      f.task.lastRunId = runId
      f.task.status = 'interrupted'
      await service.settled(taskId, runId)
    },
  })
  try {
    await f.enqueue('priority-msg')
    const prioritizing = service.prioritize('task', 'priority-msg')
    await interruptEntered

    const midSwitch = await service.view('task')
    assert.equal(midSwitch.switching, true)
    assert.equal(midSwitch.skipToken, undefined)

    resumeInterrupt()
    await prioritizing

    const afterSwitch = await service.view('task')
    assert.equal(afterSwitch.switching, undefined)
    assert.equal(afterSwitch.items.length, 0)
    assert.deepEqual(f.started, ['priority-msg'])
  } finally {
    resumeInterrupt?.()
    service.stop()
    await f.cleanup()
  }
})

test('sending a new message after an idle failure skips the failed entry and runs immediately unless media replay is blocked', async () => {
  const f = await fixture()
  try {
    // Follow-up fails with no waiting messages behind it.
    f.task.status = 'completed'; f.task.activeRunId = null; f.task.lastRunId = 'initial'
    await f.enqueue('broken-followup')
    await f.service.view('task')
    assert.deepEqual(f.started, ['broken-followup'])
    await f.finish(true)
    const pausedView = await f.service.view('task')
    assert.equal(pausedView.paused, true)
    assert.equal(pausedView.failed?.id, 'broken-followup')

    // Sending a fresh message cancels the stale failed item and runs immediately without retrying it.
    const sent = await f.enqueue('fresh-followup')
    assert.equal(sent.queued, false)
    const afterView = await f.service.view('task')
    assert.equal(afterView.paused, false)
    assert.equal(afterView.failed, null)
    assert.deepEqual(afterView.items, [])
    assert.deepEqual(f.started, ['broken-followup', 'fresh-followup'])
  } finally { f.service.stop(); await f.cleanup() }
})

test('prioritize skips a paused failed entry when idle and succeeds idempotently when already active', async () => {
  const f = await fixture()
  try {
    f.task.status = 'completed'; f.task.activeRunId = null; f.task.lastRunId = 'initial'
    await f.enqueue('failed-one')
    await f.service.view('task')
    await f.enqueue('queued-two')
    await f.enqueue('queued-three')
    await f.finish(true)

    const paused = await f.service.view('task')
    assert.equal(paused.paused, true)
    assert.equal(paused.failed?.id, 'failed-one')
    assert.deepEqual(paused.items.map(item => item.id), ['queued-two', 'queued-three'])

    // Prioritizing a waiting message while paused skips the failed entry and starts it immediately.
    await f.service.prioritize('task', 'queued-three')
    assert.deepEqual(f.started, ['failed-one', 'queued-three'])
    const running = await f.service.view('task')
    assert.equal(running.paused, false)
    assert.equal(running.failed, null)
    assert.deepEqual(running.items.map(item => item.id), ['queued-two'])

    // Clicking prioritize again after queued-three already became active must succeed idempotently.
    await f.service.prioritize('task', 'queued-three')
    assert.deepEqual(f.started, ['failed-one', 'queued-three'])
  } finally { f.service.stop(); await f.cleanup() }
})
