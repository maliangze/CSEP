import { afterEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { TaskRunStore } from './task-run-store'
import { projectTaskMessages } from './task-messages'

const temporaryDirectories: string[] = []

async function makeUserDataDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'sep-client-runs-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('TaskRunStore', () => {
  it('keeps run, session, and event data inside the authenticated owner scope', async () => {
    const store = new TaskRunStore(await makeUserDataDir())
    const owner = { memberId: 'member-a', enterpriseId: 'enterprise-a' }
    const record = await store.create(owner, {
      taskId: 'task-a',
      runId: 'run-a',
      subscriptionId: 'employee-a',
      modelId: 'model-a',
      runtimeKey: 'employee-a:model-a',
      workspaceDir: 'C:/workspace/task-a',
      prompt: 'first question',
    })

    assert.equal(record.sessionId, null)
    assert.match(record.sessionDir, /task-a/)
    await store.setSession(owner, 'task-a', 'run-a', { sessionId: 'session-a', sessionFile: 'C:/session.jsonl' })
    await store.events.appendEvent(owner, {
      taskId: 'task-a', runId: 'run-a', subscriptionId: 'employee-a', sequence: 1,
      type: 'text_delta', occurredAt: 1, data: { text: 'hello' },
    })
    await store.finish(owner, 'task-a', 'run-a', 'completed')

    const paths = store.getPaths(owner, 'task-a', 'run-a')
    const persisted = JSON.parse(await readFile(paths.runFile, 'utf8')) as { outcome: string; sessionId: string }
    assert.equal(persisted.outcome, 'completed')
    assert.equal(persisted.sessionId, 'session-a')
    const events = await readFile(join(paths.taskDir, 'events.jsonl'), 'utf8')
    assert.match(events, /"runId":"run-a"/)
    assert.throws(() => store.getPaths({ memberId: '../other', enterpriseId: owner.enterpriseId }, 'task-a', 'run-a'))
  })

  it('serializes updates for one run without losing the session binding', async () => {
    const store = new TaskRunStore(await makeUserDataDir())
    const owner = { memberId: 'member-a', enterpriseId: 'enterprise-a' }
    await store.create(owner, {
      taskId: 'task-a', runId: 'run-a', subscriptionId: 'employee-a', modelId: 'model-a',
      runtimeKey: 'runtime-a', workspaceDir: 'C:/workspace/task-a',
      prompt: 'first question',
    })
    await Promise.all([
      store.setSession(owner, 'task-a', 'run-a', { sessionId: 'session-a', sessionFile: null }),
      store.finish(owner, 'task-a', 'run-a', 'failed', 'failure'),
    ])
    const paths = store.getPaths(owner, 'task-a', 'run-a')
    const persisted = JSON.parse(await readFile(paths.runFile, 'utf8')) as { outcome: string; sessionId: string }
    assert.equal(persisted.outcome, 'failed')
    assert.equal(persisted.sessionId, 'session-a')
  })

  it('marks active runs interrupted on startup and reads a scoped timeline', async () => {
    const store = new TaskRunStore(await makeUserDataDir())
    const owner = { memberId: 'member-a', enterpriseId: 'enterprise-a' }
    await store.create(owner, {
      taskId: 'task-a', runId: 'run-a', subscriptionId: 'employee-a', modelId: 'model-a',
      runtimeKey: 'runtime-a', workspaceDir: 'C:/workspace/task-a',
      prompt: 'first question',
    })
    const paths = store.getPaths(owner, 'task-a', 'run-a')
    await appendFile(join(paths.taskDir, 'events.jsonl'), '{broken}\n')
    await store.events.appendEvent(owner, {
      taskId: 'task-a', runId: 'run-a', subscriptionId: 'employee-a', sequence: 2,
      type: 'agent_end', occurredAt: 2, data: { token: 'hidden' },
    })
    await store.events.appendEvent(owner, {
      taskId: 'task-a', runId: 'run-a', subscriptionId: 'employee-a', sequence: 1,
      type: 'agent_start', occurredAt: 1, data: null,
    })
    assert.equal(await store.markActiveRunsInterrupted(owner), 1)
    const record = await store.get(owner, 'task-a', 'run-a')
    assert.equal(record?.outcome, 'interrupted')
    const timeline = await store.events.getTimeline(owner, 'task-a', 'run-a')
    // 显式 sequence 只在推进游标时被采纳（C6）：agent_end 请求 2 被采纳，
    // 随后 agent_start 请求 1 已落在游标之后，改判为 3。落盘顺序因此严格递增（I3），
    // 而旧实现会同时收下 2 和 1。
    assert.deepEqual(timeline.map(event => event.sequence), [2, 3])
    assert.equal(timeline[0]?.type, 'agent_end')
    assert.deepEqual(timeline[0]?.data, { token: '[redacted]' })
    assert.equal((await store.list(owner, 'task-a')).length, 1)
  })

  it('keeps numeric context usage in the push event and on disk without exposing credentials', async () => {
    const store = new TaskRunStore(await makeUserDataDir())
    const owner = { memberId: 'member-a', enterpriseId: 'enterprise-a' }
    const ids = { taskId: 'task-a', runId: 'run-a', subscriptionId: 'employee-a' }
    await store.create(owner, { ...ids, modelId: 'model-a', runtimeKey: 'runtime-a', workspaceDir: 'C:/workspace/task-a', prompt: 'test' })
    const usage = { tokens: 32000, contextWindow: 128000, percent: 25, breakdown: { system: 2000, tools: 5000, messages: 25000 } }
    const push = await store.events.appendEvent(owner, { ...ids, type: 'context_usage', sequence: 1, occurredAt: 1, data: usage })
    assert.deepEqual(push.data, usage)

    const invalid = await store.events.appendEvent(owner, {
      ...ids, type: 'context_usage', sequence: 2, occurredAt: 2, data: { ...usage, accessToken: 'private-value' },
    })
    assert.deepEqual(invalid.data, { ...usage, tokens: '[redacted]', accessToken: '[redacted]' })

    const timeline = await store.events.getTimeline(owner, ids.taskId, ids.runId)
    assert.deepEqual(timeline, [push, invalid])
    const paths = store.getPaths(owner, ids.taskId, ids.runId)
    const disk = (await readFile(join(paths.taskDir, 'events.jsonl'), 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
    assert.deepEqual(disk, [push, invalid])
  })

  it('reconstructs persisted multi-turn conversation messages', async () => {
    const store = new TaskRunStore(await makeUserDataDir())
    const owner = { memberId: 'member-a', enterpriseId: 'enterprise-a' }
    const createRun = async (runId: string, prompt: string) => {
      await store.create(owner, {
        taskId: 'task-a', runId, subscriptionId: 'employee-a', modelId: 'model-a',
        runtimeKey: 'runtime-a', workspaceDir: 'C:/workspace/task-a', prompt,
      })
    }
    await createRun('run-a', 'first question')
    await store.events.appendEvent(owner, {
      taskId: 'task-a', runId: 'run-a', subscriptionId: 'employee-a', sequence: 1,
      type: 'text_delta', occurredAt: 0, data: { text: 'I will generate.' },
    })
    await store.events.appendEvent(owner, {
      taskId: 'task-a', runId: 'run-a', subscriptionId: 'employee-a', sequence: 2,
      type: 'tool_execution_start', occurredAt: 0, data: { toolName: 'media_generate_image' },
    })
    await store.events.appendEvent(owner, {
      taskId: 'task-a', runId: 'run-a', subscriptionId: 'employee-a', sequence: 3,
      type: 'text_delta', occurredAt: 1, data: { text: 'first ' },
    })
    await store.events.appendEvent(owner, {
      taskId: 'task-a', runId: 'run-a', subscriptionId: 'employee-a', sequence: 2,
      type: 'text_delta', occurredAt: 2, data: { text: 'answer' },
    })
    await store.finish(owner, 'task-a', 'run-a', 'completed')
    await new Promise(resolve => setTimeout(resolve, 2))
    await createRun('run-b', 'follow-up question')
    await store.events.appendEvent(owner, {
      taskId: 'task-a', runId: 'run-b', subscriptionId: 'employee-a', sequence: 1,
      type: 'text_delta', occurredAt: 3, data: { text: 'follow-up answer' },
    })

    const messages = await projectTaskMessages({ listRuns: id => store.list(owner, id), getTimeline: (id, runId) => store.events.getTimeline(owner, id, runId) }, 'task-a', 'legacy fallback')
    assert.deepEqual(messages.map(message => [message.role, message.content]), [
      ['user', 'first question'],
      ['assistant', 'first answer'],
      ['user', 'follow-up question'],
      ['assistant', 'follow-up answer'],
    ])
  })

  it('uses the task prompt for a missing initial run prompt, not an explicit empty one', async () => {
    const store = new TaskRunStore(await makeUserDataDir())
    const owner = { memberId: 'member-a', enterpriseId: 'enterprise-a' }
    const run = await store.create(owner, { taskId: 'task-a', runId: 'run-a', subscriptionId: 'employee-a', modelId: 'model-a',
      runtimeKey: 'runtime-a', workspaceDir: 'C:/workspace', prompt: '' })
    const read = () => projectTaskMessages({ listRuns: async () => [run], getTimeline: async () => [] }, run.taskId, 'original question')
    assert.deepEqual(await read(), [])
    delete run.prompt
    assert.equal((await read())[0]?.content, 'original question')
  })

  it('keeps internal script input off disk and out of reopened messages, without hiding real user text', async () => {
    const data = await makeUserDataDir()
    const store = new TaskRunStore(data)
    const owner = { memberId: 'member-a', enterpriseId: 'enterprise-a' }
    const base = { taskId: 'task-a', subscriptionId: 'employee-a', modelId: 'model-a', runtimeKey: 'runtime-a', workspaceDir: 'C:/workspace', executionKind: 'conversation' } as const
    const prompt = '【客户端后台结果】{"stdout":"internal-raw-output"}'
    const internal = await store.create(owner, { ...base, runId: 'internal', inputKind: 'script-summary', prompt, startedAt: 10 })
    const runFile = store.getPaths(owner, base.taskId, internal.id).runFile
    assert.doesNotMatch(await readFile(runFile, 'utf8'), /internal-raw-output/)
    await store.events.appendEvent(owner, { taskId: base.taskId, runId: internal.id, subscriptionId: base.subscriptionId,
      sequence: 1, type: 'text_delta', occurredAt: 11, data: { text: 'Summary answer' } })
    await store.finish(owner, base.taskId, internal.id, 'completed')
    await store.create(owner, { ...base, runId: 'quoted-by-user', prompt, startedAt: 12 })
    const reopened = new TaskRunStore(data)
    const saved = await reopened.get(owner, base.taskId, internal.id)
    assert.equal(saved?.inputKind, 'script-summary')
    assert.equal(saved?.prompt, undefined)
    assert.equal(saved?.executionKind, 'conversation')
    const messages = await projectTaskMessages({ listRuns: id => reopened.list(owner, id),
      getTimeline: (id, runId) => reopened.events.getTimeline(owner, id, runId) }, base.taskId, 'Task goal', {
      createdAt: 1, loadAttachments: async () => assert.fail('internal turn loaded initial attachments'),
    })
    assert.deepEqual(messages.map(message => [message.role, message.content, message.runId]), [
      ['assistant', 'Summary answer', 'internal'], ['user', prompt, 'quoted-by-user'],
    ])
    await writeFile(runFile, JSON.stringify({ ...saved, inputKind: 'unrecognized' }))
    assert.equal(await reopened.get(owner, base.taskId, internal.id), null)
  })
})

