import { useEffect, useRef, useState } from 'react'
import { FileText, Globe2, Pencil, RotateCcw, Trash2 } from 'lucide-react'
import { scheduleLoginPrefix } from '../../../shared/browser-workspace'
import { isWebsiteLoginUrl } from '../../../shared/browser-navigation'
import { BrowserWorkspacePanel, useBrowserWorkspace } from '../BrowserWorkspace'
import type { ScheduledWorkPlan, ScheduledDefinition, ScheduledOccurrence } from '../../../shared/scheduled-tasks'
import { retiredScheduledExecutionMessage, scheduledWebsiteSources } from '../../../shared/scheduled-tasks'
import { describeScheduledWechatIntent, previewScheduledWechatIntent } from '../../../shared/scheduled-wechat-delivery'
import { describeScheduledDataRange } from '../../../shared/scheduled-data-range'
import { isManualRetryStatus, manualRetryRestriction, scheduledRunRecordedAt, scheduledTaskState } from '../../../shared/scheduled-task-state'
import { ownsScheduledDefinition } from '../../../shared/scheduled-creation'
import type { EnterpriseWorkspace } from '../../../features/enterprise/useEnterpriseWorkspace'
import type { ScheduledTasksModel } from '../../../features/enterprise/use-scheduled-tasks'
import { canResumeSchedule, definitionLabel, recurrenceLabel, runActions, scheduledRunPresentation, scheduledTaskRestrictions, scheduleTime } from '../../../features/enterprise/scheduled-task-model'
import { scheduledCreationLabels } from '../../../features/enterprise/scheduled-task-home'
import { hasScheduledFullFileAccess } from '../../../shared/scheduled-tasks'
import { EmployeeFace } from '../EmployeeFace'
import { ScheduledOperationResults } from './ScheduledOperationResults'
import { ScheduledAssessment } from './ScheduledAssessment'
import { useOperationFeedback } from '../../feedback/use-operation-feedback'

function Plan({ plan }: { plan: ScheduledWorkPlan }) {
  if (plan.kind === 'arrangement') return <section className="ent-sch-card ent-sch-plan" aria-label="只读自动编排计划"><h3>自动编排计划 <small>只读</small></h3><p>{plan.title}</p>{plan.nodes.map((node, index) => <article key={node.id}><h4>{index + 1}. {node.title}</h4><p className="ent-sch-help">员工订阅：{node.subscriptionId} · 模型：{node.modelId}</p>{node.dependsOn.length ? <p className="ent-sch-help">依赖：{node.dependsOn.join('、')}</p> : null}<p>{node.objective ?? node.expectedOutput}</p><ul>{node.deliverables.map(file => <li key={file.id}><FileText size={16} /><div><strong>{file.name}</strong><code>{file.path}</code><p className="ent-sch-help">验收：{file.acceptanceCriteria.join('；')}</p></div></li>)}</ul><details><summary>查看执行指令</summary><p className="ent-sch-instruction">{node.instruction}</p></details></article>)}</section>
  return <section className="ent-sch-card ent-sch-plan" aria-label="只读工作计划"><h3>工作计划 <small>只读</small></h3><p>{plan.objective}</p><h4>最终成果</h4><p>{plan.expectedOutput}</p><ul>{plan.deliverables.map(file => <li key={file.id}><FileText size={16} /><div><strong>{file.name}</strong><code>{file.path}</code><ul>{file.contentOutline.map((text, index) => <li key={index}>{text}</li>)}</ul><p className="ent-sch-help">验收：{file.acceptanceCriteria.join('；')}</p></div></li>)}</ul><details><summary>查看完整执行指令</summary><p className="ent-sch-instruction">{plan.instruction}</p></details></section>
}

function RunStatus({ run }: { run: ScheduledOccurrence }) {
  const { label, tone } = scheduledRunPresentation(run)
  return <span className={`ent-sch-status ${tone}`}>{label}</span>
}

function manualRunSuffix(run: ScheduledOccurrence): string {
  if (run.manualRetry?.kind === 'run-now') return ' · 立即执行'
  return run.manualRetry?.kind === 'rerun' ? ' · 重新执行' : run.manualRetry ? ' · 手动重试' : ''
}

export function ScheduledTaskDetail({ definition, workspace, model, onDelete }: { definition: ScheduledDefinition; workspace: EnterpriseWorkspace; model: ScheduledTasksModel; onDelete(definition: ScheduledDefinition): void }) {
  const route = workspace.route.name === 'scheduled' ? workspace.route : { name: 'scheduled' as const }
  const tab = route.view === 'configuration' ? 'configuration' : 'history'
  const { capture } = useOperationFeedback(workspace.attachmentScopeKey)
  const selection = JSON.stringify([route.view, route.taskId, route.runId])
  const latestSelection = useRef(selection)
  useEffect(() => { latestSelection.current = selection }, [selection])
  const [confirmedRun, setConfirmedRun] = useState<string | null>(null)
  const confirmationRef = useRef<HTMLDivElement>(null)
  const runListRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!confirmedRun) return
    confirmationRef.current?.focus({ preventScroll: true })
    confirmationRef.current?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
  }, [confirmedRun])

  const employee = workspace.myEmployees.find(item => item.id === definition.input.subscriptionId)
  const local = definition.input.mode === 'empty-text', general = definition.input.mode === 'general'
  const wechatPreview = local ? {} : previewScheduledWechatIntent(definition.input.goal)
  const wechatIntent = definition.wechatIntent ?? wechatPreview.intent
  const executor = local ? '旧版空白文本动作' : general ? '通用助手' : definition.input.mode === 'auto' ? '自动编排' : employee?.name ?? '员工暂不可用'
  const filename = definition.input.emptyText?.naming === 'fixed' ? definition.input.emptyText.filename
    : definition.input.emptyText?.naming === 'started' ? 'yyyyMMdd-HHmm.txt（启动时间）' : 'yyyyMMdd-HHmm.txt（计划时间）'
  const runs = model.data?.occurrences.filter(run => run.definitionId === definition.id)
    .sort((a, b) => scheduledRunRecordedAt(b) - scheduledRunRecordedAt(a) || Number(Boolean(b.manualRetry)) - Number(Boolean(a.manualRetry))) ?? []
  const status = scheduledTaskState(definition, runs)
  const creation = model.data?.creations?.find(item => ownsScheduledDefinition(item, definition.id))
  const command = model.taskCommands.get(definition.id)
  const operation = command?.pending ? command.action : undefined
  const { active, busyReason, editReason } = scheduledTaskRestrictions(runs, operation)
  const selected = runs.find(run => run.id === route.runId) ?? runs[0]
  const needsLogin = tab === 'history' && selected?.operations?.some(item => item.reason === 'website-authentication-required')
  const sourceInput = needsLogin ? selected.input : definition.input
  const loginPages = new Map<string, URL>()
  for (const source of scheduledWebsiteSources(sourceInput)) {
    const url = new URL(source)
    const existing = loginPages.get(url.origin)
    if (!existing || isWebsiteLoginUrl(existing) && !isWebsiteLoginUrl(url)) loginPages.set(url.origin, url)
  }
  const loginId = scheduleLoginPrefix + definition.id
  const canLogin = !definition.deleted && !local && loginPages.size > 0
  const browser = useBrowserWorkspace(canLogin ? loginId : undefined)
  useEffect(() => {
    if (!canLogin) return
    return () => {
      void window.electronAPI?.browserWorkspaceCommand?.({ taskId: loginId, command: { action: 'releaseLogin' } })
    }
  }, [loginId, canLogin])
  const openWebsite = async (url: string) => {
    browser.toggle()
    await browser.command({ action: 'openLogin', url })
  }
  const topRetryId = selected?.manualRetry && selected.id === runs[0]?.id ? selected.id : null
  useEffect(() => { if (topRetryId && runListRef.current) runListRef.current.scrollTop = 0 }, [tab, topRetryId])
  const seenTime = runs.some(run => !run.manualRetry && run.scheduledAt === definition.input.scheduledAt)
  const retried = selected && runs.find(run => run.manualRetry?.sourceRunId === selected.id && run.manualRetry.kind !== 'rerun')
  const actions = selected ? runActions(selected) : []
  const retryableRun = !definition.deleted && selected && isManualRetryStatus(selected.status) ? selected : undefined
  const retryReason = retryableRun ? busyReason ?? manualRetryRestriction(retryableRun)
    ?? (model.data?.schedulerState !== 'running' ? '请先恢复调度器。' : undefined) : undefined
  const recurring = definition.input.recurrence?.frequency !== undefined && definition.input.recurrence.frequency !== 'once'
  const showActions = tab === 'configuration' && !creation && !definition.deleted
  const canConfirm = showActions && status.group === 'disabled' && canResumeSchedule(definition, seenTime)
  const commandError = command?.action !== 'save' && route.view !== 'edit' ? command?.error : undefined
  const goTab = (view: 'configuration' | 'history') => { setConfirmedRun(null); workspace.replaceRoute({ name: 'scheduled', taskId: definition.id, view, runId: route.runId }) }
  const openWork = (run: ScheduledOccurrence) => workspace.navigate({ name: 'work', workId: run.taskId })
  const openRun = (id: string) => { setConfirmedRun(null); workspace.replaceRoute({ name: 'scheduled', taskId: definition.id, view: 'history', runId: id }) }
  const retryRun = async (run: ScheduledOccurrence) => {
    const feedback = capture()
    const result = await model.retry(run)
    if (!feedback.isCurrent()) return
    if (result?.success && result.data) {
      if (latestSelection.current === selection) openRun(result.data.runId)
    } else {
      feedback.show(result?.error?.message ?? '无法确认重试是否已提交，请刷新执行记录后再试。')
    }
  }
  const perform = async () => {
    const run = runs.find(item => item.id === confirmedRun)
    if (!run || !runActions(run).includes('cancel')) { setConfirmedRun(null); return }
    const result = await model.cancel(run)
    if (result?.success) setConfirmedRun(null)
  }

  if (browser.available && browser.open) return <div className="ent-sch-detail ent-sch-login">
    <BrowserWorkspacePanel taskId={loginId} browser={browser} fullWidth obscured={false}
      onClosed={() => { void browser.command({ action: 'releaseLogin' }) }} />
  </div>
  return <div className="ent-sch-detail">
    <header className="ent-sch-detail-head"><div className="ent-sch-person">{!local && !general && <EmployeeFace employee={employee} size="md" round />}<div><h2>{definition.input.name}</h2><p>{executor} · {recurrenceLabel(definition)}</p></div></div><span className={`ent-sch-state ${status.group === 'enabled' ? 'enabled' : ''}`} role="status">{creation ? scheduledCreationLabels[creation.stage] : operation === 'plan' ? '正在生成计划' : definitionLabel(status)}</span></header>
    {creation ? <div className="ent-sch-actions"><button type="button" className="ent-btn sm" onClick={() => workspace.replaceRoute({ name: 'scheduled', view: 'creations' })}>查看创建进度</button></div> : null}
    <div className="ent-sch-overview"><div><small>{status.group === 'disabled' ? '配置时间' : '下次执行'}</small><strong>{scheduleTime(status.group === 'disabled' ? definition.input.scheduledAt : definition.nextRunAt, definition.input.timezone)}</strong></div><div><small>时区</small><strong>{definition.input.timezone}</strong></div><div><small>最近执行结果</small><strong>{runs[0] ? scheduledRunPresentation(runs[0]).label : '尚未执行'}</strong></div><div><small>执行记录</small><strong>{runs.length} 次</strong></div></div>
    <div className="ent-sch-detail-toolbar">
      <div className="ent-sch-tabs" role="tablist" aria-label="定时任务详情"><button type="button" role="tab" aria-selected={tab === 'history'} onClick={() => goTab('history')}>执行记录</button><button type="button" role="tab" aria-selected={tab === 'configuration'} onClick={() => goTab('configuration')}>任务配置</button></div>
      {showActions ? <div className="ent-sch-actions ent-sch-detail-actions" role="group" aria-label="任务操作">
        {canConfirm && <button type="button" className="ent-btn primary sm" disabled={Boolean(editReason)} title={editReason} onClick={() => void model.confirm(definition)}>{status.state === 'paused' ? '恢复调度' : '确认计划并启用'}</button>}
        {definition.enabled && <button type="button" className="ent-btn sm" disabled={Boolean(busyReason)} title={busyReason} onClick={() => void model.pause(definition)}>暂停后续调度</button>}
        <button type="button" className="ent-btn sm" disabled={Boolean(editReason)} title={editReason} onClick={() => workspace.replaceRoute({ name: 'scheduled', taskId: definition.id, view: 'edit' })}><Pencil size={14} aria-hidden />编辑任务配置</button>
        <button type="button" className="ent-btn danger ghost sm" disabled={Boolean(editReason)} title={editReason} onClick={() => onDelete(definition)}><Trash2 size={14} aria-hidden />删除任务</button>
      </div> : null}
    </div>
    {commandError ? <div className="ent-sch-notice error" role="alert">{commandError}</div> : null}
    {browser.available && <div className="ent-sch-actions">
      {[...loginPages.values()].map(url => <button key={url.origin} type="button" className="ent-btn sm" title={url.href} disabled={browser.busy}
        onClick={() => void openWebsite(url.href)}><Globe2 size={14} aria-hidden />{needsLogin ? '重新登录' : '准备网站登录'} · {url.host}</button>)}
    </div>}
    <div key={tab} className="ent-sch-detail-scroll" role="region" aria-label="定时任务详情内容" tabIndex={0}>
      {tab === 'configuration' ? <div className="ent-sch-config" role="tabpanel" aria-label="任务配置">
        {canConfirm && status.state === 'pending' && <p className="ent-sch-help">配置已保存，确认启用前不会执行。</p>}
        {definition.input.dataRange && <section className="ent-sch-card" aria-label="数据日期"><div className="ent-sch-range-review"><div><h3>数据日期</h3><p>{describeScheduledDataRange(definition.input.dataRange)} · {definition.input.timezone}</p></div>{showActions && !(definition.plan?.kind === 'arrangement' && definition.plan.source) && <button type="button" className="ent-btn sm" disabled={Boolean(editReason)} title={editReason} onClick={() => workspace.replaceRoute({ name: 'scheduled', taskId: definition.id, view: 'edit', editSection: 'data-range' })}><Pencil size={14} aria-hidden />修改数据日期</button>}</div></section>}
        {wechatIntent && <p className="ent-sch-help">{describeScheduledWechatIntent(wechatIntent)}{!definition.wechatIntent && (definition.enabled || definition.pausedAt != null ? '（尚未生效，需重新保存配置并确认启用）' : '（待确认启用）')}</p>}
        {wechatPreview.ambiguous && <p className="ent-sch-help" role="status">微信投递内容待明确，请在任务目标中补充要发送的正文或文件。</p>}
        <section className="ent-sch-card"><h3>任务配置</h3><dl className="ent-sch-facts"><div><dt>工作目标</dt><dd>{definition.input.goal}</dd></div><div><dt>执行时间</dt><dd>{scheduleTime(definition.input.scheduledAt, definition.input.timezone)} · {definition.input.timezone}</dd></div>{local ? <div><dt>文件名</dt><dd>{filename}</dd></div> : <div><dt>模型</dt><dd>{definition.input.modelId}</dd></div>}<div><dt>工作目录</dt><dd className="ent-sch-path" title={definition.input.workDir}>{definition.input.workDir}</dd></div>{definition.input.outputDirectory && <div><dt>产出目录（仅交付）</dt><dd className="ent-sch-path" title={definition.input.outputDirectory.path}>{definition.input.outputDirectory.path}</dd></div>}<div><dt>权限</dt><dd>{hasScheduledFullFileAccess(definition.input.permissions) ? '完全访问（本机文件）' : definition.input.permissions.preset === 'full-local' ? '旧版权限已停用，请重新保存任务' : local ? '仅创建新文件，不覆盖' : '在工作目录内创建文件，不修改已有文件'}</dd></div>{!local && <div><dt>技能</dt><dd>{general ? '不加载员工技能' : '执行时使用员工当前选择且有权使用的版本'}</dd></div>}<div><dt>配置版本</dt><dd>第 {definition.revision} 版 · 历史执行保留当时的快照</dd></div></dl></section>
        {definition.input.outputDirectory && !local && <p className="ent-sch-help">产出目录：同名文件先备份再覆盖，原件副本保存在同一目录。</p>}
        {local && !definition.deleted && <p className="ent-sch-help">{retiredScheduledExecutionMessage}</p>}
        {definition.input.actions?.length ? <section className="ent-sch-card"><h3>已停用的旧版发送配置</h3><ol className="ent-sch-attempts">{definition.input.actions.map((action, index) => <li key={index}>
          <strong>{action.targetType === 'person' ? '成员' : '群会话'} · <code className="ent-sch-path">{action.targetId}</code></strong><p className="ent-sch-instruction">{action.body}</p>
        </li>)}</ol></section> : null}
        {!!definition.outputRequirements?.length && <section className="ent-sch-card" aria-label="已保存的产出核对要求">
          <h3>已保存的产出核对要求</h3>
          <ul className="ent-sch-attempts">{definition.outputRequirements.map(rule => {
            const plan = definition.plan
            const files = plan?.kind === 'arrangement' ? plan.nodes.find(node => node.id === rule.nodeId)?.deliverables : plan?.deliverables
            const name = files?.find(file => file.id === rule.deliverableId)?.name ?? rule.deliverableId
            const requirement = rule.kind === 'text-contains' ? `包含文字「${rule.value}」`
              : rule.kind === 'xlsx-sheet' ? `包含工作表「${rule.value}」`
              : `${rule.sheet ? `工作表「${rule.sheet}」` : '第一张可见工作表'}包含列名「${rule.value}」`
            return <li key={JSON.stringify(rule)}><strong>{name}</strong><small>{requirement}</small></li>
          })}</ul>
        </section>}
        {definition.plan ? <Plan plan={definition.plan} /> : !creation && !local && <section className="ent-sch-card"><h3>工作计划尚未生成</h3><p>{general ? '根据工作目标生成执行指令和文件交付要求。此步骤只做规划。' : '将根据员工职责和工作目标生成执行指令及文件交付要求。此步骤只做规划。'}</p>{!definition.deleted ? <button type="button" className="ent-btn primary" disabled={Boolean(editReason)} title={editReason} onClick={() => void model.plan(definition)}>{operation === 'plan' ? '正在生成…' : '生成工作计划'}</button> : null}</section>}
        {!creation && definition.deleted && <p className="ent-sch-help">该任务已删除，配置和执行记录仅供查阅。</p>}
        {!creation && (active ? <p className="ent-sch-help">请先处理或停止当前执行，再修改或删除配置。暂停后续调度不会停止已经生成的执行。</p> : !recurring && seenTime ? <p className="ent-sch-help">这个时间点已经执行过。再次安排请编辑原任务，选择未来时间并重新启用。</p> : !recurring && definition.input.scheduledAt <= Date.now() && !definition.enabled ? <p className="ent-sch-help">原执行时间已过，请编辑为未来时间后启用。</p> : null)}
      </div> : <div role="tabpanel" aria-label="执行记录">
        {!runs.length ? <div className="ent-sch-empty"><h3>还没有执行记录</h3>{!definition.deleted && !creation && <p>{definition.enabled ? '到达执行时间后会自动生成记录。' : '先在任务配置中生成工作计划并确认启用。'}</p>}<button type="button" className="ent-btn" onClick={() => goTab('configuration')}>查看任务配置</button></div> : <div className="ent-sch-history">
          <div ref={runListRef} className="ent-sch-timepoints" role="group" aria-label="执行时间点">{runs.map(run => <button type="button" key={run.id} className={selected?.id === run.id ? 'selected' : ''} aria-pressed={selected?.id === run.id} onClick={() => openRun(run.id)}><strong>{scheduleTime(scheduledRunRecordedAt(run), run.input.timezone)}{manualRunSuffix(run)}</strong><RunStatus run={run} /><small>{run.attempts.length} 次启动尝试</small></button>)}</div>
          {selected ? <section className="ent-sch-run" aria-label="本次执行详情"><header><h3>{scheduleTime(scheduledRunRecordedAt(selected), selected.input.timezone)}{manualRunSuffix(selected)}</h3><RunStatus run={selected} /></header><dl className="ent-sch-facts">
            {selected.manualRetry && <div><dt>原计划时间</dt><dd>{scheduleTime(selected.scheduledAt, selected.input.timezone)}</dd></div>}
            {selected.manualRetry?.referenceAt !== undefined && <div><dt>相对日期基准</dt><dd>{scheduleTime(selected.manualRetry.referenceAt, selected.input.timezone)}</dd></div>}
            {selected.resolvedDataRange && <div><dt>本次数据范围</dt><dd>{scheduleTime(selected.resolvedDataRange.from, selected.input.timezone)} 至 {scheduleTime(selected.resolvedDataRange.until, selected.input.timezone)}（不含结束） · {selected.input.timezone}</dd></div>}
            <div><dt>开始时间</dt><dd>{scheduleTime(selected.startedAt, selected.input.timezone)}</dd></div><div><dt>结束时间</dt><dd>{scheduleTime(selected.finishedAt, selected.input.timezone)}</dd></div><div><dt>下次重试</dt><dd>{scheduleTime(selected.nextRetryAt, selected.input.timezone)}</dd></div><div><dt>原配置版本</dt><dd>第 {selected.revision} 版</dd></div></dl>
            {selected.error ? <div className={`ent-sch-notice ${scheduledRunPresentation(selected).tone === 'failed' ? 'error' : ''}`}><strong>{selected.error.message}</strong></div> : null}
            {selected.status === 'waiting_auth' ? <p className="ent-sch-help">请恢复登录与授权后重新检查。尚未启动的任务仍受启动期限限制。</p> : selected.status === 'waiting_approval' ? <p className="ent-sch-help">旧版执行进入了等待审批状态，调度器会停止本次等待，不会自动放行。</p> : null}
            <ScheduledAssessment run={selected} execution={workspace.works.find(work => work.id === selected.taskId)?.arrangementExecution} scopeKey={workspace.attachmentScopeKey} />
            <div className="ent-sch-actions">
              {workspace.works.some(work => work.id === selected.taskId) ? <button type="button" className="ent-btn primary" onClick={() => openWork(selected)}>查看工作详情与成果</button> : <span className="ent-sch-help">尚无可查看的工作详情</span>}
              {retryableRun && (retried
                ? <button type="button" className="ent-btn" onClick={() => openRun(retried.id)}>查看重试记录</button>
                : <button type="button" className="ent-btn" disabled={Boolean(retryReason)} title={retryReason} onClick={() => void retryRun(retryableRun)}><RotateCcw size={16} aria-hidden />立即重试</button>)}
              {actions.includes('check') ? <button type="button" className="ent-btn" disabled={Boolean(busyReason)} onClick={() => void model.check(selected)}>重新检查执行条件</button> : null}
              {actions.includes('cancel') ? <button type="button" className="ent-btn danger ghost" disabled={Boolean(busyReason)} onClick={() => setConfirmedRun(selected.id)}>停止本次执行</button> : null}
            </div>
            <ScheduledOperationResults key={selected.id} run={selected} />
            <h4>启动尝试</h4>{!selected.attempts.length ? <p className="ent-sch-help">尚未开始启动检查。</p> : <ol className="ent-sch-attempts">{selected.attempts.map(attempt => <li key={attempt.id}><strong>第 {attempt.number} 次 · {({ preparing: '准备中', admitted: '已进入运行时', failed: selected.startedAt !== null && attempt.id === selected.attempts.at(-1)?.id ? '执行失败' : '启动失败', completed: scheduledRunPresentation({ status: 'completed', error: attempt.error }).label, interrupted: '已中断' })[attempt.status]}</strong><small>{scheduleTime(attempt.startedAt, selected.input.timezone)} → {scheduleTime(attempt.finishedAt, selected.input.timezone)}</small>{attempt.error ? <p>{attempt.error.message}</p> : null}</li>)}</ol>}
            <details><summary>本次执行的配置快照</summary><p className="ent-sch-instruction">{selected.input.goal}</p><p className="ent-sch-path">{selected.input.workDir}</p><p className="ent-sch-help">{selected.input.mode === 'empty-text' ? '本地动作' : selected.input.mode === 'general' ? `通用助手 · ${selected.input.modelId}` : selected.input.modelId} · {selected.input.timezone}</p><Plan plan={selected.plan} /></details>
          </section> : null}
        </div>}
      </div>}
      {confirmedRun ? <div ref={confirmationRef} tabIndex={-1} className="ent-sch-confirm" role="alertdialog" aria-label="停止执行"><p>停止本次执行？已产生的文件和外部操作不会自动撤回。</p><div className="ent-sch-actions"><button type="button" className="ent-btn" disabled={Boolean(busyReason)} onClick={() => setConfirmedRun(null)}>返回</button><button type="button" className="ent-btn danger" disabled={Boolean(busyReason)} onClick={() => void perform()}>确认停止</button></div></div> : null}
    </div>
  </div>
}
