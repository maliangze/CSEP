import { useEffect, useRef, useState } from 'react'
import { Activity, CircleCheck, Clock3, Globe2, History, ListChecks, MoreHorizontal, Pause, Pencil, RotateCcw, Trash2 } from 'lucide-react'
import { ContentActionMenu, type ContentMenuItem } from '../../ContentCopyMenu'
import { scheduleLoginPrefix } from '../../../shared/browser-workspace'
import { isWebsiteLoginUrl } from '../../../shared/browser-navigation'
import { BrowserWorkspacePanel, useBrowserWorkspace } from '../BrowserWorkspace'
import type { ScheduledDefinition, ScheduledOccurrence } from '../../../shared/scheduled-tasks'
import { scheduledWebsiteSources } from '../../../shared/scheduled-tasks'
import { isManualRetryStatus, manualRetryRestriction, scheduledRunRecordedAt, scheduledTaskState } from '../../../shared/scheduled-task-state'
import { ownsScheduledDefinition } from '../../../shared/scheduled-creation'
import type { EnterpriseWorkspace } from '../../../features/enterprise/useEnterpriseWorkspace'
import type { ScheduledTasksModel } from '../../../features/enterprise/use-scheduled-tasks'
import { definitionLabel, recurrenceLabel, runActions, scheduledNotice, scheduledRunPresentation, scheduledTaskRestrictions, scheduledTaskRuns, scheduleTime } from '../../../features/enterprise/scheduled-task-model'
import { scheduledCreationLabels } from '../../../features/enterprise/scheduled-task-home'
import { EmployeeFace } from '../EmployeeFace'
import { ScheduledTaskConfiguration, ScheduledTaskPlan } from './ScheduledTaskConfiguration'
import { ScheduledOperationResults } from './ScheduledOperationResults'
import { RunStatus, manualRunSuffix, ScheduledRunTimepoints } from './ScheduledRunTimepoints'
import { useOperationFeedback } from '../../feedback/use-operation-feedback'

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
  const executor = local ? '旧版空白文本动作' : general ? '通用助手' : definition.input.mode === 'auto' ? '自动编排' : employee?.name ?? '员工暂不可用'
  const runs = scheduledTaskRuns(model.data, definition.id)
  const status = scheduledTaskState(definition, runs)
  const creation = model.data?.creations?.find(item => ownsScheduledDefinition(item, definition.id))
  const command = model.taskCommands.get(definition.id)
  const operation = command?.pending ? command.action : undefined
  const { active, busyReason, editReason } = scheduledTaskRestrictions(runs, operation)
  const selected = runs.find(run => run.id === route.runId) ?? runs[0]
  const notice = selected && scheduledNotice(selected)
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
  const { dataRange, scheduledAt, timezone } = definition.input
  const frequency = recurrenceLabel(definition)
  const menu: (ContentMenuItem & { id: 'pause' | 'delete' })[] = [
    { id: 'delete', label: '删除任务', icon: Trash2, disabledReason: editReason, danger: true },
  ]
  if (definition.enabled) menu.unshift({ id: 'pause', label: '暂停后续调度', icon: Pause, disabledReason: busyReason })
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
    <header className="ent-sch-detail-head">
      <div className="ent-sch-person">
        {!local && !general && <EmployeeFace employee={employee} size="md" round />}
        <div>
          <div className="ent-sch-detail-title">
            <h2>{definition.input.name}</h2>
            <span className={`ent-sch-state ${status.group === 'enabled' ? 'enabled' : ''}`} role="status">
              {status.state === 'enabled' && <CircleCheck size={13} aria-hidden />}
              {creation ? scheduledCreationLabels[creation.stage] : operation === 'plan' ? '正在生成计划' : definitionLabel(status)}
            </span>
          </div>
          <p>{executor}{tab === 'history' ? ' · ' + frequency : ''}</p>
        </div>
      </div>
      {showActions && <div className="ent-sch-actions ent-sch-detail-actions" role="group" aria-label="任务操作">
        {status.state === 'paused' && <button type="button" className="ent-btn primary sm" disabled={Boolean(editReason)} title={editReason} onClick={() => void model.confirm(definition)}>恢复调度</button>}
        <button type="button" className={`ent-btn sm ${status.state === 'paused' ? '' : 'primary'}`} disabled={Boolean(editReason)} title={editReason} onClick={() => workspace.replaceRoute({ name: 'scheduled', taskId: definition.id, view: 'edit' })}><Pencil size={14} aria-hidden />编辑任务配置</button>
        <ContentActionMenu label="任务操作" triggerLabel="更多操作" triggerClassName="ent-btn sm ent-sch-detail-more"
          triggerIcon={<MoreHorizontal size={16} aria-hidden />} openOnContextMenu={false} items={menu}
          onSelect={({ id }) => { if (id === 'pause') void model.pause(definition); else onDelete(definition) }} />
      </div>}
    </header>
    {creation ? <div className="ent-sch-actions"><button type="button" className="ent-btn sm" onClick={() => workspace.replaceRoute({ name: 'scheduled', view: 'creations' })}>查看创建进度</button></div> : null}
    <dl className="ent-sch-overview" aria-label="任务概况">
      <div>
        <dt><Clock3 size={14} aria-hidden />{status.group === 'disabled' ? '配置时间' : '下次执行'}</dt>
        <dd>{scheduleTime(status.group === 'disabled' ? scheduledAt : definition.nextRunAt, timezone)} <small>{timezone}</small></dd>
      </div>
      <div><dt><Activity size={14} aria-hidden />最近执行结果</dt><dd>{runs[0] ? <RunStatus run={runs[0]} /> : '尚未执行'}</dd></div>
      <div><dt><History size={14} aria-hidden />执行记录</dt><dd>{runs.length} 次</dd></div>
    </dl>
    <div className="ent-sch-tabs" role="tablist" aria-label="定时任务详情">
      <button type="button" role="tab" aria-selected={tab === 'history'} onClick={() => goTab('history')}>执行记录</button>
      <button type="button" role="tab" aria-selected={tab === 'configuration'} onClick={() => goTab('configuration')}>任务配置</button>
    </div>
    {commandError ? <div className="ent-sch-notice error" role="alert">{commandError}</div> : null}
    {browser.available && <div className="ent-sch-actions">
      {[...loginPages.values()].map(url => <button key={url.origin} type="button" className="ent-btn sm" title={url.href} disabled={browser.busy}
        onClick={() => void openWebsite(url.href)}><Globe2 size={14} aria-hidden />{needsLogin ? '重新登录' : '准备网站登录'} · {url.host}</button>)}
    </div>}
    <div key={tab} className="ent-sch-detail-scroll" role="region" aria-label="定时任务详情内容" tabIndex={0}>
      {tab === 'configuration' ? <div role="tabpanel" aria-label="任务配置">
        <ScheduledTaskConfiguration definition={definition} creating={Boolean(creation)}
          editDataRange={dataRange && showActions && !(definition.plan?.kind === 'arrangement' && definition.plan.source) &&
            <button type="button" className="ent-btn sm" disabled={Boolean(editReason)} title={editReason}
              onClick={() => workspace.replaceRoute({ name: 'scheduled', taskId: definition.id, view: 'edit', editSection: 'data-range' })}><Pencil size={14} aria-hidden />修改数据日期</button>}>
          {!creation && (active ? <p className="ent-sch-help">请先处理或停止当前执行，再修改或删除配置。暂停后续调度不会停止已经生成的执行。</p> : !recurring && seenTime ? <p className="ent-sch-help">这个时间点已经执行过。再次安排请编辑原任务，选择未来时间并重新启用。</p> : !recurring && definition.input.scheduledAt <= Date.now() && !definition.enabled ? <p className="ent-sch-help">原执行时间已过，请编辑为未来时间后启用。</p> : null)}
        </ScheduledTaskConfiguration>
      </div> : <div role="tabpanel" aria-label="执行记录">
        {!selected ? <div className="ent-sch-detail-card ent-sch-empty"><History size={30} aria-hidden /><h3>还没有执行记录</h3>{!definition.deleted && !creation && <p>{definition.enabled ? '到达执行时间后会自动生成记录。' : '编辑并保存任务配置后，系统会自动生成计划并启用任务。'}</p>}<button type="button" className="ent-btn" onClick={() => goTab('configuration')}>查看任务配置</button></div> : <div className="ent-sch-history">
          <section className="ent-sch-detail-card ent-sch-records">
            <header className="ent-sch-config-heading"><h3><History size={16} aria-hidden />执行时间点</h3></header>
            <ScheduledRunTimepoints runs={runs} selectedId={selected.id} listRef={runListRef} onSelect={run => openRun(run.id)} />
          </section>
          <section className="ent-sch-run" aria-label="本次执行详情">
            <section className="ent-sch-detail-card ent-sch-run-summary">
              <header className="ent-sch-config-heading">
                <h3><Activity size={16} aria-hidden />{scheduleTime(scheduledRunRecordedAt(selected), selected.input.timezone)}{manualRunSuffix(selected)}</h3>
                <RunStatus run={selected} />
              </header>
              {notice ? <div className={`ent-sch-notice ${scheduledRunPresentation(selected).tone === 'failed' ? 'error' : ''}`}>{notice}</div> : null}
              {selected.status === 'waiting_auth' ? <p className="ent-sch-help">请恢复登录与授权后重新检查。尚未启动的任务仍受启动期限限制。</p> : selected.status === 'waiting_approval' ? <p className="ent-sch-help">旧版执行进入了等待审批状态，调度器会停止本次等待，不会自动放行。</p> : null}
              <div className="ent-sch-actions">
                {workspace.works.some(work => work.id === selected.taskId) ? <button type="button" className="ent-btn primary" onClick={() => openWork(selected)}>查看工作详情与成果</button> : <span className="ent-sch-help">尚无可查看的工作详情</span>}
                {retryableRun && (retried
                  ? <button type="button" className="ent-btn" onClick={() => openRun(retried.id)}>查看重试记录</button>
                  : <button type="button" className="ent-btn" disabled={Boolean(retryReason)} title={retryReason} onClick={() => void retryRun(retryableRun)}><RotateCcw size={16} aria-hidden />立即重试</button>)}
                {actions.includes('check') ? <button type="button" className="ent-btn" disabled={Boolean(busyReason)} onClick={() => void model.check(selected)}>重新检查执行条件</button> : null}
                {actions.includes('cancel') ? <button type="button" className="ent-btn danger ghost" disabled={Boolean(busyReason)} onClick={() => setConfirmedRun(selected.id)}>停止本次执行</button> : null}
              </div>
              <dl className="ent-sch-facts ent-sch-run-facts">
                {selected.manualRetry && <div><dt>原计划时间</dt><dd>{scheduleTime(selected.scheduledAt, selected.input.timezone)}</dd></div>}
                {selected.manualRetry?.referenceAt !== undefined && <div><dt>相对日期基准</dt><dd>{scheduleTime(selected.manualRetry.referenceAt, selected.input.timezone)}</dd></div>}
                {selected.resolvedDataRange && <div className="ent-sch-fact-wide"><dt>本次数据范围</dt><dd>{scheduleTime(selected.resolvedDataRange.from, selected.input.timezone)} 至 {scheduleTime(selected.resolvedDataRange.until, selected.input.timezone)}（不含结束） · {selected.input.timezone}</dd></div>}
                <div><dt>开始时间</dt><dd>{scheduleTime(selected.startedAt, selected.input.timezone)}</dd></div>
                <div><dt>结束时间</dt><dd>{scheduleTime(selected.finishedAt, selected.input.timezone)}</dd></div>
                <div><dt>下次重试</dt><dd>{scheduleTime(selected.nextRetryAt, selected.input.timezone)}</dd></div>
                <div><dt>原配置版本</dt><dd>第 {selected.revision} 版</dd></div>
              </dl>
            </section>
            <ScheduledOperationResults key={selected.id} run={selected} />
            <section className="ent-sch-detail-card ent-sch-run-attempts">
              <header className="ent-sch-config-heading"><h3><ListChecks size={16} aria-hidden />启动尝试</h3></header>
              {!selected.attempts.length ? <p className="ent-sch-help">尚未开始启动检查。</p> : <ol className="ent-sch-attempts">{selected.attempts.map(attempt => {
                const message = attempt.status === 'completed' ? scheduledNotice({ status: 'completed', error: attempt.error }) : attempt.error?.message
                return <li key={attempt.id}><strong>第 {attempt.number} 次 · {({ preparing: '准备中', admitted: '已进入运行时', failed: selected.startedAt !== null && attempt.id === selected.attempts.at(-1)?.id ? '执行失败' : '启动失败', completed: scheduledRunPresentation({ status: 'completed', error: attempt.error }).label, interrupted: '已中断' })[attempt.status]}</strong><small>{scheduleTime(attempt.startedAt, selected.input.timezone)} → {scheduleTime(attempt.finishedAt, selected.input.timezone)}</small>{message ? <p>{message}</p> : null}</li>
              })}</ol>}
            </section>
            <details className="ent-sch-detail-card ent-sch-run-snapshot">
              <summary>本次执行的配置快照</summary>
              <p className="ent-sch-instruction">{selected.input.goal}</p><p className="ent-sch-path">{selected.input.workDir}</p>
              <p className="ent-sch-help">{selected.input.mode === 'empty-text' ? '本地动作' : selected.input.mode === 'general' ? `通用助手 · ${selected.input.modelId}` : selected.input.modelId} · {selected.input.timezone}</p>
              <ScheduledTaskPlan plan={selected.plan} />
            </details>
          </section>
        </div>}
      </div>}
      {confirmedRun ? <div ref={confirmationRef} tabIndex={-1} className="ent-sch-confirm" role="alertdialog" aria-label="停止执行"><p>停止本次执行？已产生的文件和外部操作不会自动撤回。</p><div className="ent-sch-actions"><button type="button" className="ent-btn" disabled={Boolean(busyReason)} onClick={() => setConfirmedRun(null)}>返回</button><button type="button" className="ent-btn danger" disabled={Boolean(busyReason)} onClick={() => void perform()}>确认停止</button></div></div> : null}
    </div>
  </div>
}
