import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import React from 'react'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import * as jsxRuntime from 'react/jsx-runtime'
import * as icons from 'lucide-react'
import * as ts from 'typescript'
import { renderToStaticMarkup } from 'react-dom/server'
import { ConversationProcessView } from '../../components/enterprise/ConversationProcess'
import { CreationProgress } from '../../components/enterprise/scheduled/CreationProgress'
import { DiagnosticExport } from '../../components/enterprise/DiagnosticExport'
import { MessageContent } from '../../components/enterprise/MessageContent'
import * as transcript from './conversation-transcript'
import { buildConversationTranscript } from './conversation-transcript'
import type { WorkItem, WorkMessage } from './types'
import type { TaskExecutionEvent } from '../../shared/types'
import * as conversationResults from './conversation-results'
import { ResultFileCard } from '../../components/workspace/ResultFileCard'
import { DocumentPreviewButton } from '../../components/workspace/DocumentPreviewButton'
import { SaveWordCopyButton } from '../../components/workspace/SaveWordCopyButton'
import { FeedbackProvider } from '../../components/feedback/FeedbackProvider'
import * as fileMenuActions from '../../components/workspace/file-menu-actions'
import * as scheduledCreation from '../../shared/scheduled-creation'
import * as runtimeFeedback from '../../shared/runtime-feedback'
import * as wechatConnector from '../../shared/wechat-connector'
import * as attachmentPreview from '../../components/enterprise/attachments/AttachmentMediaPreview'
import * as attachmentMediaFormats from '../../shared/attachment-media-formats'
import * as documentPreview from '../../shared/document-preview'
import * as resultFiles from '../../shared/result-files'
import { selectTranscriptEvent } from './arrangement-transcript'
import * as scriptJobs from '../../shared/script-jobs'
import { ScriptJobUpdate } from '../../components/enterprise/WorkScriptJobs'

const filename = fileURLToPath(new URL('../../components/enterprise/ConversationMessages.tsx', import.meta.url))
const dependencies: Record<string, unknown> = {
  react: { ...React, default: React }, 'react/jsx-runtime': jsxRuntime, 'lucide-react': icons,
  '../../features/enterprise/use-arrangement-transcript': {},
  '../../features/enterprise/conversation-transcript': transcript,
  './ConversationProcess': { ConversationProcessView },
  './scheduled/CreationProgress': { CreationProgress },
  './DiagnosticExport': { DiagnosticExport },
  './EmployeeFace': { EmployeeFace: ({ employee }: { employee?: { id: string } }) => employee
    ? React.createElement('span', { 'data-avatar-employee': employee.id }) : null },
  './MessageContent': { MessageContent },
  './attachments/AttachmentMediaPreview': attachmentPreview,
  '../../shared/attachment-media-formats': attachmentMediaFormats,
  '../../shared/document-preview': documentPreview,
  '../../shared/result-files': resultFiles,
  '../ContentCopyMenu': { useContentCopy: () => ({ showMenu() {}, menu: null }), imageCopyHandlers: () => ({}), textCopyHandlers: () => ({}) },
  '../../features/enterprise/conversation-media': {},
  '../../features/enterprise/conversation-results': conversationResults,
  '../workspace/ResultFileCard': { ResultFileCard },
  '../workspace/DocumentPreviewButton': { DocumentPreviewButton },
  '../workspace/SaveWordCopyButton': { SaveWordCopyButton },
  '../workspace/file-menu-actions': fileMenuActions,
  '../workspace/result-file-card.css': {},
  '../../shared/scheduled-creation': scheduledCreation,
  '../../shared/runtime-feedback': runtimeFeedback,
  '../../shared/wechat-connector': wechatConnector,
  '../../shared/script-jobs': scriptJobs,
  './WorkScriptJobs': { ScriptJobUpdate },
}
const componentModule = { exports: {} }
compileFunction(ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
} }).outputText, ['require', 'exports', 'module'], { filename })((id: string) => {
  assert.ok(Object.hasOwn(dependencies, id), `unexpected import: ${id}`)
  return dependencies[id]
}, componentModule.exports, componentModule)
const { ConversationMessagesView } = componentModule.exports as typeof import('../../components/enterprise/ConversationMessages')

test('renders historical reply headers with their own names and avatars after the composer changes employee', () => {
  const work = { id: 'task', currentEmployeeId: 'next', currentEmployeeName: '新伙伴', updatedAt: 4, messages: [
    { id: 'first', role: 'employee', content: '第一次回复', employeeName: '通用助手', employeeId: 'builtin:general-assistant', runId: 'run-a', createdAt: 1 },
    { id: 'second', role: 'employee', content: '第二次回复', employeeName: '原伙伴', employeeId: 'original', runId: 'run-b', createdAt: 2 },
    { id: 'question', role: 'user', content: '第三个问题', employeeName: '原伙伴', employeeId: 'original', runId: 'run-c', createdAt: 3 },
  ] } as WorkItem
  const html = renderWithFeedback(React.createElement(ConversationMessagesView, {
    work, employees: [{ id: 'original' }, { id: 'next' }] as Parameters<typeof ConversationMessagesView>[0]['employees'],
    preparing: true, loading: false, error: null, onReload() {}, runs: [],
  }))
  assert.match(html, /data-run-id="run-a"><span class="ent-say-who">通用助手<\/span>/)
  for (const runId of ['run-b', 'run-c']) {
    assert.match(html, new RegExp(`data-run-id="${runId}"><span class="ent-say-who"><span data-avatar-employee="original"></span>原伙伴</span>`))
  }
  assert.match(html, /data-avatar-employee="next"><\/span>新伙伴/)
})

test('places a background handoff before the next question and its result after it', () => {
  const work = { id: 'task', currentEmployeeName: '伙伴', messages: [
    { id: 'first', role: 'user', content: '生成原工作报告', createdAt: 1 },
    { id: 'next', role: 'user', content: '继续提问', createdAt: 4 },
  ], scriptJobs: [{ jobId: 'job', taskId: 'task', runId: 'first', purpose: '整理报表', state: 'finished', engine: 'python',
    background: true, createdAt: 2, handedOffAt: 3, endedAt: 5, version: 4, delivery: 'saved' }] } as Partial<WorkItem> as WorkItem
  const html = renderWithFeedback(React.createElement(ConversationMessagesView, {
    work, employees: [], preparing: false, loading: false, error: null, onReload() {}, openScriptPanel() {}, runs: [],
  }))
  const handoff = html.indexOf('已转到后台'), next = html.indexOf('继续提问'), result = html.indexOf('文件已登记')
  assert.ok(handoff >= 0 && handoff < next && next < result)
  assert.equal(html.match(/后台任务更新/g)?.length, 2)
  assert.match(html, /查看结果/)
})

test('renders a persisted schedule receipt in the correct reply without requiring assistant text', () => {
  const work = { id: 'task', currentEmployeeName: '伙伴', messages: [
    { id: 'request', role: 'user', content: '每天八点生成简报', runId: 'run-a', createdAt: 1 },
    { id: 'next', role: 'user', content: '其他问题', runId: 'run-b', createdAt: 2 },
  ] } as WorkItem
  const html = renderWithFeedback(React.createElement(ConversationMessagesView, {
    work, employees: [], preparing: false, loading: false, error: null, onReload() {}, onOpenSchedule() {},
    runs: [{ runId: 'run-a', entries: [], scheduleReceipt: { status: 'created', id: 'def', title: '销售简报',
      nextRunAt: Date.parse('2026-11-24T00:00:00Z'), timezone: 'Asia/Shanghai' } }],
  }))
  assert.ok(html.indexOf('每天八点生成简报') < html.indexOf('已启用「销售简报」'))
  assert.ok(html.indexOf('已启用「销售简报」') < html.indexOf('其他问题'))
  assert.match(html, /下次执行：[^<]*08:00/)
  assert.match(html, /查看任务/)
})

test('timed-out schedule actions are shown only while the corresponding draft remains open', () => {
  const draft = { id: '11111111-1111-4111-8111-111111111111', revision: 3 }
  const work = { id: 'task', currentEmployeeName: '伙伴', messages: [
    { id: 'u1', role: 'user', content: '昨天的请求', runId: 'run-a', createdAt: 1 },
    { id: 'u2', role: 'user', content: '今天的回复', runId: 'run-b', createdAt: 2 },
  ] } as WorkItem
  const expired: transcript.ConversationRunTranscript = { runId: 'run-a', entries: [],
    scheduleReceipt: { status: 'needs_confirmation', message: '上次确认已超时，任务未启用，草稿已保留。', draft } }
  const render = (runs: transcript.ConversationRunTranscript[]) => renderWithFeedback(React.createElement(ConversationMessagesView, {
    work, employees: [], preparing: false, loading: false, error: null, onReload() {}, runs, onScheduleAction: async () => true,
  }))
  assert.match(render([expired]), /重新确认/)
  assert.match(render([expired]), /修改时间/)
  assert.match(render([expired]), /放弃草稿/)
  assert.doesNotMatch(render([expired, { runId: 'run-b', entries: [], scheduleReceipt: {
    status: 'discarded', message: '已放弃草稿。', draft: { ...draft, revision: 4 },
  } }]), />重新确认<|>修改时间<|>放弃草稿</)
})

test('shows scheduling correction progress and does not treat a failed business receipt as tool success', () => {
  const work = { id: 'task', activeRunId: 'run', isActive: true, messages: [
    { id: 'u', role: 'user', content: '每天早上生成报告', runId: 'run', createdAt: 1 },
  ] } as WorkItem
  const event = (sequence: number, type: string, data: unknown): TaskExecutionEvent =>
    ({ taskId: 'task', runId: 'run', subscriptionId: 'employee', sequence, type, data, occurredAt: sequence })
  const pending = event(1, scheduledCreation.CONVERSATION_SCHEDULE_EVENT, { status: 'pending', phase: 'planning', correctionAttempt: 1,
    correctionReason: 'media', phaseStartedAt: Date.now() - 35_000 })
  const finished = event(3, 'tool_execution_end', { toolId: 'schedule', toolName: scheduledCreation.CREATE_SCHEDULED_TASK_TOOL, success: true })
  const failed = event(2, scheduledCreation.CONVERSATION_SCHEDULE_EVENT, { status: 'failed', message: '校验失败，已停止自动修正。任务未启用，草稿已保留。' })
  const runs = buildConversationTranscript([pending])
  assert.match(renderWithFeedback(React.createElement(ConversationMessagesView, {
    work, employees: [], preparing: false, loading: false, error: null, onReload() {}, runs,
  })), /正在修正执行计划（1\/2）.*媒体交付要求不完整.*已等待 \d+ 秒/)
  assert.equal(buildConversationTranscript([pending, failed, finished])[0]?.entries[0]?.state, 'failed')
  const uncertain = event(4, 'tool_execution_end', { toolId: 'write', toolName: 'mcp_write', failureReason: 'execution-uncertain', success: false })
  assert.equal(buildConversationTranscript([uncertain])[0]?.entries[0]?.state, 'unconfirmed')
})

test('displays the stored retry reason without treating every retry as a network interruption', () => {
  const reasons = ['模型请求过于频繁，请稍后重试', '网络连接失败，请检查网络后重试', 'PRIVATE_PROVIDER_ERROR', undefined]
  const events = reasons.map((error, sequence): TaskExecutionEvent => ({ taskId: 'task', runId: 'run', subscriptionId: 'employee',
    sequence, occurredAt: sequence, type: 'auto_retry_start', data: { error } }))
  const entries = buildConversationTranscript(events)[0]!.entries
  assert.deepEqual(entries.map(entry => entry.text), [
    '模型请求受到频率限制，当时安排了自动重试', '网络连接暂时中断，当时安排了自动重试', '模型请求已计划重试', '模型请求已计划重试',
  ])
  const html = renderToStaticMarkup(React.createElement(ConversationProcessView, { entries, active: true, loading: false, error: null, onReload() {} }))
  assert.match(html, /模型请求受到频率限制，当时安排了自动重试/)
  assert.doesNotMatch(html, /PRIVATE_PROVIDER_ERROR/)
})

test('shows live admission cooldown and turns it into history when the retry ends', () => {
  const start: TaskExecutionEvent = { taskId: 'task', runId: 'run', subscriptionId: 'employee', sequence: 1, occurredAt: 1,
    type: 'auto_retry_start', data: { reasonCode: 'MODEL_CONCURRENCY_LIMIT', delayMs: 710000,
      retryInfo: { rule: 'member-concurrency', count: 4, limit: 4, diagnostic: 'PRIVATE' } } }
  assert.equal(buildConversationTranscript([start], 'run')[0]?.entries[0]?.text, '当前成员的模型请求并发已满（4/4），预计 11 分 50 秒后自动重试')
  const end = { ...start, sequence: 2, occurredAt: 2, type: 'auto_retry_end', data: { success: true } }
  assert.equal(buildConversationTranscript([start, end], 'run')[0]?.entries[0]?.text, '当前成员的模型请求并发已满（4/4），当时计划等待 11 分 50 秒后自动重试')
})

test('conversation process and argument previews start folded, with public progress and tool states on one timeline', () => {
  const events: TaskExecutionEvent[] = [
    { taskId: 'task', runId: 'run', subscriptionId: 'employee', sequence: 1, type: 'model_commentary', occurredAt: 1, data: { text: '先检查资料' } },
    { taskId: 'task', runId: 'run', subscriptionId: 'employee', sequence: 2, type: 'tool_execution_start', occurredAt: 2, data: { toolId: 'read', toolName: 'read', input: { path: 'sample.txt' } } },
    { taskId: 'task', runId: 'run', subscriptionId: 'employee', sequence: 3, type: 'tool_execution_end', occurredAt: 3, data: { toolId: 'read', toolName: 'read', success: true } },
  ]
  const html = renderToStaticMarkup(React.createElement(ConversationProcessView, { entries: buildConversationTranscript(events)[0]!.entries, active: false, loading: false, error: null, onReload() {} }))
  assert.match(html, /<details[^>]+aria-label="工作过程"/)
  assert.doesNotMatch(html, /<details[^>]+open/)
  assert.match(html, /先检查资料/)
  assert.match(html, /1 次工具操作 · 1 条模型进度/)
  assert.match(html, /调用参数/)
  assert.match(html, /sample\.txt/)
  assert.ok(html.indexOf('先检查资料') < html.indexOf('读取 sample.txt'))
  const disclosure = html.match(/<button type="button" class="ent-conversation-operation-header" aria-expanded="false" aria-controls="([^"]+)">.*?<strong>读取 sample\.txt<\/strong>.*?<\/button>/)
  assert.ok(disclosure)
  assert.ok(html.includes(`<div class="ent-conversation-arguments" id="${disclosure[1]}" hidden`))
  assert.match(disclosure[0], /<span class="sr-only">已完成<\/span>/)
  assert.doesNotMatch(html, /<small>已完成/)
  assert.match(html, />read</)
  const activeHtml = renderToStaticMarkup(React.createElement(ConversationProcessView, {
    entries: buildConversationTranscript(events)[0]!.entries, active: true, loading: false, error: null, onReload() {},
  }))
  assert.match(activeHtml.split('</summary>', 1)[0]!, /ent-spin/)
  assert.match(activeHtml, /进行中 · 1 次工具操作 · 1 条模型进度/)
})

test('conversation thinking uses the folded card for long text and omits it when the model returns no text', () => {
  const event: TaskExecutionEvent = { taskId: 'task', runId: 'run', subscriptionId: 'employee', sequence: 1,
    type: 'model_thinking', occurredAt: 1, data: { text: '正在按用户要求核对资料。'.repeat(20) } }
  const render = (events: TaskExecutionEvent[]) => renderWithFeedback(React.createElement(ConversationProcessView, {
    entries: buildConversationTranscript(events)[0]?.entries ?? [], active: false, loading: false, error: null, onReload() {},
  }))
  assert.match(render([event]), /<details class="ent-transcript-thinking">/)
  assert.match(render([event]), /1 段思考过程/)
  assert.doesNotMatch(render([{ ...event, data: { text: '' } }]), /思考过程/)
})

test('an unfinished historical tool is marked interrupted instead of running forever', () => {
  const runs = [{ runId: 'old', entries: [{ id: 'tool', kind: 'tool' as const, text: '执行命令', toolName: 'bash', state: 'running' as const, at: 1 }] }]
  const html = renderToStaticMarkup(React.createElement(ConversationProcessView, { entries: runs[0]!.entries, active: false, loading: false, error: null, onReload() {} }))
  assert.match(html, /已中断/)
  assert.doesNotMatch(html, /进行中/)
})

function renderMessages(messages: WorkMessage[], preparing: boolean, activeRunId: string | null = null) {
  return renderWithFeedback(React.createElement(ConversationMessagesView, {
    work: { id: 'task', currentEmployeeId: 'employee', currentEmployeeName: '电商分析师', createdAt: 1, updatedAt: 1,
      messages, activeRunId, isActive: !!activeRunId } as WorkItem,
    employees: [], preparing, loading: false, error: null, onReload() {},
    runs: buildConversationTranscript([
      { taskId: 'task', runId: 'run-a', subscriptionId: 'employee', sequence: 1, type: 'model_commentary', occurredAt: 1, data: { text: '第一轮思考' } },
      { taskId: 'task', runId: 'run-b', subscriptionId: 'employee', sequence: 1, type: 'model_commentary', occurredAt: 2, data: { text: '第二轮思考' } },
    ]),
  }))
}

function renderWithFeedback(element: React.ReactElement) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { configurable: true, value: React })
  try { return renderToStaticMarkup(React.createElement(FeedbackProvider, null, element)) }
  finally {
    if (previous) Object.defineProperty(globalThis, 'React', previous)
    else Reflect.deleteProperty(globalThis, 'React')
  }
}

test('an attachment-only turn shows the compact file without a text bubble, even before its run starts', () => {
  const html = renderMessages([{ id: 'file', role: 'user', content: '', createdAt: 1, attachments: [{
    attachmentId: 'upload', displayName: 'brief.pdf', mediaType: 'application/pdf', byteLength: 16, sha256: 'a'.repeat(64),
    importSource: 'picker', extractionStatus: 'ready', warnings: [],
  }] }, { id: 'text', role: 'user', content: '补充说明', createdAt: 2 }], false)
  assert.match(html, /class="ent-say user"><div class="ent-message-attachments"/)
  assert.match(html, /ent-message-attachment is-compact/)
  assert.match(html, /brief\.pdf/)
  assert.doesNotMatch(html, /16 B|未附文字说明/)
  assert.match(html, /<p tabindex="0">补充说明<\/p>/)
})

test('shows only the time on the current local day across midnight and years', t => {
  const requestAt = new Date(2025, 11, 31, 23, 58)
  const replyAt = new Date(2026, 0, 1, 0, 4)
  const nextAt = new Date(2026, 0, 1, 0, 6)
  const messages: WorkMessage[] = [
    { id: 'request', role: 'user', content: 'Question', runId: 'run-a', createdAt: requestAt.getTime() },
    { id: 'reply', role: 'employee', content: 'Answer', runId: 'run-a', createdAt: replyAt.getTime() },
    { id: 'system', role: 'system', content: 'Notice', createdAt: replyAt.getTime() },
    { id: 'next', role: 'user', content: 'Next question', runId: 'run-b', createdAt: nextAt.getTime() },
  ]
  const timestamps = () => [...renderMessages(messages, false, 'run-b')
    .matchAll(/<time class="ent-message-time" dateTime="([^"]+)">([^<]+)<\/time>/g)]
    .map(([, dateTime, label]) => [dateTime, label])
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2025, 11, 31, 23, 59) })
  assert.deepEqual(timestamps(), [
    [requestAt.toISOString(), '23:58'],
    [replyAt.toISOString(), '2026/01/01 00:04'],
    [nextAt.toISOString(), '2026/01/01 00:06'],
    [nextAt.toISOString(), '2026/01/01 00:06'],
  ])
  t.mock.timers.setTime(new Date(2026, 0, 1, 0, 7).getTime())
  assert.deepEqual(timestamps(), [
    [requestAt.toISOString(), '2025/12/31 23:58'],
    [replyAt.toISOString(), '00:04'],
    [nextAt.toISOString(), '00:06'],
    [nextAt.toISOString(), '00:06'],
  ])
})

test('renders the employee immediately after the request while no execution data is available', () => {
  const html = renderMessages([{ id: 'user', role: 'user', content: '分析市场', createdAt: 1 }], true)
  assert.ok(html.indexOf('分析市场') < html.indexOf('电商分析师'))
  assert.match(html, /正在进行…/)
  assert.equal((html.match(/data-conversation-reply=/g) ?? []).length, 1)
})

test('places folded processes inside their own employee replies across consecutive runs', () => {
  const html = renderMessages([
    { id: 'u-a', role: 'user', content: '第一个问题', createdAt: 1, runId: 'run-a' },
    { id: 'a-a', role: 'employee', content: '第一个结果', createdAt: 1, runId: 'run-a' },
    { id: 'u-b', role: 'user', content: '第二个问题', createdAt: 2, runId: 'run-b' },
  ], false, 'run-b')
  assert.ok(html.indexOf('第一个问题') < html.indexOf('第一轮思考'))
  assert.ok(html.indexOf('第一轮思考') < html.indexOf('第一个结果'))
  assert.ok(html.indexOf('第一个结果') < html.indexOf('第二个问题'))
  assert.ok(html.indexOf('第二个问题') < html.indexOf('第二轮思考'))
  assert.equal((html.match(/data-conversation-reply=/g) ?? []).length, 2)
  assert.doesNotMatch(html, /<details[^>]+open/)
})

test('offers diagnostic export only on the failed reply with saved evidence', () => {
  const messages: WorkMessage[] = ['old', 'failed', 'retry'].map((runId, index) => ({
    id: `user-${runId}`, role: 'user', content: 'Question', createdAt: index + 1, runId,
  }))
  const events: TaskExecutionEvent[] = messages.map(({ runId }, index) => ({ taskId: 'task', runId: runId!, subscriptionId: 'employee',
    sequence: 1, occurredAt: index + 1, type: runId === 'retry' ? 'run_completed' : 'run_failed',
    data: { diagnosticAvailable: runId !== 'old', error: 'PRIVATE_FAILURE', text: 'PRIVATE_DETAIL' } }))
  const runs = buildConversationTranscript(events)
  assert.deepEqual(runs, [{ runId: 'failed', entries: [], diagnosticAvailable: true }])
  const html = renderWithFeedback(React.createElement(ConversationMessagesView, {
    work: { id: 'task', currentEmployeeName: '伙伴', messages } as WorkItem,
    employees: [], preparing: false, runs, loading: false, error: null, onReload() {},
    onExportDiagnostic: async () => ({ success: true }),
  }))
  assert.equal((html.match(/导出本次诊断/g) ?? []).length, 1)
  assert.ok(html.indexOf('data-run-id="failed"') < html.indexOf('导出本次诊断'))
  assert.ok(html.indexOf('导出本次诊断') < html.indexOf('data-run-id="retry"'))
  assert.doesNotMatch(html, /PRIVATE_/)
})

test('explains an oversized model request on its own reply, even without a saved diagnostic', () => {
  const message = runtimeFeedback.RUNTIME_FAILURE_MESSAGES.MODEL_REQUEST_TOO_LARGE
  const messages: WorkMessage[] = ['with-diagnostic', 'without-diagnostic', 'other'].map((runId, index) => ({
    id: `user-${runId}`, role: 'user', content: 'Question', createdAt: index + 1, runId,
  }))
  const projected = messages.flatMap(({ runId }, index) => {
    const event = selectTranscriptEvent({ taskId: 'task', runId: runId!, subscriptionId: 'employee', sequence: 1, occurredAt: index + 1,
      type: 'run_failed', data: { error: runId === 'other' ? `${message} PRIVATE_ERROR` : message,
        diagnosticAvailable: runId !== 'without-diagnostic', details: 'PRIVATE_DETAIL' } })
    return event ? [event] : []
  })
  assert.doesNotMatch(JSON.stringify(projected), /PRIVATE_/)
  const runs = buildConversationTranscript(projected)
  assert.deepEqual(runs, [
    { runId: 'with-diagnostic', entries: [], diagnosticAvailable: true, failureMessage: message },
    { runId: 'without-diagnostic', entries: [], failureMessage: message },
    { runId: 'other', entries: [], diagnosticAvailable: true },
  ])
  const html = renderWithFeedback(React.createElement(ConversationMessagesView, {
    work: { id: 'task', currentEmployeeName: '伙伴', messages } as WorkItem,
    employees: [], preparing: false, runs, loading: false, error: null, onReload() {},
    onExportDiagnostic: async () => ({ success: true }),
  }))
  const withoutDiagnostic = html.slice(html.indexOf('data-run-id="without-diagnostic"'), html.indexOf('data-run-id="other"'))
  assert.ok(withoutDiagnostic.includes(message))
  assert.doesNotMatch(withoutDiagnostic, /本轮未返回回复|导出本次诊断/)
  assert.ok(html.indexOf(message) < html.indexOf('导出本次诊断'))
  assert.match(html.slice(html.indexOf('data-run-id="other"')), /本轮执行失败/)
  assert.doesNotMatch(html, /PRIVATE_/)
})

test('shows the latest oversized request failure before its timeline has been read', () => {
  const message = runtimeFeedback.RUNTIME_FAILURE_MESSAGES.MODEL_REQUEST_TOO_LARGE
  const messages: WorkMessage[] = ['previous', 'latest'].map((runId, index) => ({
    id: runId, role: 'user', content: 'Question', createdAt: index + 1, runId,
  }))
  const html = renderWithFeedback(React.createElement(ConversationMessagesView, {
    work: { id: 'task', currentEmployeeName: '伙伴', status: 'failed', lastRunId: 'latest', stopReason: message, messages } as WorkItem,
    employees: [], preparing: false, runs: [], loading: false, error: null, onReload() {},
  }))
  const latest = html.indexOf('data-run-id="latest"')
  assert.ok(latest >= 0)
  assert.doesNotMatch(html.slice(0, latest), /超过接收上限/)
  assert.ok(html.slice(latest).includes(message))
})

test('keeps image preview and offers read-only previews for supported non-Word attachments', () => {
  const base = { byteLength: 2048, sha256: 'a'.repeat(64), importSource: 'picker' as const, extractionStatus: 'not-required' as const, warnings: [] }
  const html = renderMessages([{ id: 'user-images', role: 'user', content: '看一下图片', createdAt: 1, attachments: [
    { ...base, attachmentId: 'image', displayName: 'reference.png', mediaType: 'image/png', width: 1600, height: 900 },
    { ...base, attachmentId: 'document', displayName: 'brief.pdf', mediaType: 'application/pdf' },
    { ...base, attachmentId: 'sheet', displayName: 'sales.XLSX', mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
    { ...base, attachmentId: 'text', displayName: 'notes.txt', mediaType: 'text/plain' },
    { ...base, attachmentId: 'audio', displayName: 'interview.wav', mediaType: 'audio/wav' },
    { ...base, attachmentId: 'archive', displayName: 'bundle.zip', mediaType: 'application/zip' },
  ] }], false)
  assert.match(html, /ent-message-attachment-preview/)
  assert.match(html, /1600 × 900/)
  assert.match(html, /图片加载中/)
  assert.match(html, /brief\.pdf/)
  assert.match(html, /sales\.XLSX/)
  assert.match(html, /notes\.txt/)
  for (const name of ['brief.pdf', 'sales.XLSX', 'notes.txt']) assert.ok(html.includes(`aria-label="预览文档：${name}"`))
  assert.match(html, /试听音频：interview\.wav/)
  assert.match(html, /bundle\.zip/)
  assert.doesNotMatch(html, /预览文档：bundle\.zip|另存为：/)
  assert.match(html, /2 KB/)
})

test('offers preview and download for an uploaded legacy Word attachment', () => {
  const html = renderMessages([{ id: 'user-doc', role: 'user', content: '请修改正文', createdAt: 1, attachments: [{
    attachmentId: 'doc', displayName: '旧版报告.doc', mediaType: 'application/msword', byteLength: 2048,
    sha256: 'a'.repeat(64), importSource: 'picker', extractionStatus: 'not-required', warnings: [],
  }] }], false)
  assert.match(html, /aria-label="预览文档：旧版报告\.doc"/)
  assert.match(html, /aria-label="另存为：旧版报告\.doc"/)
})

test('places generated document and media cards after their reply text and before its timestamp', () => {
  const work = { id: 'task', currentEmployeeId: 'employee', currentEmployeeName: '电商分析师', createdAt: 1, updatedAt: 2,
    messages: [{ id: 'reply', role: 'employee', content: '文件已保存：销售总结.md', createdAt: 2, runId: 'run' }],
    deliverables: [{ id: 'task-file-0', name: '销售总结.md', path: '成果/task/销售总结.md', note: '', format: 'md' }] } as WorkItem
  const html = renderWithFeedback(React.createElement(ConversationMessagesView, {
    work, employees: [], preparing: false, runs: [], loading: false, error: null, onReload() {},
    media: [{ runId: 'run', file: { id: 'image', name: '产品图.png', format: 'png', path: '', note: '', sourceArtifact: { kind: 'image', artifactId: 'image', sha256: '' } }, request: { taskId: 'task', assetId: 'image' } }],
  }))
  assert.ok(html.indexOf('文件已保存') < html.indexOf('ent-conversation-results'))
  assert.ok(html.indexOf('ent-conversation-results') < html.indexOf('ent-message-time'))
  assert.match(html, /预览文档：销售总结.md/)
  assert.match(html, /result-file-card-media/)
  assert.equal((html.match(/aria-label="产物 /g) ?? []).length, 2)
})

test('deduplicates local video links only in the completed reply that owns the video preview', () => {
  const name = 'compose-example.mp4'
  const path = `成果/task/${name}`
  const work = { id: 'task', workDir: 'C:\\工作目录', currentEmployeeName: '通用助手', createdAt: 1, updatedAt: 5,
    messages: [
      { id: 'earlier', role: 'employee', content: `[此前的链接](${path})`, createdAt: 1, runId: 'earlier-run' },
      { id: 'request', role: 'user', content: '导出成品', createdAt: 2, runId: 'export-run' },
      { id: 'reply', role: 'employee', createdAt: 3, runId: 'export-run', content: [
        '已导出成片，总时长 5.5 秒。',
        `[查看并下载成片](${path})`,
        `[成片绝对路径](C:/工作目录/${path})`,
        `[同名其他成片](成果/other-task/${name})`,
        `[网页成片](https://example.com/${name})`,
      ].join('\n\n') },
    ],
    deliverables: [{ id: 'task-file-0', name, path, format: 'mp4', note: '' }],
    conversationFileDeliveries: [{ runId: 'export-run', fileIndexes: [0] }],
  } as WorkItem
  const render = (snapshot: WorkItem) => renderWithFeedback(React.createElement(ConversationMessagesView, {
    work: snapshot, employees: [], preparing: false, runs: [], loading: false, error: null, onReload() {},
  }))
  const streaming = render({ ...work, isActive: true, activeRunId: 'export-run' })
  assert.match(streaming, /查看并下载成片/)
  assert.doesNotMatch(streaming, /result-file-preview/)

  const html = render(work)
  assert.doesNotMatch(html, /查看并下载成片|成片绝对路径/)
  assert.match(html, /此前的链接/)
  assert.match(html, /同名其他成片/)
  assert.match(html, /href="https:\/\/example\.com\/compose-example\.mp4"/)
  assert.match(html, /aria-label="产物 compose-example\.mp4"/)
  assert.match(html, /class="result-file-preview"/)
  assert.match(html, /aria-label="打开 compose-example\.mp4 所在文件夹"/)
  assert.match(html, /已导出成片，总时长 5\.5 秒。/)
  assert.ok(html.indexOf('已导出成片，总时长 5.5 秒。') < html.indexOf('class="result-file-preview"'))

  const absoluteRegistration = render({ ...work, deliverables: [{ ...work.deliverables[0]!, path: `C:\\工作目录\\${path.replaceAll('/', '\\')}` }] })
  assert.doesNotMatch(absoluteRegistration, /查看并下载成片|成片绝对路径/)
  assert.match(absoluteRegistration, /class="result-file-preview"/)
})

test('keeps registered CAD, drawing and image results hidden until their reply finishes', () => {
  const names = ['外壳.step', '工程图.pdf']
  const work = { id: 'task', currentEmployeeId: 'employee', currentEmployeeName: '工程师', createdAt: 1, updatedAt: 2,
    isActive: true, activeRunId: 'run',
    messages: [
      { id: 'history', role: 'employee', content: '旧报告已保存。', createdAt: 1, runId: 'previous' },
      { id: 'reply', role: 'employee', content: '已生成外壳，正在整理说明。', createdAt: 2, runId: 'run' },
    ],
    deliverables: [...names, '旧报告.md'].map((name, index) => ({ id: `task-file-${index}`, name, path: `成果/task/${name}`, note: '' })),
    conversationFileDeliveries: [{ runId: 'run', fileIndexes: [0, 1] }, { runId: 'previous', fileIndexes: [2] }],
  } as WorkItem
  const render = (snapshot: WorkItem) => renderWithFeedback(React.createElement(ConversationMessagesView, {
    work: snapshot, employees: [], preparing: false, runs: [], loading: false, error: null, onReload() {},
    media: [{ runId: 'run', file: { id: 'image', name: '产品图.png', format: 'png', path: '', note: '' }, request: { taskId: 'task', assetId: 'image' } }],
  }))
  const streaming = render(work)
  assert.match(streaming, /已生成外壳，正在整理说明。/)
  assert.match(streaming, /aria-label="产物 旧报告\.md"/)
  assert.doesNotMatch(streaming, /aria-label="产物 (外壳\.step|工程图\.pdf|产品图\.png)"/)

  const html = render({ ...work, isActive: false, activeRunId: null, messages: [...work.messages,
    { id: 'final-reply', role: 'employee', content: '模型与图纸尺寸已核对。', createdAt: 3, runId: 'run' }] })
  const card = html.indexOf('aria-label="产物 外壳.step"')
  const heading = html.indexOf('result-file-cad-header')
  const preview = html.indexOf('result-file-preview-cad')
  const prose = html.indexOf('模型与图纸尺寸已核对。')
  assert.ok(prose >= 0 && prose < card && card < heading && heading < preview)
  assert.ok(prose < html.indexOf('aria-label="产物 工程图.pdf"'))
  assert.ok(prose < html.indexOf('aria-label="产物 产品图.png"'))
  assert.equal((html.match(/aria-label="产物 外壳\.step"/g) ?? []).length, 1)
})
