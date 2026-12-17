import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TaskExecutionEvent } from '../../src/shared/types'
import type { ArrangementExecutionState } from './arrangement-execution'
import { ScheduledFailureEvidence } from './scheduled-failure-evidence'

const missing = { code: 'SCHEDULED_OUTCOME_MISSING', action: 'fail', message: '未核实必要操作' } as const
const blocked: TaskExecutionEvent = { taskId: 'task', subscriptionId: 'sub', runId: 'script-run', sequence: 1,
  occurredAt: 1, type: 'scheduled_operation_failed', data: { toolName: 'scheduled_external_work' } }
const scriptReason = '当前 run_python 不支持 run_in_background 和 summarize_after 参数，脚本未启动。'

function completed(summary = scriptReason): ArrangementExecutionState {
  return { status: 'completed', failureNodeIds: [], interruptionReason: null,
    nodes: ['read', 'script'].map(nodeId => ({ nodeId, status: 'completed', attempt: 2, error: null, output: null,
      delivery: { validationAttempts: 1, issues: [], finalFiles: [], acceptedRunId: `${nodeId}-run`,
        summary: nodeId === 'read' ? '文件已读取。' : summary } })) }
}

test('only the accepted attempt marked as blocked can explain a missing scheduled action', () => {
  const evidence = new ScheduledFailureEvidence()
  evidence.observe({ ...blocked, runId: 'script-prior' })
  evidence.observe({ ...blocked, data: { toolName: 'run_python' } })
  assert.equal(evidence.explain(missing, completed()), missing)
  evidence.observe(blocked)
  assert.deepEqual(evidence.explain(missing, completed()), { ...missing, message: scriptReason })
  assert.equal(evidence.explain(missing, { ...completed(), status: 'failed' }), missing)
  for (const issue of [{ ...missing, outcomeUncertain: true as const }, { ...missing, code: 'SCHEDULED_WECHAT_NOT_DELIVERED' },
    { ...missing, action: 'warn' as const }]) assert.equal(evidence.explain(issue, completed()), issue)
})

test('specific connector evidence takes priority until a successful operation clears it', () => {
  const evidence = new ScheduledFailureEvidence()
  evidence.observe(blocked)
  const connector = (outcome: string) => evidence.observe({ ...blocked, type: 'scheduled_connector_outcome', data: { operation: 'send', outcome } })
  connector('authorization-changed')
  assert.match(evidence.explain(missing, completed()).message, /连接器账号/)
  connector('succeeded')
  assert.equal(evidence.explain(missing, completed()).message, scriptReason)
})

test('blocked summaries are bounded plain text with credentials and links removed', () => {
  const evidence = new ScheduledFailureEvidence()
  evidence.observe(blocked)
  for (const summary of ['  ', 'x'.repeat(501), '{"error":"diagnostic"}', '```log', '异常\u202e']) {
    assert.equal(evidence.explain(missing, completed(summary)), missing)
  }
  const issue = evidence.explain(missing, completed('请求失败\ntoken=private https://example.invalid/private'))
  assert.equal(issue.message, '请求失败 token=[redacted] [redacted-url]')
})
