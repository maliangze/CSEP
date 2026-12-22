import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { buildConversationReplies, buildConversationTranscript, selectConversationTranscriptEvent } from './conversation-transcript'
import type { WorkItem, WorkMessage } from './types'
import type { TaskExecutionEvent } from '../../shared/types'
import { CONVERSATION_SCHEDULE_EVENT } from '../../shared/scheduled-creation'

const event = (sequence: number, type: string, data: unknown, runId = 'run-a'): TaskExecutionEvent => ({
  taskId: 'task', runId, subscriptionId: 'employee', sequence, type, data, occurredAt: sequence,
})

test('the durable receipt replaces pending in the same run and ignores unvalidated data', () => {
  const created = { status: 'created', id: 'definition', title: '日报', nextRunAt: 100, timezone: 'Asia/Shanghai' }
  const runs = buildConversationTranscript([
    event(1, CONVERSATION_SCHEDULE_EVENT, { status: 'pending' }),
    event(2, CONVERSATION_SCHEDULE_EVENT, created),
    event(3, CONVERSATION_SCHEDULE_EVENT, { ...created, timezone: 'bad' }),
    event(4, CONVERSATION_SCHEDULE_EVENT, { status: 'pending' }, 'run-b'),
  ])
  assert.deepEqual(runs.map(run => run.scheduleReceipt), [created, { status: 'pending' }])
})

test('orders public progress and tool rows and hides raw arguments, reasoning and reply text', () => {
  const events = [event(1, 'model_commentary', { text: '先检查资料。' }), event(2, 'thinking_delta', { text: '不展示的推理' }),
    event(3, 'tool_execution_start', { toolId: 'read-a', toolName: 'read', input: { path: 'sample.txt', password: 'private', note: 'private' } }),
    event(4, 'tool_execution_end', { toolId: 'read-a', toolName: 'read', success: true }),
    event(5, 'model_commentary', { text: '开始整理。' }), event(6, 'text_delta', { text: '完整回复只出现在对话中' })]
  const runs = buildConversationTranscript([events[5]!, ...events, events[0]!])
  assert.equal(runs.length, 1)
  assert.deepEqual(runs[0]!.entries.map(entry => entry.kind), ['commentary', 'tool', 'commentary'])
  assert.equal(runs[0]!.entries[0]!.text, '先检查资料。')
  assert.equal(runs[0]!.entries[1]!.state, 'completed')
  assert.match(runs[0]!.entries[1]!.argumentsPreview!, /sample\.txt/)
  assert.doesNotMatch(JSON.stringify(runs), /private|password|不展示的推理|完整回复只出现在对话中/)
})

test('historical runs omit reasoning snapshots and keep public progress scoped to its own run', () => {
  const runs = buildConversationTranscript([
    event(1, 'message_end', { message: { role: 'assistant', content: [{ type: 'thinking', thinking: '不展示的历史推理' }] } }),
    event(2, 'tool_execution_end', { toolId: 'tool', toolName: 'bash', success: false }),
    event(3, 'model_commentary', { text: '下一轮进度' }, 'run-b'),
  ])
  assert.equal(runs.length, 2)
  assert.equal(runs[0]!.entries.length, 1)
  assert.equal(runs[0]!.entries[0]!.state, 'failed')
  assert.equal(runs[1]!.entries[0]!.text, '下一轮进度')
})

test('tool previews survive history projection without exposing URL paths, credentials or write content', () => {
  const calls = [
    ['mcp__playwright__browser_navigate', { url: 'https://example.org/customer-private?token=private' }],
    ['mcp__playwright__browser_read_public_pages', { urls: ['https://user:private@example.org/', 'file:///private'] }],
    ['mcp__playwright__browser_snapshot', {}],
    ['write', { path: 'summary.md', content: 'private' }],
    ['bash', { command: 'private' }],
  ] as const
  const events = calls.map(([toolName, input], index) => event(index + 1, 'tool_execution_start', { toolId: String(index), toolName, input }))
  const selected = events.flatMap(item => selectConversationTranscriptEvent(item) ?? [])
  assert.doesNotMatch(JSON.stringify(selected), /private|command|token=/)
  assert.deepEqual(buildConversationTranscript(events), buildConversationTranscript(selected))
  assert.deepEqual(buildConversationTranscript(selected)[0]!.entries.map(item => item.argumentsPreview && JSON.parse(item.argumentsPreview)), [
    { url: 'https://example.org' }, { urls: ['（已隐藏）', '（已隐藏）'] }, {}, { path: 'summary.md', content: '（已隐藏）' }, undefined,
  ])
})

test('shows only validated progress on the matching running local media operation', () => {
  const tool = { toolId: 'encode', toolName: 'local_media_process' }
  const events = [event(1, 'tool_execution_start', tool),
    event(2, 'tool_execution_update', { ...tool, progress: { phase: 'render', percent: 40, item: 2, total: 3 }, output: 'private path' }),
    event(3, 'tool_execution_update', { ...tool, progress: { phase: 'render', percent: 300 } }),
    event(4, 'tool_execution_update', { ...tool, progress: { phase: 'save' } }, 'run-b')]
  const [live] = buildConversationTranscript(events)
  assert.equal(live.entries.length, 1)
  assert.equal(live.entries[0].text, '第 2/3 项 · 处理素材 40%')
  assert.doesNotMatch(JSON.stringify(live), /private path/)
  const [finished] = buildConversationTranscript([...events, event(5, 'tool_execution_end', { ...tool, success: true })])
  assert.equal(finished.entries[0].text, '本地音视频处理')
  assert.equal(finished.entries[0].state, 'completed')
})

test('reasoning-only events and final text do not create a process timeline', () => {
  assert.deepEqual(buildConversationTranscript([event(1, 'thinking_delta', { text: '思考' }),
    event(2, 'message_end', { thinking: '思考' }), event(3, 'text_delta', { text: '最终回答' })]), [])
})

test('approval decisions replace the matching waiting row without mixing requests or runs', () => {
  const requested = event(1, 'approval_requested', { requestId: 'upload', toolName: 'video_from_image' })
  const quote = event(2, 'approval_requested', { requestId: 'quote', toolName: 'video_from_image' })
  const otherRun = event(3, 'approval_requested', { requestId: 'upload' }, 'run-b')
  const runs = buildConversationTranscript([requested, quote, otherRun,
    event(4, 'approval_resolved', { requestId: 'upload', approved: true }),
    event(5, 'approval_resolved', { requestId: 'quote', approved: false, reason: 'timeout' })])
  assert.deepEqual(runs[0]!.entries.map(entry => entry.state), ['completed', 'failed'])
  assert.ok(runs[0]!.entries.every(entry => !entry.text.includes('等待')))
  assert.equal(runs[1]!.entries[0]!.state, 'waiting-user')
  assert.match(runs[1]!.entries[0]!.text, /等待/)
})

test('a resolved approval without a request does not create a waiting notification', () => {
  assert.deepEqual(buildConversationTranscript([event(1, 'approval_resolved', { requestId: 'unknown', approved: true })]), [])
})

const message = (id: string, role: WorkMessage['role'], runId?: string): WorkMessage => ({ id, role, runId, content: id, createdAt: 1 })
const work = (messages: WorkMessage[], activeRunId: string | null = null) => ({
  id: 'task', messages, activeRunId, isActive: !!activeRunId, createdAt: 1, updatedAt: 2,
} as WorkItem)

test('creates an immediate reply before any events or response text and keeps its identity during streaming', () => {
  const initial = buildConversationReplies(work([message('user', 'user')]), true)
  assert.equal(initial[0]?.kind, 'message')
  assert.equal(initial[1]?.kind, 'reply')
  assert.equal(initial[1]?.kind === 'reply' && initial[1].active, true)
  const running = buildConversationReplies(work([message('user', 'user', 'run')], 'run'), false)
  const streaming = buildConversationReplies(work([message('user', 'user', 'run'), message('stream', 'employee', 'run')], 'run'), false)
  const settled = buildConversationReplies(work([message('user', 'user', 'run'), message('final', 'employee', 'run')]), false)
  assert.equal(running[1]?.id, streaming[1]?.id)
  assert.equal(streaming[1]?.id, settled[1]?.id)
  assert.equal(streaming.filter(item => item.kind === 'reply').length, 1)
})

test('keeps every reply attached to its own user message and run, including a run without a result', () => {
  const items = buildConversationReplies(work([
    message('first', 'user', 'run-a'), message('answer-a', 'employee', 'run-a'),
    message('second', 'user', 'run-b'), message('answer-b', 'employee', 'run-b'),
    message('third', 'user', 'run-c'), message('error', 'system'),
  ]), false)
  assert.deepEqual(items.map(item => item.kind === 'reply' ? item.runId : item.message.id), ['first', 'run-a', 'second', 'run-b', 'third', 'run-c', 'error'])
  assert.deepEqual(items.filter(item => item.kind === 'reply').map(item => item.messages.map(row => row.content)), [['answer-a'], ['answer-b'], []])
})

test('does not create a reply for a task that has not started or infer historical run IDs', () => {
  const items = buildConversationReplies(work([message('user', 'user'), message('legacy', 'employee')]), false)
  assert.equal(items.length, 2)
  assert.equal(items[1]?.kind === 'reply' && items[1].runId, undefined)
  assert.equal(buildConversationReplies(work([message('user', 'user')]), false).length, 1)
})
