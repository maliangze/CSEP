import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ArrangementTranscriptView } from './ArrangementTranscript'
import type { WorkItem } from '../../../features/enterprise/types'
import { buildArrangementTranscript } from '../../../features/enterprise/arrangement-transcript'
import type { TaskExecutionEvent } from '../../../shared/types'

const work: WorkItem = {
  id: 'task', title: 'Report', goal: 'Original user goal', kind: 'flow', workType: { state: 'resolved', kind: 'arrangement' },
  status: 'running', isActive: true, progress: 0, currentEmployeeId: 'employee-a', currentEmployeeName: 'Alice',
  steps: ['a', 'b', 'c'].map(id => ({ id, title: `Node ${id}`, employeeId: `employee-${id}`, employeeName: `Employee ${id}`,
    input: 'INTERNAL PROMPT', output: '', dependsOn: [], needsConfirm: false, state: id === 'c' ? 'done' : 'running' })),
  nextUserAction: null, createdAt: 1, startedAt: 2, completedAt: null, updatedAt: 3, participants: [], deliverables: [],
  timeline: [], messages: [{ id: 'secret', role: 'user', content: 'REPAIR PROMPT', createdAt: 3 }], activities: [],
  sharedContext: { goal: '', confirmedInputs: [], previousResults: [], userNotes: [] }, stopReason: null, workDir: null,
}

function render(events: TaskExecutionEvent[] = [], props: Partial<React.ComponentProps<typeof ArrangementTranscriptView>> = {}) {
  const previous = Reflect.get(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { configurable: true, value: React })
  try {
    return renderToStaticMarkup(React.createElement(ArrangementTranscriptView, { work, employees: [],
      nodes: buildArrangementTranscript(work.steps, events), busy: false, onStop: async () => true, onResults() {}, ...props }))
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'React')
    else Object.defineProperty(globalThis, 'React', { configurable: true, value: previous })
  }
}

describe('arrangement process interface', () => {
  it('shows export only when the failed attempt has a saved diagnostic and a desktop API', () => {
    const nodes = [{ step: { ...work.steps[0], state: 'failed' as const }, entries: [], diagnosticRunId: 'run-a' }]
    assert.doesNotMatch(render([], { nodes }), /导出本次诊断/)
    const onExportDiagnostic = async () => ({ success: true as const })
    assert.match(render([], { nodes, onExportDiagnostic }), /导出本次诊断/)
    assert.doesNotMatch(render([], { nodes: [{ ...nodes[0], diagnosticRunId: undefined }], onExportDiagnostic }), /导出本次诊断/)
    assert.doesNotMatch(render([], { nodes: [{ ...nodes[0], step: work.steps[0] }], onExportDiagnostic }), /导出本次诊断/)
  })
  it('replaces chat with the original task and parallel node groups', () => {
    const html = render()
    assert.match(html, /Original user goal/)
    assert.match(html, /Employee a/)
    assert.match(html, /Employee b/)
    assert.doesNotMatch(html, /REPAIR PROMPT|INTERNAL PROMPT|textarea|发送|补充说明/)
    assert.equal((html.match(/aria-expanded="true"/g) ?? []).length, 2)
    assert.equal((html.match(/aria-expanded="false"/g) ?? []).length, 1)
  })

  it('collapses long thinking, decorates tools and never renders submission JSON', () => {
    const events = [
      { eventType: 'thinking_delta', text: 'Thinking '.repeat(30) },
      { eventType: 'turn_start' },
      { eventType: 'thinking_delta', text: '   ' },
      { eventType: 'text_delta', text: '{"nodeId":"a","finalDeliverables":[]}' },
      { eventType: 'tool_execution_start', toolId: 'read', toolName: 'read',
        input: { path: 'private-dir/report.md' } },
      { eventType: 'tool_execution_start', toolId: 'ding', toolName: 'dingtalk_execute' },
      { eventType: 'tool_execution_end', toolId: 'ding', success: false },
    ].map((data, sequence) => ({ taskId: 'task', runId: 'parent', subscriptionId: 'owner', sequence, occurredAt: sequence,
      type: 'arrangement_node_progress', data: { ...data, nodeId: 'a', nodeRunId: 'run-a' } }))
    const html = render(events)
    assert.match(html, /<details class="ent-transcript-thinking">/)
    assert.equal((html.match(/思考过程/g) ?? []).length, 1)
    assert.doesNotMatch(html, /<details[^>]*open|finalDeliverables|nodeId/)
    assert.match(html, /<strong>正在读取文件<\/strong>/)
    assert.match(html, /class="ent-conversation-arguments" id="[^"]+" hidden=""><code>read<\/code><span>调用参数<\/span><pre>[\s\S]*?（已隐藏）/)
    assert.doesNotMatch(html, /private-dir/)
    assert.match(html, /aria-expanded="false"[^>]*>.*?<strong>执行钉钉操作<\/strong>.*?<\/button><small>失败<\/small><p class="ent-conversation-operation-issue">.*?未记录更具体的原因/)
    assert.match(html, /进行中/)
  })

  it('updates the same send description from approval through confirmed delivery', () => {
    const events = [
      { eventType: 'tool_execution_start', toolId: 'send', toolName: 'dingtalk_execute',
        toolDetail: { sendTo: 'person', target: '张三', summary: '给张三发送库存日报' } },
      { eventType: 'approval_requested', toolId: 'send', requestId: 'confirm' },
      { eventType: 'approval_resolved', toolId: 'send', requestId: 'confirm', approved: true },
      { eventType: 'tool_execution_end', toolId: 'send', success: true, deliveryConfirmation: 'submitted' },
      { eventType: 'tool_execution_end', toolId: 'check', toolName: 'dingtalk_execute', success: true, confirmedToolId: 'send' },
    ].map((data, sequence) => ({ taskId: 'task', runId: 'parent', subscriptionId: 'owner', sequence, occurredAt: sequence,
      type: 'arrangement_node_progress', data: { ...data, nodeId: 'a', nodeRunId: 'run-a' } }))
    assert.match(render(events.slice(0, 1)), /正在给张三发送库存日报/)
    assert.match(render(events.slice(0, 2)), /等待确认给张三发送库存日报/)
    assert.match(render(events.slice(0, 4)), /送达待确认/)
    const completed = render(events)
    assert.match(completed, /<strong>给张三发送库存日报<\/strong><span class="sr-only">已完成<\/span>/)
    assert.doesNotMatch(completed, /送达待确认|<small>已完成/)
  })

  it('explains calls to an extension and retains known connector errors', () => {
    const events = [
      { eventType: 'tool_execution_start', toolId: 'extension', toolName: 'mcp__warehouse__lookup',
        toolDetail: { label: '查找仓库库存', purpose: '核对缺货清单' } },
      { eventType: 'tool_execution_end', toolId: 'extension', success: false, connectorReason: 'permission-denied' },
    ].map((data, sequence) => ({ taskId: 'task', runId: 'parent', subscriptionId: 'owner', sequence, occurredAt: sequence,
      type: 'arrangement_node_progress', data: { ...data, nodeId: 'a', nodeRunId: 'run-a' } }))
    assert.match(render(events.slice(0, 1)), /正在查找仓库库存<\/strong>/)
    assert.doesNotMatch(render(events), /用于|核对缺货清单/)
    assert.match(render(events), /当前连接器账号没有执行这项操作的权限/)
  })

  it('uses saved lookup actions for older calls with a repeated send summary', () => {
    const events = [
      { toolId: 'read', toolName: 'read', toolDetail: { summary: '读取库存表', target: 'products.txt', purpose: '写入商品名称' } },
      { toolId: 'schema', toolName: 'dingtalk_schema', toolDetail: { summary: '给马良泽发送消息' } },
      { toolId: 'reference', toolName: 'feishu_reference', toolDetail: { summary: '给马良泽发送消息' } },
      { toolId: 'send', toolName: 'dingtalk_execute', toolDetail: { summary: '给马良泽发送消息', sendTo: 'recipient' } },
      { toolId: 'check', toolName: 'dingtalk_execute', toolDetail: { summary: '给马良泽发送消息', label: '查询钉钉消息的发送状态' } },
    ].map((data, sequence) => ({ taskId: 'task', runId: 'parent', subscriptionId: 'owner', sequence, occurredAt: sequence,
      type: 'arrangement_node_progress', data: { ...data, eventType: 'tool_execution_start', nodeId: 'a', nodeRunId: 'run-a' } }))
    const html = render(events)
    assert.match(html, /正在读取文件<\/strong>/)
    assert.match(html, /正在查看钉钉操作的参数<\/strong>/)
    assert.match(html, /正在阅读飞书操作说明<\/strong>/)
    assert.match(html, /正在查询钉钉消息的发送状态<\/strong>/)
    assert.equal((html.match(/给马良泽发送消息/g) ?? []).length, 1)
    assert.doesNotMatch(html, /products\.txt|用于|写入商品名称|准备给/)
  })

  it('displays each action with its own state across parallel nodes', () => {
    const events = [
      { nodeId: 'a', eventType: 'tool_execution_start', toolId: 'read', toolName: 'read',
        toolDetail: { label: '读取 测试.md', summary: '读取报表' } },
      { nodeId: 'b', eventType: 'tool_execution_start', toolId: 'calc', toolName: 'run_python', toolDetail: { summary: '计算三笔金额的总额' } },
      { nodeId: 'a', eventType: 'tool_execution_end', toolId: 'read', success: true },
      { nodeId: 'a', eventType: 'tool_execution_start', toolId: 'save', toolName: 'write', toolDetail: { summary: '保存汇总表' } },
    ].map((data, sequence) => ({ taskId: 'task', runId: 'parent', subscriptionId: 'owner', sequence, occurredAt: sequence,
      type: 'arrangement_node_progress', data: { ...data, nodeRunId: `run-${data.nodeId}` } }))
    const html = render(events)
    assert.match(render(events.slice(0, 1)), /正在读取 测试\.md<\/strong>.*?<small>进行中/)
    assert.match(html, /读取 测试\.md<\/strong><span class="sr-only">已完成<\/span>/)
    assert.doesNotMatch(html, /读取报表/)
    assert.match(html, /正在计算三笔金额的总额<\/strong>.*?<small>进行中/)
    assert.match(html, /正在保存汇总表<\/strong>.*?<small>进行中/)
  })

  it('keeps results below the collapsed node history without a separate card', () => {
    const step = work.steps[2]
    const completed = { ...work, isActive: false, status: 'completed' as const, steps: [step] }
    const scheduled = { ...completed,
      scheduledOrigin: { definitionId: 'definition', occurrenceId: 'occurrence' } }
    for (const item of [completed, scheduled]) {
      const html = render([], { work: item, nodes: [{ step, entries: [], resultSummary: '2026-12-21\n当天无开奖' }],
        scheduledStatus: item === scheduled ? '已完成' : undefined })
      assert.match(html, /aria-expanded="false"/)
      assert.match(html, /ent-transcript-node-body" hidden[^>]*><\/div><div class="ent-transcript-reply ent-transcript-node-result">[\s\S]*2026-12-21\s+当天无开奖/)
      assert.doesNotMatch(html, /ent-transcript-result|aria-label="本次执行结果"/)
    }
  })

  it('shows the failed node reason without opening its process', () => {
    const step = { ...work.steps[0], state: 'failed' as const }
    const failed = render([], { work: { ...work, isActive: false, status: 'failed' },
      nodes: [{ step, entries: [], failureReason: '所需网页无法访问' }] })
    assert.match(failed, /aria-expanded="false"/)
    assert.match(failed, /ent-transcript-node-body" hidden[^>]*><\/div><p class="ent-transcript-failed ent-transcript-node-result">所需网页无法访问/)
    assert.doesNotMatch(failed, /ent-transcript-result|aria-label="本次执行结果"/)
  })

  it('reports an interrupted send with no receipt as unconfirmed in the tool history', () => {
    const step = { ...work.steps[0], state: 'failed' as const }
    const nodes = buildArrangementTranscript([step], [{
      taskId: 'task', runId: 'parent', subscriptionId: 'owner', sequence: 1, occurredAt: 1, type: 'arrangement_node_progress',
      data: { nodeId: 'a', nodeRunId: 'run-a', eventType: 'tool_execution_start', toolId: 'send', toolName: 'dingtalk_execute',
        toolDetail: { sendTo: 'person', target: '张三', summary: '给张三发送库存日报' } },
    }])
    const html = render([], { work: { ...work, isActive: false, status: 'paused' }, nodes })
    assert.match(html, /ent-conversation-operation unconfirmed.*<strong>给张三发送库存日报，结果待核实<\/strong>.*<small>待核实<\/small>/)
  })

  it('renders model text without the answer-copy action', () => {
    const html = render([{ taskId: 'task', runId: 'parent', subscriptionId: 'owner', sequence: 1, occurredAt: 1,
      type: 'arrangement_node_progress', data: { nodeId: 'a', nodeRunId: 'run-a', eventType: 'text_delta', text: 'A visible answer' } }])
    assert.match(html, /A visible answer/)
    assert.doesNotMatch(html, /复制回答/)
  })

  it('shows the elapsed time only for a long script call, without exposing its result', () => {
    const events = [
      { eventType: 'tool_execution_start', toolId: 'script', toolName: 'run_python' },
      { eventType: 'tool_execution_end', toolId: 'script', success: true, result: 'PRIVATE OUTPUT' },
    ].map((data, sequence) => ({ taskId: 'task', runId: 'parent', subscriptionId: 'owner', sequence, occurredAt: 1 + sequence * 125_000,
      type: 'arrangement_node_progress', data: { ...data, nodeId: 'a', nodeRunId: 'run-a' } }))
    const html = render(events)
    assert.match(html, /Python 脚本/)
    assert.match(html, /调用用时 00:02:05/)
    assert.doesNotMatch(html, /<small>已完成/)
    assert.doesNotMatch(html, /PRIVATE OUTPUT/)
  })

  it('submits arrangement termination directly without an inline confirmation step', () => {
    const html = render()
    assert.match(html, /终止<\/button>/)
    assert.doesNotMatch(html, /确认终止编排|确认终止|终止原因/)
  })
})
