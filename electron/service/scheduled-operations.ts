import { createHash } from 'node:crypto'
import type { ScheduledCompletionRequirement, ScheduledDefinition, ScheduledIssue, ScheduledOccurrence, ScheduledOperation, ScheduledOrigin } from '../../src/shared/scheduled-tasks'
import { scheduledDeliveryReceiptSchema } from '../../src/shared/scheduled-tasks'
import { scheduledFilePublicationTool, scheduledCompletionIssue } from '../../src/shared/scheduled-assessment'
import { scheduledWechatSubmittedCode } from '../../src/shared/scheduled-wechat-delivery'
import type { ScheduledRepository } from '../data/scheduled-task-store'
import type { TaskOwnerScope } from '../data/scope-path'
import type { ConnectorCommandResult, ScheduledToolExecution } from '../domain/connectors'
import { ConnectorInputError } from '../domain/connectors'
import { scheduledWechatFileTargets, scheduledWechatItemKey, type ScheduledWechatItem } from '../domain/scheduled-wechat-delivery'
import { WECHAT_SEND_TOOL } from '../../src/shared/wechat-connector'
export { scheduledFilePublicationTool }

export function scheduledEffectsAuthorized(run: ScheduledOccurrence, definition: ScheduledDefinition | undefined): boolean {
  if (!definition || definition.deleted) return false
  // A manual retry is authorized against the definition revision observed
  // when queued, without resuming a paused schedule or changing its settings.
  return run.manualRetry ? definition.revision === run.manualRetry.definitionRevision
    : definition.pausedAt == null && definition.revision === run.revision
}

function operationIdentity(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
}

export async function trackScheduledFilePublication(options: {
  repository: ScheduledRepository; scope: TaskOwnerScope; run: ScheduledOccurrence; name: string;
  guard(): void; publish(reconcileOnly?: boolean): Promise<void>; isUncertain(error: unknown): boolean;
}): Promise<void> {
  const { repository, scope, run, name, guard, publish, isUncertain } = options
  const key = createHash('sha256').update(JSON.stringify([scheduledFilePublicationTool, run.input.outputDirectory?.identity, name.normalize('NFC').toLowerCase()])).digest('hex')
  const find = (data: Awaited<ReturnType<ScheduledRepository['read']>>) => data.occurrences.find(item => item.id === run.id && item.revision === run.revision)
  const started = await repository.update(scope, data => {
    guard()
    const current = find(data)
    if (!current || !['running', 'launching', 'waiting_approval', 'cancelling'].includes(current.status)) throw new Error('Scheduled publication is not active.')
    const operations = current.operations ??= []
    const existing = operations.find(item => item.key === key)
    if (existing) return existing.status
    if (operations.length >= 256) throw new Error('Scheduled operation limit reached.')
    const status = current.stopReason ? 'not-executed' : 'submitting'
    operations.push({ key, tool: scheduledFilePublicationTool, ...(/^[^\p{Cc}\p{Bidi_Control}]{1,256}$/u.test(name) ? { target: name } : {}),
      status, ...(current.stopReason ? { reason: 'cancelled' } : {}) })
    return status === 'submitting' ? 'started' : status
  })
  if (started !== 'started' && started !== 'submitting') return
  let result: Pick<ScheduledOperation, 'status' | 'reason'>
  try {
    await publish(started === 'submitting')
    result = { status: 'succeeded' }
  } catch (error) {
    result = started === 'submitting' || isUncertain(error)
      ? { status: 'unknown', reason: 'submission-uncertain' }
      : { status: 'not-executed', reason: 'file-not-published' }
  }
  await repository.update(scope, data => {
    guard()
    const entry = find(data)?.operations?.find(item => item.key === key && item.status === 'submitting')
    if (!entry) throw new Error('Scheduled publication no longer active.')
    Object.assign(entry, result)
  })
}

function reasonForResult(result: ConnectorCommandResult): ScheduledOperation['reason'] {
  return result.scheduledReason ?? (result.executionUncertain ? 'submission-uncertain' : result.notExecuted ? 'not-attempted' : result.isError ? 'platform-rejected' : undefined)
}

type Condition = NonNullable<Extract<ScheduledCompletionRequirement, { kind: 'action' }>['when']>

function evaluateCondition(data: unknown, condition: Condition): boolean | undefined {
  for (const part of condition.path) {
    if (!data || typeof data !== 'object' || !Object.hasOwn(data, part)) return
    data = (data as Record<string, unknown>)[part]
  }
  const { operator, value } = condition
  if (typeof data !== typeof value || (typeof data === 'object' && data !== null)) return
  if (operator === 'eq' || operator === 'ne') return operator === 'eq' ? data === value : data !== value
  if (typeof data !== 'number' || !Number.isFinite(data) || typeof value !== 'number') return
  return operator === 'lt' ? data < value : operator === 'lte' ? data <= value : operator === 'gt' ? data > value : data >= value
}

function conditionAllowsSubmission(run: ScheduledOccurrence, tool: string, action?: string, target?: string): boolean {
  const actions = run.plan?.completionRequirements?.filter(item => item.kind === 'action') ?? []
  if (!actions.some(item => item.when)) return true
  // A different command or destination must not bypass a conditional action.
  const candidates = actions.filter(item => item.tool === tool && item.action === action && item.target === target)
  return candidates.length > 0 && candidates.every(item => {
    if (!item.when) return true
    const queryId = item.when.queryId
    return run.queryEvidence?.some(query => query.id === queryId &&
      query.conditions.some(condition => condition.actionId === item.id && condition.met)) === true
  })
}

export function scheduledOperationIssue(run: ScheduledOccurrence, workCompleted = false): ScheduledIssue | undefined {
  if (run.operations?.some(item => item.status === 'unknown' || item.status === 'submitting')) {
    return { code: 'SCHEDULED_OPERATION_UNKNOWN', action: 'fail', outcomeUncertain: true, message: '外部操作结果无法确认，本次未自动重发。' }
  }
  if (run.operations?.some(item => item.reason === 'website-authentication-required')) {
    return { code: 'SCHEDULED_WEBSITE_AUTH_REQUIRED', action: 'fail', message: '网站需要登录或人工验证。请在客户端浏览器完成后重试本次执行。' }
  }
  const intent = run.wechatIntent
  const sent = new Set(run.operations?.filter(item => item.tool === WECHAT_SEND_TOOL && item.status === 'succeeded').map(item => item.wechatItem).filter(Boolean))
  if (workCompleted && !run.stopReason && intent) {
    const files = intent.file ? scheduledWechatFileTargets(run.plan, intent.file) : []
    const required = [...files.map(scheduledWechatItemKey), ...(intent.text ? [scheduledWechatItemKey({ kind: 'text', body: '' })] : [])]
    if ((intent.file && !files.length) || required.some(key => !sent.has(key))) {
      const reason = run.operations?.find(item => item.tool === WECHAT_SEND_TOOL && item.status === 'not-executed' && item.reason?.startsWith('wechat-'))?.reason
      const hint = reason === 'wechat-unbound' ? '请先绑定微信。' : reason === 'wechat-rebind' ? '微信授权已失效，请重新扫码。'
        : reason === 'wechat-no-context' ? '请先在手机微信的 ClawBot 会话发一条消息。' : ''
      return { code: 'SCHEDULED_WECHAT_NOT_DELIVERED', action: 'fail', message: `工作已完成，但未成功投递到绑定微信。${hint}已生成的文件仍保留在产出结果中。` }
    }
  }
  const completion = workCompleted && !run.stopReason && run.plan ? scheduledCompletionIssue(run) : undefined
  if (completion?.action === 'fail') return completion
  const unresolved = run.operations?.filter(item => item.tool !== WECHAT_SEND_TOOL || !sent.has(item.wechatItem)) ?? []
  if (unresolved.some(item => item.status === 'failed')) {
    return { code: 'SCHEDULED_OPERATION_FAILED', action: 'fail', message: '至少一项外部操作未成功，请查看执行记录。' }
  }
  const unexecuted = unresolved.filter(item => item.status === 'not-executed')
  // A blocked redirect stays in the operation log; delivery and required work are checked separately.
  const blockedRedirect = (item: ScheduledOperation) => item.tool === 'mcp__playwright__browser_navigate' && item.reason === 'browser-redirect-unverified'
  if (unexecuted.some(item => item.reason !== 'read-diagnostic-rejected' && !blockedRedirect(item))) return {
    code: 'SCHEDULED_OPERATION_NOT_EXECUTED', action: 'fail', message: '至少一项外部操作未执行，请查看执行记录。',
  }
  if (workCompleted && !run.stopReason && intent) return {
    code: scheduledWechatSubmittedCode, action: 'warn', message: '微信接口已受理发送请求，但无法确认微信会话是否收到。请在微信中核对，不要连续重试。',
  }
  if (completion) return completion
  if (unexecuted.some(item => item.reason === 'read-diagnostic-rejected')) return {
    code: 'SCHEDULED_READ_DIAGNOSTIC_REJECTED', action: 'warn', message: '工作成果已交付，但一项表格 SQL 排查未执行，请查看报告中的统计限制。',
  }
}

export class ScheduledOperations {
  constructor(private readonly repository: ScheduledRepository, private readonly currentScope: () => TaskOwnerScope | null) {}

  bind(scope: TaskOwnerScope, origin: ScheduledOrigin, taskId: string, planHash: string): ScheduledToolExecution {
    const currentOwner = () => {
      const current = this.currentScope()
      return current?.memberId === scope.memberId && current.enterpriseId === scope.enterpriseId
    }
    const occurrence = (data: Awaited<ReturnType<ScheduledRepository['read']>>) => data.occurrences.find(run =>
      run.id === origin.occurrenceId && run.definitionId === origin.definitionId && run.taskId === taskId && `${run.id}:${run.revision}` === planHash)
    const active = (data: Awaited<ReturnType<ScheduledRepository['read']>>, signal?: AbortSignal, tool?: string) => {
      const run = occurrence(data)
      const definition = data.definitions.find(item => item.id === origin.definitionId)
      if (!currentOwner() || signal?.aborted || !run || run.stopReason || !['launching', 'running'].includes(run.status) ||
          !definition || !scheduledEffectsAuthorized(run, definition) ||
          run.operations?.some(item => item.reason === 'website-authentication-required')) return undefined
      if (tool === WECHAT_SEND_TOOL && (run.input.mode === 'empty-text' || definition.input.mode === 'empty-text' ||
          !run.wechatIntent || run.input.goal !== definition.input.goal || JSON.stringify(run.wechatIntent) !== JSON.stringify(definition.wechatIntent))) return undefined
      return run
    }
    const recordBlocked: NonNullable<ScheduledToolExecution['recordBlocked']> = async (tool, reason, browserHttpStatus) => {
      const safeTool = /^[a-z0-9_]{1,120}$/i.test(tool) ? tool : 'scheduled_unsupported_tool'
      const key = createHash('sha256').update(JSON.stringify(['scheduled-blocked', safeTool, reason])).digest('hex')
      await this.repository.update(scope, data => {
        const run = occurrence(data)
        if (!currentOwner() || !run || !['launching', 'running', 'cancelling'].includes(run.status)) return
        const operations = run.operations ??= []
        if (operations.length < 256 && !operations.some(item => item.key === key)) operations.push({
          key, tool: safeTool, status: 'not-executed', reason,
          ...(browserHttpStatus !== undefined ? { browserHttpStatus } : {}),
        })
      })
    }
    const authorizedWechat = (data: Awaited<ReturnType<ScheduledRepository['read']>>, signal?: AbortSignal, item?: ScheduledWechatItem) => {
      const run = active(data, signal, WECHAT_SEND_TOOL)
      if (!run || !item) return run
      const intent = run.wechatIntent!
      if (item.kind === 'text' && (intent.text === 'summary' || (intent.text && intent.text.literal === item.body))) return run
      if (item.kind === 'file' && intent.file && scheduledWechatFileTargets(run.plan, intent.file).some(target => target.nodeId === item.nodeId && target.fileId === item.fileId)) return run
      return undefined
    }
    const recordQuery: NonNullable<ScheduledToolExecution['recordQuery']> = async (tool, action, result, signal) => {
      if (!currentOwner() || signal?.aborted) return
      if (tool === 'dingtalk_execute' && !action?.startsWith('aitable record ') && action !== 'aitable psql') return
      const snapshot = active(await this.repository.read(scope), signal)
      const requirements = snapshot?.plan?.completionRequirements ?? []
      const queries = requirements.filter(item => item.kind === 'query' && item.tool === tool && (!item.action || item.action === action))
      if (!queries.length) return
      if (result.isError || result.notExecuted || result.executionUncertain || result.connectorFailure || !result.text.trim()) {
        await this.repository.update(scope, data => {
          const run = active(data, signal)
          if (run?.queryEvidence) run.queryEvidence = run.queryEvidence.filter(entry => !queries.some(query => query.id === entry.id))
        })
        return
      }
      let json: unknown
      try { json = JSON.parse(result.text) } catch { /* Plain text cannot satisfy a structured condition. */ }
      const key = createHash('sha256').update(JSON.stringify([tool, action, result.text])).digest('hex')
      await this.repository.update(scope, data => {
        const run = active(data, signal)
        if (!run) return
        const evidence = run.queryEvidence ??= []
        const query = queries.find(item => !evidence.some(entry => entry.id === item.id)) ?? queries[0]
        const conditions = requirements.flatMap(item => {
          if (item.kind !== 'action' || item.when?.queryId !== query.id) return []
          const met = evaluateCondition(json, item.when)
          return met === undefined ? [] : [{ actionId: item.id, met }]
        })
        run.queryEvidence = [...evidence.filter(entry => entry.id !== query.id), { id: query.id, key, conditions }]
      })
    }
    return { isActive: async signal => !!active(await this.repository.read(scope), signal), recordQuery,
      canSendWechat: async (signal, item) => !!authorizedWechat(await this.repository.read(scope), signal, item), recordBlocked, issue: async workCompleted => {
      if (!currentOwner()) throw new Error('Scheduled operation owner changed.')
      const run = occurrence(await this.repository.read(scope))
      if (!currentOwner() || !run) throw new Error('Scheduled operation occurrence unavailable.')
      return scheduledOperationIssue(run, workCompleted)
    }, submit: async (tool, operation, signal, invoke) => {
      const item = operation.wechatItem
      const wechatItem = tool === WECHAT_SEND_TOOL && item ? scheduledWechatItemKey(item) : undefined
      const authorized = (data: Awaited<ReturnType<ScheduledRepository['read']>>) => tool === WECHAT_SEND_TOOL
        ? item && authorizedWechat(data, signal, item) : active(data, signal, tool)
      const key = createHash('sha256').update(JSON.stringify([tool, operation.identity], operationIdentity)).digest('hex')
      const replayKey = operation.replayIdentity && createHash('sha256').update(JSON.stringify([tool, ...operation.replayIdentity])).digest('hex')
      const target = operation.target && /^[^\p{Cc}\p{Bidi_Control}]{1,256}$/u.test(operation.target) ? operation.target : undefined
      const action = operation.dingTalkAction ?? operation.action
      const entry = { key, tool, ...(wechatItem ? { wechatItem } : {}), ...(target ? { target } : {}), ...(operation.dingTalkAction ? { dingTalkAction: operation.dingTalkAction } : {}) }
      const started = await this.repository.update(scope, data => {
        const run = authorized(data)
        if (!run) return 'inactive'
        if (!conditionAllowsSubmission(run, tool, action, target)) return 'condition-not-met'
        const operations = run.operations ??= []
        const existing = operations.find(item => item.key === key)
        if (wechatItem && operations.some(item => item.wechatItem === wechatItem && item.status === 'succeeded' && item.key !== key)) return 'already-delivered'
        if (wechatItem && operations.some(item => item.wechatItem === wechatItem && (item.status === 'unknown' || item.status === 'submitting'))) return 'unknown'
        // User-initiated runs may resubmit; deduplication within the new run still applies.
        if (!run.manualRetry && replayKey && (!existing || existing.reason === 'previous-submission-uncertain') && data.occurrences.some(other =>
          other.id !== run.id && other.definitionId === run.definitionId && other.operations?.some(item =>
            item.replayKey === replayKey && (item.status === 'unknown' || item.status === 'submitting')))) {
          if (!existing && operations.length < 256) operations.push({ ...entry, status: 'not-executed', reason: 'previous-submission-uncertain' })
          return 'previous-submission-uncertain'
        }
        if (existing?.reason === 'previous-submission-uncertain' ||
            existing?.status === 'not-executed' && existing.reason === 'connection-unavailable') operations.splice(operations.indexOf(existing), 1)
        else if (existing) return existing.status === 'submitting' ? 'unknown'
          : existing.status === 'not-executed' && (existing.reason === 'read-diagnostic-rejected' || existing.reason === 'diagnostic-rejected') ? existing.reason : existing.status
        // A separate explicit recipient can still be served. Do not assume that
        // writes to the same recipient, or writes with no recipient, are independent.
        if (operations.some(item => (item.status === 'unknown' || item.status === 'submitting') &&
          (!entry.target || !item.target || item.tool !== entry.tool || item.target === entry.target))) return 'blocked-by-uncertain'
        if (operations.length >= 256) return 'limit'
        operations.push({ ...entry, ...(replayKey ? { replayKey } : {}), status: 'submitting' })
        return 'started'
      })
      if (started !== 'started') return started === 'succeeded'
        ? { text: '该操作在本次定时任务中已成功，不再重复提交。', isError: false }
        : started === 'condition-not-met' ? { text: '未核实触发条件成立，未提交该操作。请检查必要查询结果，不要改用其他方式发送。', isError: true, notExecuted: true }
        : started === 'unknown' ? { text: '先前提交结果待核实，未再次提交。', isError: true, executionUncertain: true }
        : started === 'previous-submission-uncertain' ? { text: '此前相同操作的提交结果不明，本次未重复提交。', isError: true, notExecuted: true, scheduledReason: started }
        : started === 'read-diagnostic-rejected' ? { text: '只读排查未执行：客户端不允许调试参数。', isError: true, notExecuted: true, scheduledReason: 'read-diagnostic-rejected' }
        : started === 'diagnostic-rejected' ? { text: '辅助排查未执行：请求未通过客户端校验。', isError: true, notExecuted: true, scheduledReason: 'diagnostic-rejected' }
        : started === 'blocked-by-uncertain' ? { text: '操作未执行：无法确认与先前待核实的操作相互独立。', isError: true, notExecuted: true }
        : tool === WECHAT_SEND_TOOL && started === 'inactive' ? { text: '没有匹配的微信投递授权，或本次定时任务已停止。', isError: true, notExecuted: true }
        : started === 'already-delivered' ? { text: '该微信投递项已成功发送，未重复投递。', isError: true, notExecuted: true }
        : { text: '操作未执行：本次执行已停止、已达操作上限或已有失败记录。', isError: true, notExecuted: true }

      let result: Awaited<ReturnType<typeof invoke>> = { text: '操作未执行：任务已取消或账户已变化。', isError: true, notExecuted: true, scheduledReason: 'cancelled' }
      let rejectedDiagnostic = false
      if (currentOwner() && !signal?.aborted) {
        const latest = await this.repository.read(scope).catch(() => undefined)
        const current = latest && authorized(latest)
        if (!latest) result = { text: '操作未执行：无法确认当前定时任务仍可执行。', isError: true, notExecuted: true }
        else if (current?.operations?.some(item => item.key === key && item.status === 'submitting') &&
            conditionAllowsSubmission(current, tool, action, target)) {
          try { result = await invoke() }
          catch (error) {
            rejectedDiagnostic = error instanceof ConnectorInputError && operation.diagnostic === true
            result = error instanceof ConnectorInputError ? { text: `操作未执行：${error.message}`, isError: true, notExecuted: true,
              scheduledReason: operation.readDiagnostic ? 'read-diagnostic-rejected' : rejectedDiagnostic ? 'diagnostic-rejected' : 'target-unverified' }
              : { text: '外部操作结果待核实，请勿重发。', isError: true, executionUncertain: true }
          }
        }
      }
      let delivery: ScheduledOperation['delivery']
      if (!result.isError && !result.executionUncertain && !result.notExecuted) {
        try {
          const receipt = scheduledDeliveryReceiptSchema.safeParse(result.delivery)
          if (receipt.success && (!target || receipt.data.target === target)) delivery = receipt.data
        } catch { /* Optional evidence must not affect the original operation result. */ }
      }
      try {
        await this.repository.update(scope, data => {
          if (!currentOwner()) throw new Error('Scheduled operation owner changed.')
          const entry = occurrence(data)?.operations?.find(item => item.key === key)
          if (!entry || entry.status !== 'submitting') throw new Error('Scheduled operation no longer active.')
          entry.status = result.executionUncertain ? 'unknown' : result.notExecuted ? 'not-executed' : result.isError ? 'failed' : 'succeeded'
          const reason = reasonForResult(result)
          if (reason) entry.reason = reason
          if (rejectedDiagnostic) entry.impact = 'auxiliary'
          if (delivery) entry.delivery = delivery
        })
      } catch {
        return { text: '无法保存外部操作结果，请核实后处理，不自动重发。', isError: true, executionUncertain: true }
      }
      return result
    } }
  }
}
