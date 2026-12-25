import type { ScheduledOccurrence, ScheduledOperation } from '../../../shared/scheduled-tasks'
import { scheduledOperationName, scheduledOperationRows } from '../../../shared/scheduled-operation-outcome'
import { WECHAT_SEND_TOOL } from '../../../shared/wechat-connector'
import { TERMINAL_RUNS } from '../../../features/enterprise/scheduled-task-model'

const reasons: Record<NonNullable<ScheduledOperation['reason']>, string> = {
  'not-attempted': '没有提交记录',
  'scope-unverified': '无法核实任务要求的操作范围',
  cancelled: '任务已停止或执行资格已变化',
  'connection-unavailable': '定时任务绑定的连接不可用',
  'target-unverified': '未能核实目标或参数',
  'read-diagnostic-rejected': '客户端不允许调试参数，这次只读排查没有提交给钉钉',
  'diagnostic-rejected': '辅助排查未通过客户端校验，未提交给连接器',
  'browser-redirect-unverified': '跳转目标无法核实，未打开链接',
  'wechat-unbound': '尚未绑定微信', 'wechat-rebind': '微信授权失效，请重新扫码', 'wechat-no-context': '请先在微信 ClawBot 会话发一条消息',
  'platform-rejected': '连接器返回失败，未记录更具体的原因',
  'receipt-unverified': '没有可核实的成功回执',
  'submission-uncertain': '无法确认提交结果，不会自动重发',
  'previous-submission-uncertain': '此前相同操作的提交结果不明，本次未重复提交',
  'file-not-published': '文件未发布到指定目录，已生成的工作产物仍可查看',
  'interaction-required': '该步骤需要登录、验证码或人工接管，定时任务不等待',
  'authentication-required': '钉钉登录已失效，请重新连接',
  'website-authentication-required': '网站需要登录或人工验证，请在客户端浏览器完成后重试',
  'resource-not-found': '钉钉未找到目标资源，请核对资源及访问权限',
}

function visibleReceipt(operation: ScheduledOperation) {
  const receipt = operation.receipt?.trim()
  return operation.tool !== 'scheduled_file_publish' && receipt !== 'browser-action-completed' ? receipt : undefined
}

function hasUsefulSuccessDetails(operation: ScheduledOperation) {
  return !!(operation.target?.trim() || operation.delivery || visibleReceipt(operation) || operation.dingTalkAction || operation.tool === 'scheduled_file_publish' ||
    (operation.tool.startsWith('mcp__playwright__browser_') && scheduledOperationName(operation) !== '外部操作'))
}

function OperationRow({ operation, position, outcome, active }: ReturnType<typeof scheduledOperationRows>[number] & { active: boolean }) {
  const receipt = visibleReceipt(operation)
  const target = operation.tool === WECHAT_SEND_TOOL ? '已绑定微信' : operation.delivery?.target ?? operation.target
  const status = {
    submitting: active ? '正在执行' : '结果待核实',
    succeeded: outcome === 'submitted' ? '已提交'
      : operation.tool === 'scheduled_file_publish' ? '已交付' : operation.tool.startsWith('mcp__playwright__browser_') ? '网页动作已执行' : '执行成功',
    failed: '执行失败', unknown: '结果待核实', 'not-executed': '未执行',
  }[operation.status]
  return <li value={position}>
    <strong>{scheduledOperationName(operation)}
      {target ? <> · <bdi>{target}</bdi></> : null} · <span className={`ent-sch-operation-status is-${operation.status}`}>{status}</span></strong>
    {!operation.dingTalkAction && operation.tool === 'dingtalk_execute' ? <small>未记录具体钉钉动作</small> : null}
    {operation.browserHttpStatus ? <small>网页访问失败（HTTP {operation.browserHttpStatus}）</small>
      : operation.reason ? <small>{reasons[operation.reason]}</small> : null}
    {receipt ? <small>回执：<code className="ent-sch-path">{receipt}</code></small> : null}
  </li>
}

export function ScheduledOperationResults({ run }: { run: Pick<ScheduledOccurrence, 'operations' | 'status' | 'actionResults'> & Partial<Pick<ScheduledOccurrence, 'input'>> }) {
  const legacyActions = run.input?.actions?.map((action, index) => ({ action, index, result: run.actionResults?.find(item => item.index === index) }))
    .filter(({ result }) => run.status !== 'completed' || result?.status === 'succeeded' || result?.status === 'not-executed')
  const active = ['running', 'launching', 'cancelling'].includes(run.status)
  const operations = scheduledOperationRows(run).filter(row => run.status !== 'completed' || (row.outcome !== 'unknown' && !row.superseded))
  const successes = operations.filter(({ operation }) => operation.status === 'succeeded' && hasUsefulSuccessDetails(operation))
  const exceptions = operations.filter(({ operation }) => operation.status !== 'succeeded')
  if (!exceptions.length && !successes.length && !legacyActions?.length) return null
  return <section className="ent-sch-detail-card" aria-label="操作执行记录">
    <h3>操作执行记录</h3>
    {!!exceptions.length && <ol className="ent-sch-attempts ent-sch-operations" aria-label="未成功或尚未完成的操作">
      {exceptions.map(row => <OperationRow key={row.operation.key} {...row} active={active} />)}
    </ol>}
    {!!successes.length && <details className="ent-sch-operation-successes"><summary>{successes.some(row => row.outcome === 'submitted') ? '已完成或已提交的操作' : '成功操作'}（{successes.length} 项）</summary>
      <ol className="ent-sch-attempts ent-sch-operations">{successes.map(row => <OperationRow key={row.operation.key} {...row} active={active} />)}</ol>
    </details>}
    {!!legacyActions?.length && <><h4>旧版钉钉消息回执</h4><ol className="ent-sch-attempts">{legacyActions.map(({ action, index, result }) => {
      const label = result?.status === 'succeeded' ? '已发送' : result?.status === 'unknown' || (result?.status === 'submitting' && !active) ? '结果待核实'
        : result?.status === 'submitting' ? '正在提交' : result?.status === 'not-executed' || TERMINAL_RUNS.has(run.status) ? '未发送' : '待发送'
      return <li key={index}><strong>{label} · <code className="ent-sch-path">{action.targetId}</code></strong><p className="ent-sch-instruction">{action.body}</p>
        {result?.receipt && <small>回执：<code className="ent-sch-path">{result.receipt}</code></small>}</li>
    })}</ol></>}
  </section>
}
