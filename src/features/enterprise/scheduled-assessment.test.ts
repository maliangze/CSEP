import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import type { ScheduledOccurrence } from '../../shared/scheduled-tasks'
import type { ArrangementExecutionSnapshot, TaskExecutionEvent } from '../../shared/types'
import { assessScheduledRun, scheduledDeliveryRunIds } from './scheduled-assessment'
import { scheduledCompletionIssue, scheduledFilePublicationTool, scheduledOutcomeHasBlocker, scheduledOutcomesVerified } from '../../shared/scheduled-assessment'
import { scheduledDingTalkAttachmentPath } from '../../shared/scheduled-delivery-evidence'
import { scheduledAttachmentEvidence, selectScheduledDeliveryEvent } from './scheduled-delivery-evidence'
import { WECHAT_SEND_TOOL } from '../../shared/wechat-connector'

const run: ScheduledOccurrence = {
  id: 'run', definitionId: 'definition', taskId: 'task', revision: 1,
  input: { name: 'Daily report', goal: 'Generate a report and email a@example.com', subscriptionId: 'sub', modelId: 'model',
    workDir: 'D:/reports', scheduledAt: 1, timezone: 'UTC', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } },
  plan: { status: 'ready', objective: 'Report', instruction: 'Create report', expectedOutput: 'Report', deliverables: [], assessmentItems: [
    { kind: 'file', title: 'Report file', source: 'Generate a report', deliverableId: 'report' },
    { kind: 'external', title: 'Email recipient', source: 'email a@example.com', tool: 'qqmail_execute', target: 'a@example.com' },
  ] },
  status: 'completed', scheduledAt: 1, firstEligibleAt: 1, startDeadline: 10, startedAt: 1, finishedAt: 2,
  nextRetryAt: null, stopReason: null, error: null, attempts: [], operations: [
    { key: 'a'.repeat(64), tool: 'qqmail_execute', target: 'b@example.com', status: 'succeeded', receipt: 'receipt-for-another-target' },
    { key: 'b'.repeat(64), tool: 'qqmail_execute', target: 'a@example.com', status: 'succeeded' },
    { key: 'c'.repeat(64), tool: 'dingtalk_execute', status: 'not-executed', dingTalkAction: 'aitable psql' },
  ],
}
const execution: ArrangementExecutionSnapshot = { activeRunId: null, status: 'completed', updatedAt: 2, nodes: [
  { nodeId: 'employee-work', status: 'completed', finalFiles: [{ id: 'report', path: 'report.md', format: 'md', size: 10, sha256: 'a'.repeat(64), nodeRunId: 'node-run', validatedAt: 2 }] },
] }

const fileClause = '生成文件“report.md”'
const plannedReport = { id: 'report', path: 'report.md', name: 'Report', format: 'md', contentOutline: [], acceptanceCriteria: [] }

test('WeChat delivery is not reported as a separate assessment result', () => {
  const occurrence = structuredClone(run)
  if (occurrence.plan.kind === 'arrangement') assert.fail('Expected employee plan')
  const sendClause = '发送该文件到用户绑定的微信'
  occurrence.input.goal = `${fileClause}，${sendClause}。`
  occurrence.plan.deliverables = [plannedReport]
  occurrence.plan.assessmentItems = [{ kind: 'external', title: '微信投递', source: sendClause, target: '微信', includesFile: true }]
  occurrence.wechatIntent = { file: { single: true } }
  occurrence.operations = []
  assert.deepEqual(assessScheduledRun(occurrence, execution).map(row => row.title), ['report.md'])

  occurrence.operations.push({ key: '1'.repeat(64), tool: WECHAT_SEND_TOOL, target: 'bound-wechat', status: 'succeeded',
    delivery: { action: 'send', target: 'bound-wechat', confirmation: 'confirmed', attachmentSha256: 'b'.repeat(64) } })
  for (const status of ['succeeded', 'submitting', 'unknown', 'failed'] as const) {
    occurrence.operations[0]!.status = status
    assert.deepEqual(assessScheduledRun(occurrence, execution).map(row => row.title), ['report.md'])
  }
  occurrence.error = { code: 'SCHEDULED_WECHAT_NOT_DELIVERED', message: 'Delivery did not complete', action: 'fail' }
  assert.deepEqual(assessScheduledRun(occurrence, execution).map(row => row.title), ['report.md'])
})

test('assessment only reads finished runs and never changes their status or evidence', () => {
  const before = structuredClone(run)
  assert.deepEqual(assessScheduledRun({ ...run, status: 'running' }, execution), [])
  assert.deepEqual(assessScheduledRun(run, execution).map(row => row.label), ['文件已验收', '待核验'])
  assert.match(assessScheduledRun(run, execution)[1].detail, /回执/)
  assert.deepEqual(assessScheduledRun({ ...run, status: 'failed' }, execution), assessScheduledRun(run, execution))
  assert.deepEqual(run, before)
})

test('a receipt must match the target; file content and sent attachment are separate evidence', () => {
  const exact = structuredClone(run)
  exact.operations![1].receipt = 'receipt-for-exact-target'
  assert.deepEqual(assessScheduledRun(exact, execution).map(row => row.label), ['文件已验收', '已核验'])
  exact.plan.assessmentItems = exact.plan.assessmentItems!.map(item => item.kind === 'file'
    ? { ...item, contentCheck: 'Contains the daily statistics' } : { ...item, includesFile: true })
  assert.deepEqual(assessScheduledRun(exact, execution).map(row => row.label), ['文件已验收', '待核验'])
  exact.operations![1].status = 'unknown'
  assert.match(assessScheduledRun(exact, execution)[1].detail, /尚未确认/)
})

test('missing evidence and unplanned legacy runs do not imply success', () => {
  assert.equal(assessScheduledRun(run)[0].label, '待核验')
  const legacy = { ...run, plan: { ...run.plan, assessmentItems: undefined } }
  assert.deepEqual(assessScheduledRun(legacy), [])
  assert.deepEqual(scheduledDeliveryRunIds(legacy, execution), [])
  assert.deepEqual(assessScheduledRun(legacy, execution).map(row => row.label), ['文件已验收', '待核验'])
  assert.equal(scheduledOutcomesVerified(legacy, execution), false)
})

test('automatically shows planned and accepted files even when the optional split is incomplete', () => {
  const occurrence = structuredClone(run)
  if (occurrence.plan.kind === 'arrangement') assert.fail('Expected employee plan')
  occurrence.plan.deliverables = [plannedReport, { ...plannedReport, id: 'poster', name: '海报', path: 'poster.png', format: 'png' }]
  occurrence.plan.assessmentItems = occurrence.plan.assessmentItems!.filter(item => item.kind === 'external')
  const rows = assessScheduledRun(occurrence, execution)
  assert.deepEqual(rows.map(row => [row.title, row.label]), [
    ['Email recipient', '待核验'], ['report.md', '文件已验收'], ['海报', '待核验'],
  ])
  assert.match(rows[1].detail, /本次生成的文件已通过交付验收/)
  assert.equal(assessScheduledRun(occurrence, null).find(row => row.title === 'Report')?.label, '待核验')
  const failed = { nodes: [{ ...execution.nodes[0], status: 'failed' as const }] }
  assert.equal(assessScheduledRun(occurrence, failed).find(row => row.title === '海报')?.label, '未达成')
  assert.equal(assessScheduledRun(occurrence, failed).find(row => row.title === 'report.md')?.label, '文件已验收')
  assert.equal(scheduledOutcomesVerified(occurrence, execution), false)
})

test('displays connector-only results without guessing delivery from a submitted or failed operation', () => {
  const occurrence = structuredClone(run)
  delete occurrence.plan.assessmentItems
  occurrence.operations = [
    { key: '1'.repeat(64), tool: 'mcp__forms__submit', status: 'succeeded', delivery: { action: 'submit', target: '报名表', confirmation: 'confirmed' } },
    { key: '2'.repeat(64), tool: 'qqmail_execute', status: 'succeeded', delivery: { action: 'message.send', target: 'a@example.com', confirmation: 'submitted' } },
    { key: '3'.repeat(64), tool: 'mcp__forms__submit', status: 'failed', delivery: { action: 'submit', target: '其他表单', confirmation: 'confirmed' } },
  ]
  const rows = assessScheduledRun(occurrence)
  assert.deepEqual(rows.map(row => [row.title, row.label]), [['外部交付 · 报名表', '已核验'],
    ['外部交付 · a@example.com', '待核验'], ['任务内容要求', '待核验']])
  assert.match(rows[1].detail, /平台已受理，尚未确认最终交付/)
  assert.equal(occurrence.status, 'completed')
})

test('keeps saving to the output directory and connector attachments separate from file generation', () => {
  const occurrence = structuredClone(run)
  delete occurrence.plan.assessmentItems
  const report = execution.nodes[0].finalFiles[0]
  const publication = { key: '1'.repeat(64), tool: scheduledFilePublicationTool, status: 'not-executed', target: 'report.md' } as const
  occurrence.operations = [publication, { key: '2'.repeat(64), tool: 'mcp__files__upload', status: 'succeeded',
    delivery: { action: 'upload', target: '资料库', confirmation: 'confirmed', attachmentSha256: report.sha256 } }]
  const rows = assessScheduledRun(occurrence, execution)
  assert.deepEqual(rows.map(row => row.label), ['文件已验收', '未达成', '已核验', '待核验'])
  assert.match(rows[2].detail, /附件与本次生成的 report\.md 一致/)
  const ambiguous = { nodes: [{ ...execution.nodes[0], finalFiles: [report, { ...report, id: 'copy', path: 'copy.md' }] }] }
  assert.equal(assessScheduledRun(occurrence, ambiguous).find(row => row.title === '外部交付 · 资料库')?.label, '待核验')
  assert.equal(assessScheduledRun(occurrence).find(row => row.title === '外部交付 · 资料库')?.label, '待核验')
  occurrence.operations = [{ ...publication, status: 'unknown' }]
  assert.equal(assessScheduledRun(occurrence, execution)[1].label, '待核验')
  occurrence.operations = [{ ...publication, status: 'succeeded' }]
  assert.match(assessScheduledRun(occurrence, execution)[1].detail, /已保存到指定产出目录/)
})

test('settlement requires complete goals and matching confirmed evidence, not a submitted write or a legacy receipt', () => {
  const occurrence = structuredClone(run)
  occurrence.input.goal = `${fileClause}; email a@example.com`
  if (occurrence.plan.kind === 'arrangement') assert.fail('Expected employee plan')
  occurrence.plan.deliverables = [plannedReport]
  occurrence.plan.assessmentItems![0].source = fileClause
  const external = occurrence.plan.assessmentItems?.[1]
  assert.ok(external?.kind === 'external')
  external.action = 'send'
  external.includesFile = true
  const report = execution.nodes[0].finalFiles[0]
  const diagnostic = { tool: 'any_diagnostic', key: 'a'.repeat(64), status: 'not-executed', reason: 'diagnostic-rejected', impact: 'auxiliary' } as const
  const confirmed = { tool: 'qqmail_execute', key: 'b'.repeat(64), status: 'succeeded',
    delivery: { action: 'send', target: 'a@example.com', confirmation: 'confirmed', attachmentSha256: report.sha256 } } as const
  occurrence.operations = [diagnostic, confirmed]
  assert.equal(scheduledOutcomesVerified(occurrence, execution), true)
  assert.equal(scheduledOutcomesVerified({ ...occurrence, input: { ...occurrence.input, goal: `${fileClause} and email a@example.com` } }, execution), true)
  assert.deepEqual(assessScheduledRun(occurrence, execution).map(row => row.label), ['已核验', '已核验'])
  for (const operations of [
    [diagnostic, { ...confirmed, delivery: { ...confirmed.delivery, confirmation: 'submitted' as const } }],
    [diagnostic, { ...confirmed, delivery: { ...confirmed.delivery, attachmentSha256: 'c'.repeat(64) } }],
    [diagnostic, { ...confirmed, delivery: { ...confirmed.delivery, target: 'b@example.com' } }],
    [diagnostic, { ...confirmed, delivery: undefined, target: 'a@example.com', receipt: 'legacy' }],
    [diagnostic, { ...confirmed, status: 'failed' as const }],
    [diagnostic, confirmed, { ...confirmed, status: 'unknown' as const }],
    [diagnostic, confirmed, { ...diagnostic, impact: undefined, reason: 'scope-unverified' as const }],
  ]) assert.equal(scheduledOutcomesVerified({ ...occurrence, operations }, execution), false)
  assert.equal(scheduledOutcomesVerified({ ...occurrence, stopReason: 'cancelled' }, execution), false)
  assert.equal(scheduledOutcomesVerified({ ...occurrence, input: { ...occurrence.input, goal: `${occurrence.input.goal}；保存原始数据` } }, execution), false)
  const file = occurrence.plan.assessmentItems![0]
  assert.ok(file.kind === 'file')
  file.contentCheck = 'Independently verify numbers'
  assert.equal(scheduledOutcomesVerified(occurrence, execution), false)
  assert.equal(scheduledOutcomeHasBlocker({ type: 'tool_call_blocked', data: { reason: 'scope-unverified' } }), true)
  assert.equal(scheduledOutcomeHasBlocker({ type: 'tool_call_blocked', data: { reason: 'browser-redirect-unverified' } }), false)
})

test('exact recurrence metadata and conjunctions can be skipped, but never data limits or missing deliverables', () => {
  const scheduledAt = Date.parse('2026-11-26T10:05:00Z')
  if (run.plan.kind === 'arrangement') assert.fail('Expected employee plan')
  const occurrence: ScheduledOccurrence = { ...run, scheduledAt,
    input: { ...run.input, scheduledAt, timezone: 'Asia/Shanghai', recurrence: { frequency: 'daily', interval: 1 },
      goal: `每天18:05，${fileClause}，并向更新频道发布报告` },
    plan: { ...run.plan, deliverables: [plannedReport], assessmentItems: [
      { kind: 'file', title: '报告', source: fileClause, deliverableId: 'report' },
      { kind: 'external', title: '发布', source: '向更新频道发布报告', target: '更新频道', tool: 'mcp__example__publish', action: 'publish', includesFile: true },
    ] },
    operations: [{ tool: 'any_diagnostic', key: '1'.repeat(64), status: 'not-executed', impact: 'auxiliary' },
      { tool: 'mcp__example__publish', key: '2'.repeat(64), status: 'succeeded',
        delivery: { action: 'publish', target: '更新频道', confirmation: 'confirmed', attachmentSha256: 'a'.repeat(64) } }],
  }
  assert.equal(scheduledOutcomesVerified(occurrence, execution), true)
  for (const goal of ['每天18:06，生成报告，并向更新频道发布报告', '每天18:05前，生成报告，并向更新频道发布报告',
    '每天18:05的数据，生成报告，并向更新频道发布报告', '每天18:05，生成报告，并仅用当天数据向更新频道发布报告',
    '每天18:05，生成报告，但不要向更新频道发布报告', '每天18:05，生成报告，并向更新频道发布报告及保存明细',
    '每天18:05，生成报告或向更新频道发布报告']) {
    assert.equal(scheduledOutcomesVerified({ ...occurrence, input: { ...occurrence.input, goal: goal.replace('生成报告', fileClause) } }, execution), false, goal)
  }
  assert.equal(scheduledOutcomesVerified({ ...occurrence, scheduledAt: scheduledAt + 60000 }, execution), false)
  assert.equal(scheduledOutcomesVerified({ ...occurrence, input: { ...occurrence.input, timezone: 'UTC' } }, execution), false)
  assert.equal(scheduledOutcomesVerified({ ...occurrence, input: { ...occurrence.input, recurrence: { frequency: 'daily', interval: 2 } } }, execution), false)
})

test('a planned attachment must reference a specific accepted file when multiple files are produced', () => {
  const occurrence = structuredClone(run)
  const logClause = '生成文件“audit.md”'
  occurrence.input.goal = `${fileClause}; ${logClause}; email a@example.com`
  if (occurrence.plan.kind === 'arrangement') assert.fail('Expected employee plan')
  occurrence.plan.deliverables = [plannedReport, { ...plannedReport, id: 'log', path: 'audit.md' }]
  occurrence.plan.assessmentItems![0].source = fileClause
  const item = occurrence.plan.assessmentItems?.[1]
  assert.ok(item?.kind === 'external')
  item.action = 'send'
  item.includesFile = true
  occurrence.plan.assessmentItems!.push({ kind: 'file', title: 'Log', source: logClause, deliverableId: 'log' })
  occurrence.operations = [
    { tool: 'diagnostic', key: '1'.repeat(64), status: 'not-executed', impact: 'auxiliary' },
    { tool: 'qqmail_execute', key: '2'.repeat(64), status: 'succeeded',
      delivery: { action: 'send', target: 'a@example.com', confirmation: 'confirmed', attachmentSha256: 'a'.repeat(64) } },
  ]
  const snapshot = structuredClone(execution)
  const [report] = snapshot.nodes[0].finalFiles
  snapshot.nodes[0].finalFiles.push({ ...report, id: 'log', path: 'audit.md', sha256: 'b'.repeat(64) })
  assert.equal(scheduledOutcomesVerified(occurrence, snapshot), false)
  item.attachment = { deliverableId: 'log' }
  assert.equal(scheduledOutcomesVerified(occurrence, snapshot), false)
  item.attachment = { deliverableId: 'report', nodeId: 'other-node' }
  assert.equal(scheduledOutcomesVerified(occurrence, snapshot), false)
  item.attachment = { deliverableId: 'report' }
  assert.equal(scheduledOutcomesVerified(occurrence, snapshot), true)
  assert.deepEqual(assessScheduledRun(occurrence, snapshot).map(row => row.label), ['已核验', '已核验', '已核验'])
  const reportItem = occurrence.plan.assessmentItems?.[0]
  assert.ok(reportItem?.kind === 'file')
  reportItem.contentCheck = 'Check every row against the original data'
  assert.equal(scheduledOutcomesVerified(occurrence, snapshot), false)
  assert.equal(assessScheduledRun(occurrence, snapshot)[0].label, '文件已验收')
})

test('file content requires a user reference bound to the planned path and the original accepted version', () => {
  const occurrence = structuredClone(run)
  const [file, send] = occurrence.plan.assessmentItems!
  assert.ok(file.kind === 'file' && send.kind === 'external')
  const report = execution.nodes[0].finalFiles[0]
  const clause = `生成文件“report.md”，文件的 SHA-256 必须为 ${report.sha256}`
  file.source = file.contentCheck = clause
  occurrence.input.goal = `${clause}；${send.source}`
  if (occurrence.plan.kind === 'arrangement') assert.fail('Expected employee plan')
  occurrence.plan.deliverables = [plannedReport]
  send.action = 'send'; send.includesFile = true
  occurrence.operations = [
    { tool: 'diagnostic', key: '1'.repeat(64), status: 'not-executed', impact: 'auxiliary' },
    { tool: 'qqmail_execute', key: '2'.repeat(64), status: 'succeeded',
      delivery: { action: 'send', target: 'a@example.com', confirmation: 'confirmed', attachmentSha256: report.sha256 } },
  ]
  assert.equal(scheduledOutcomesVerified(occurrence, execution), true)
  assert.match(assessScheduledRun(occurrence, execution)[0].detail, /SHA-256 一致/)
  for (const changed of [
    { ...report, path: 'other.md' }, { ...report, sha256: 'b'.repeat(64) },
    { ...report, snapshot: { sha256: report.sha256, size: report.size, source: 'workspace-recovery' as const } },
    { ...report, snapshot: { sha256: 'b'.repeat(64), size: report.size, source: 'confirmed' as const } },
  ]) {
    const snapshot = { nodes: [{ ...execution.nodes[0], finalFiles: [changed] }] }
    assert.equal(scheduledOutcomesVerified(occurrence, snapshot), false)
    assert.equal(assessScheduledRun(occurrence, snapshot)[0].label, '文件已验收')
  }
  const modelOnly = { ...occurrence, input: { ...occurrence.input, goal: run.input.goal } }
  assert.equal(assessScheduledRun(modelOnly, execution)[0].label, '文件已验收')
  const uncertain: ScheduledOccurrence = { ...occurrence, error: { code: 'EXECUTION_UNCERTAIN', message: 'unknown', action: 'fail', outcomeUncertain: true } }
  assert.equal(scheduledOutcomesVerified(uncertain, execution), false)
  file.contentCheck = 'Independently verify the daily numbers'
  assert.equal(scheduledOutcomesVerified(occurrence, execution), false)
  file.source = '生成今日销售统计报告'
  delete file.contentCheck
  occurrence.input.goal = `${file.source}；${send.source}`
  assert.equal(scheduledOutcomesVerified(occurrence, execution), false, 'An omitted content check cannot prove the report')
})

function dwsAttachmentEvents({ statusId = 'send-id', sendStatus = 'SUCCESS', recipient = 'person-id', path = 'report.md',
  contacts = [{ name: '张三', openDingTalkId: 'person-id' }], sizeBytes = 10, statusRun = 'node-run', digest = '',
  messageTypeArgs = ['--msg-type', 'file'], effectiveMessageType = 'file' } = {}) {
  const event = (sequence: number, type: string, data: unknown, runId = 'node-run'): TaskExecutionEvent => ({
    sequence, type, data, runId, taskId: 'task', subscriptionId: 'sub', occurredAt: sequence,
  })
  const start = (sequence: number, toolId: string, args: string[], runId?: string) => event(sequence, 'tool_execution_start', { toolId, toolName: 'dingtalk_execute', input: { args } }, runId)
  const result = (sequence: number, toolCallId: string, payload: unknown, runId?: string) => event(sequence, 'message_end', { message: {
    role: 'toolResult', toolName: 'dingtalk_execute', toolCallId, isError: false, content: [{ type: 'text', text: JSON.stringify(payload) }],
    details: { serverName: 'dingtalk', toolName: 'dingtalk_execute', isError: false, ...(toolCallId === 'send' && digest ? { scheduledAttachmentSha256: digest } : {}) },
  } }, runId)
  return [
    start(1, 'lookup', ['contact', 'user', 'search', '--query', '张三']),
    result(2, 'lookup', { success: true, result: contacts }),
    start(3, 'send', ['chat', '+messages-send', '--as', 'user', '--open-dingtalk-id', recipient, ...messageTypeArgs, '--file', path]),
    result(4, 'send', { ok: true, effectiveMessageType, file: { path, name: path.split('/').at(-1), sizeBytes },
      sendReceipt: { openTaskId: 'send-id' }, result: { success: true, result: { openTaskId: 'send-id' } } }),
    start(5, 'check', ['chat', '+messages-query-send-status', '--open-task-id', statusId], statusRun),
    result(6, 'check', { success: true, openTaskId: statusId, readyForMessageActions: true,
      result: { sendStatus, openConversationId: 'conversation-id', openMessageId: 'message-id' } }, statusRun),
  ]
}

const readEvidence = (events: TaskExecutionEvent[]) => scheduledAttachmentEvidence(events.flatMap(event => selectScheduledDeliveryEvent(event) ?? []), run.taskId)

test('required attachment uses the confirmed recipient, accepted run and exact sent digest', () => {
  const schedule = structuredClone(run)
  schedule.plan.completionRequirements = [{ kind: 'action', id: 'send', tool: 'dingtalk_execute', action: 'chat +messages-send',
    target: '张三', attachment: { deliverableId: 'report' } }]
  schedule.operations = [{ key: 'a'.repeat(64), tool: 'dingtalk_execute', status: 'succeeded', dingTalkAction: 'chat +messages-send' }]
  const evidence = readEvidence(dwsAttachmentEvents({ digest: 'a'.repeat(64) }))
  assert.equal(scheduledCompletionIssue(schedule, execution, evidence), undefined)
  schedule.operations[0]!.target = 'person-id'
  assert.equal(scheduledCompletionIssue(schedule, execution, evidence), undefined)
  schedule.operations[0]!.target = 'other-person-id'
  assert.equal(scheduledCompletionIssue(schedule, execution, evidence)?.action, 'fail')
  delete schedule.operations[0]!.target
  assert.equal(scheduledCompletionIssue(schedule, execution, [])?.action, 'fail')
  assert.equal(scheduledCompletionIssue({ ...schedule, operations: [] })?.action, 'fail')
  const operation = schedule.operations[0]
  const wrongTarget = { ...schedule, operations: [{ ...operation, target: '李四' }] }
  assert.equal(scheduledCompletionIssue(wrongTarget, execution, evidence)?.action, 'fail')
  for (const change of [{ sha256: 'b'.repeat(64) }, { nodeRunId: 'other-run' }, { target: '李四' }, { size: 11 }, { path: 'other/report.md' }]) {
    assert.equal(scheduledCompletionIssue(schedule, execution, evidence.map(item => ({ ...item, ...change })))?.action, 'fail')
  }
  schedule.operations.push({ ...operation, key: 'b'.repeat(64) })
  schedule.plan.completionRequirements.push({ ...schedule.plan.completionRequirements[0], id: 'second-send' })
  assert.equal(scheduledCompletionIssue(schedule, execution, evidence)?.action, 'fail')
})

test('legacy run displays both accepted files, the matching send, and unverified content without reclassifying', () => {
  const legacy: ScheduledOccurrence = { ...run, status: 'failed', plan: { ...run.plan, assessmentItems: undefined },
    operations: [{ key: 'a'.repeat(64), tool: 'dingtalk_execute', status: 'succeeded' },
      { key: 'b'.repeat(64), tool: 'diagnostic', status: 'not-executed', impact: 'auxiliary' }] }
  const snapshot = structuredClone(execution)
  const report = snapshot.nodes[0].finalFiles[0]
  snapshot.nodes[0].finalFiles.push({ ...report, id: 'delivery-status', path: 'delivery_status.md', size: 9 })
  const records = dwsAttachmentEvents({ messageTypeArgs: [] })
  const evidence = readEvidence(records)
  assert.equal(evidence.length, 1)
  assert.deepEqual(scheduledDeliveryRunIds(legacy, snapshot), ['node-run'])
  assert.deepEqual(scheduledDeliveryRunIds({ ...legacy, status: 'running' }, snapshot), [])
  assert.equal(assessScheduledRun({ ...legacy, status: 'running' }, snapshot, evidence).length, 0)
  assert.match(assessScheduledRun(legacy, snapshot, [], true)[2].detail, /正在读取/)
  const rows = assessScheduledRun(legacy, snapshot, [...evidence, ...evidence])
  assert.deepEqual(rows.map(row => [row.title, row.label]), [
    ['report.md', '文件已验收'], ['delivery_status.md', '文件已验收'], ['文件发送', '平台已确认发送'], ['任务内容要求', '待核验'],
  ])
  assert.match(rows[2].detail, /report\.md 已发送给张三.*未记录发送时的文件哈希/)
  assert.equal(scheduledOutcomesVerified(legacy, snapshot), false)
  assert.equal(legacy.status, 'failed')
  for (const mismatched of [
    dwsAttachmentEvents({ messageTypeArgs: [], sizeBytes: 11 }),
    dwsAttachmentEvents({ messageTypeArgs: [], path: 'different/report.md' }),
    dwsAttachmentEvents({ messageTypeArgs: [], digest: 'f'.repeat(64) }),
    records.map(event => ({ ...event, runId: 'different-run' })),
  ]) assert.equal(assessScheduledRun(legacy, snapshot, readEvidence(mismatched))[2].label, '待核验')
})

test('implicit file sends require conclusive file and status results', () => {
  const records = dwsAttachmentEvents({ messageTypeArgs: [], digest: 'a'.repeat(64) })
  assert.equal(readEvidence(records).length, 1)
  const args = (records[2].data as { input: { args: string[] } }).input.args
  assert.equal(scheduledDingTalkAttachmentPath(args), undefined)
  for (const bad of [
    dwsAttachmentEvents({ messageTypeArgs: [], effectiveMessageType: 'text' }),
    dwsAttachmentEvents({ messageTypeArgs: [], sendStatus: 'PROCESSING' }),
    dwsAttachmentEvents({ messageTypeArgs: [], recipient: 'wrong-recipient' }),
    dwsAttachmentEvents({ messageTypeArgs: [], statusId: 'wrong-receipt' }),
    dwsAttachmentEvents({ messageTypeArgs: ['--msg-type', 'text'] }),
    dwsAttachmentEvents({ messageTypeArgs: ['--msg-type'] }),
    dwsAttachmentEvents({ messageTypeArgs: ['--text', 'message'] }),
    dwsAttachmentEvents({ messageTypeArgs: ['--conversation-id', 'different-conversation'] }),
    records.slice(0, -1),
  ]) assert.deepEqual(readEvidence(bad), [])
})

test('verifies historical DingTalk delivery from matching tool results, not from assistant prose or submission alone', () => {
  const schedule = structuredClone(run)
  schedule.plan.assessmentItems = [
    { kind: 'file', title: 'Report', source: '生成统计报告', deliverableId: 'report', contentCheck: '复核数字' },
    { kind: 'external', title: 'Send', source: '通过钉钉向张三发送生成的报告', includesFile: true },
  ]
  schedule.operations = [{ key: 'a'.repeat(64), tool: 'dingtalk_execute', dingTalkAction: 'chat +messages-send', status: 'succeeded' }]
  const read = (events: TaskExecutionEvent[]) => scheduledAttachmentEvidence(events.flatMap(event => selectScheduledDeliveryEvent(event) ?? []), schedule.taskId)
  assert.deepEqual(scheduledDeliveryRunIds(schedule, execution), ['node-run'])
  assert.deepEqual(scheduledDeliveryRunIds({ ...schedule, status: 'running' }, execution), [])
  assert.match(assessScheduledRun(schedule, execution, [], true)[1].detail, /正在读取/)
  const records = dwsAttachmentEvents()
  const rows = assessScheduledRun(schedule, execution, read(records))
  assert.deepEqual(rows.map(row => row.label), ['文件已验收', '平台已确认发送'])
  assert.match(rows[1].detail, /report\.md 已发送给张三，不代表已读/)
  for (const bad of [dwsAttachmentEvents({ statusId: 'other-task' }), dwsAttachmentEvents({ sendStatus: 'PROCESSING' }),
    dwsAttachmentEvents({ statusRun: 'other-run' }), dwsAttachmentEvents({ recipient: 'other-person' }),
    dwsAttachmentEvents({ path: 'other/report.md' }), dwsAttachmentEvents({ sizeBytes: 11 }),
    dwsAttachmentEvents({ contacts: [{ name: '张三', openDingTalkId: 'person-id' }, { name: '张三', openDingTalkId: 'other-person' }] }),
    [...records.slice(0, -1), { ...records[5], data: { message: { role: 'assistant', content: [{ type: 'text', text: 'SUCCESS' }] } } }],
    records.map(event => ({ ...event, taskId: 'other-task' })),
  ]) {
    assert.equal(assessScheduledRun(schedule, execution, read(bad))[1].label, '待核验')
  }
  schedule.plan.assessmentItems[1].source = '通过钉钉向小张三发送生成的报告'
  assert.equal(assessScheduledRun(schedule, execution, read(records))[1].label, '待核验')
  assert.equal(schedule.status, 'completed')
})

test('DingTalk send status and local file digest do not prove the uploaded version', () => {
  const schedule = structuredClone(run)
  schedule.input.goal = `${fileClause}；通过钉钉向张三发送报告`
  if (schedule.plan.kind === 'arrangement') assert.fail('Expected employee plan')
  schedule.plan.deliverables = [plannedReport]
  schedule.plan.assessmentItems = [
    { kind: 'file', title: 'Report', source: fileClause, deliverableId: 'report' },
    { kind: 'external', title: 'Send', source: '通过钉钉向张三发送报告', includesFile: true,
      tool: 'dingtalk_execute', action: 'chat +messages-send', target: '张三' },
  ]
  schedule.operations = [
    { key: 'a'.repeat(64), tool: 'dingtalk_execute', dingTalkAction: 'chat +messages-send', status: 'succeeded' },
    { key: 'b'.repeat(64), tool: 'dingtalk_execute', dingTalkAction: 'aitable psql', status: 'not-executed', reason: 'read-diagnostic-rejected' },
  ]
  const digest = execution.nodes[0].finalFiles[0].sha256
  const read = (events: TaskExecutionEvent[]) => scheduledAttachmentEvidence(events.flatMap(event => selectScheduledDeliveryEvent(event) ?? []), schedule.taskId)
  assert.match(assessScheduledRun(schedule, execution, read(dwsAttachmentEvents({ digest })))[1].detail, /尚未核验上传的文件版本/)
  assert.equal(scheduledOutcomesVerified(schedule, execution), false)
  assert.equal(assessScheduledRun(schedule, execution, read(dwsAttachmentEvents({ digest: 'f'.repeat(64) })))[1].label, '待核验')
  assert.equal(assessScheduledRun(schedule, execution, read(dwsAttachmentEvents({ digest, sendStatus: 'PROCESSING' })))[1].label, '待核验')
})
