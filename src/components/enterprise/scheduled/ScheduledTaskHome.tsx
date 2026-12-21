import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowLeft, ArrowUp, CalendarClock, ChevronDown, History, LoaderCircle, MoreHorizontal, Pause, Pencil, Play, Plus, Search, Trash2, UserRound, Users, X, Zap } from 'lucide-react'
import scheduledClock from '../../../assets/scheduled-clock.png'
import type { ScheduledDefinition } from '../../../shared/scheduled-tasks'
import { hasScheduledFullFileAccess } from '../../../shared/scheduled-tasks'
import { groupScheduledTasks, indexScheduledRuns, scheduledTaskGroupLabels, scheduledTaskGroups, scheduledTaskState, type ScheduledTaskEntry, type ScheduledTaskGroup } from '../../../shared/scheduled-task-state'
import type { EnterpriseWorkspace } from '../../../features/enterprise/useEnterpriseWorkspace'
import type { ScheduledTasksModel } from '../../../features/enterprise/use-scheduled-tasks'
import { definitionLabel, localDateTime, recurrenceLabel, scheduledTaskActions } from '../../../features/enterprise/scheduled-task-model'
import { authorizedScheduledModels, emptyScheduledTaskDraft, isScheduledEmployeeAvailable, scheduledCreationLabels, scheduledPermissionsForPreset, SCHEDULE_EXAMPLES } from '../../../features/enterprise/scheduled-task-home'
import { isScheduledCreationWorking, ownsScheduledDefinition, scheduledCreationProgressAction, type ScheduledCreation, type ScheduledCreationExecution, type ScheduledCreationRequest } from '../../../shared/scheduled-creation'
import { creationAccepted } from '../../../features/enterprise/scheduled-task-client'
import { previewScheduledWechatIntent, describeScheduledWechatIntent, scheduledWechatRequestText } from '../../../shared/scheduled-wechat-delivery'
import { ScheduledExecutionFields } from './ScheduledExecutionFields'
import { ScheduledCreationList } from './ScheduledCreationList'
import { CreationProgress } from './CreationProgress'
import { ScheduledTaskDetail } from './ScheduledTaskDetail'
import { ComposerResizeHandle } from '../ComposerResizeHandle'
import { ConversationEmployeePicker } from '../ConversationEmployeePicker'
import { generalAssistant, GENERAL_ASSISTANT_ID } from '../../../features/enterprise/general-assistant'
import { useModelPreference } from '../../workspace/model-preference-scope'
import { resolveTaskModel } from '../../../shared/model-preferences'
import { FileMentionChips, FileMentionPicker } from '../attachments/FileMentionPicker'
import { FileMentionEditor } from '../attachments/FileMentionEditor'
import { useTextReferenceComposer } from '../attachments/use-text-reference-composer'
import { ContentActionMenu, type ContentMenuItem } from '../../ContentCopyMenu'
import { useFeedback } from '../../feedback/FeedbackProvider'
import { useOperationFeedback } from '../../feedback/use-operation-feedback'

interface Props { workspace: EnterpriseWorkspace; model: ScheduledTasksModel; selectedDefinition?: ScheduledDefinition; defaultDirectory?: string; onCreate(): void }
type Example = typeof SCHEDULE_EXAMPLES[number]
const defaultExecution = { mode: 'general' } satisfies ScheduledCreationExecution
const taskMenuItems = {
  'run-now': { label: '立即执行', icon: Zap },
  edit: { label: '编辑任务', icon: Pencil },
  pause: { label: '暂停后续调度', icon: Pause },
  resume: { label: '恢复调度', icon: Play },
  history: { label: '查看执行记录', icon: History },
  reschedule: { label: '重新安排', icon: CalendarClock },
  archive: { label: '删除任务', icon: Trash2, separator: true, danger: true },
} satisfies Record<ReturnType<typeof scheduledTaskActions>[number]['id'], ContentMenuItem>

export function ScheduledTaskHome({ workspace, model, selectedDefinition, defaultDirectory = '', onCreate }: Props) {
  const feedback = useFeedback()
  const { capture } = useOperationFeedback(workspace.attachmentScopeKey)
  const [searching, setSearching] = useState(false)
  const [search, setSearch] = useState('')
  const [progressExpanded, setProgressExpanded] = useState(false)
  const progressSectionId = useId()
  const groupElements = useRef<Partial<Record<ScheduledTaskGroup, HTMLDetailsElement | null>>>({})
  const [draft, setDraft] = useState(emptyScheduledTaskDraft)
  const [execution, setExecution] = useState<ScheduledCreationExecution>(defaultExecution)
  const [replacement, setReplacement] = useState<Example | null>(null)
  const [error, setError] = useState<string | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const composer = useRef<HTMLFieldSetElement>(null)
  const mainPane = useRef<HTMLElement>(null)
  const resizeScrollFrame = useRef<number | null>(null)
  const lastExample = useRef('')
  const submitted = useRef<ScheduledCreationRequest | null>(null)
  const submittedText = useRef('')
  const [continuationId, setContinuationId] = useState<string | null>(null)
  const [container] = useState(() => typeof document === 'undefined' ? undefined : document.querySelector<HTMLElement>('.ent-shell') ?? undefined)
  const data = model.data
  const continuation = data?.creations?.find(item => item.id === continuationId && !item.deleted)
  const canSupplement = continuation && scheduledCreationProgressAction(continuation) === 'supplement'
  const availableEmployees = workspace.myEmployees.filter(item => isScheduledEmployeeAvailable(item) && item.allowedModels.length > 0)
  const automatic = execution.mode === 'auto'
  const subscriptionId = execution.mode === 'employee' ? execution.subscriptionId : ''
  const employee = availableEmployees.find(item => item.id === subscriptionId)
  const authorizedModels = authorizedScheduledModels(workspace.myEmployees)
  const models = execution.mode === 'employee' ? employee?.allowedModels ?? [] : authorizedModels
  const { defaultModelId } = useModelPreference()
  const settings = { ...draft.settings, workDir: draft.settings.workDir || defaultDirectory,
    modelId: resolveTaskModel(models, defaultModelId, draft.settings.modelId || continuation?.request.modelId) }
  const pending = model.pendingCreations ?? []
  const awaiting = pending.some(item => item.request.requestId === continuationId || item.request.requestId === submitted.current?.requestId) || (!continuationId && pending.length > 0)
  const sending = pending.some(item => item.sending && item.request.requestId === submitted.current?.requestId)
  const files = useTextReferenceComposer({ input, value: draft.goal, update: goal => setDraft(value => ({ ...value, goal })), bindingKey: `${workspace.attachmentScopeKey}:${continuationId ?? 'new-schedule'}`, disabled: awaiting })
  const { mention } = files
  useEffect(() => {
    const request = submitted.current
    if (!request || !data?.creations?.some(item => creationAccepted(item, request))) return
    setDraft(value => ({ ...value,
      goal: value.goal.trim() === submittedText.current ? '' : value.goal,
      settings: { ...(request.expectedRevision === undefined ? value.settings : { ...value.settings, workDir: '', modelId: '' }),
        permissions: emptyScheduledTaskDraft().settings.permissions },
    }))
    if (request.expectedRevision !== undefined) setExecution(defaultExecution)
    setContinuationId(null)
    submitted.current = null
  }, [data])
  const runsByDefinition = useMemo(() => indexScheduledRuns(data?.occurrences ?? []), [data?.occurrences])
  const groups = useMemo(() => {
    const owned = new Set(data?.creations?.filter(item => ownsScheduledDefinition(item)).map(item => item.definitionId))
    return groupScheduledTasks(data?.definitions.filter(item => !owned.has(item.id)) ?? [], runsByDefinition)
  }, [data?.creations, data?.definitions, runsByDefinition])
  const selectedGroup = selectedDefinition && scheduledTaskState(selectedDefinition, runsByDefinition.get(selectedDefinition.id) ?? []).group
  const selectedId = selectedDefinition?.id
  const selectedRevision = selectedDefinition?.revision
  const searchTerm = search.trim().toLocaleLowerCase()
  useEffect(() => {
    if (selectedGroup) groupElements.current[selectedGroup]?.setAttribute('open', '')
  }, [selectedGroup, selectedId, selectedRevision])
  useEffect(() => {
    if (searchTerm) for (const group of scheduledTaskGroups) groupElements.current[group]?.setAttribute('open', '')
  }, [searchTerm])
  const applyExample = (example: Example) => {
    setDraft(value => ({ ...value, goal: example.prompt }))
    lastExample.current = example.prompt
    setReplacement(null)
    input.current?.focus({ preventScroll: true })
  }
  const selectExample = (example: Example) => {
    if (draft.goal.trim() && draft.goal !== lastExample.current && draft.goal !== example.prompt) setReplacement(example)
    else applyExample(example)
  }
  const submit = () => {
    if (!draft.goal.trim() || awaiting || submitted.current || files.blocked || !settings.workDir.trim() || !models.includes(settings.modelId)) return
    if (continuationId && !canSupplement) return
    const request: ScheduledCreationRequest = {
      requestId: continuation?.id ?? crypto.randomUUID(), ...(continuation ? { expectedRevision: continuation.revision, resumeFromProgress: 'supplement' as const } : {}),
      message: mention.submissionText.trim(), modelId: settings.modelId, workDir: settings.workDir.trim(), timezone: continuation?.request.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      permissions: scheduledPermissionsForPreset(settings.permissions.preset), execution,
      ...(files.referenceFiles ? { referenceFiles: files.referenceFiles } : {}),
    }
    submitted.current = request
    submittedText.current = draft.goal.trim()
    void model.submitCreation(request)
    workspace.replaceRoute({ name: 'scheduled', view: 'creations' })
  }
  const resume = (creation: ScheduledCreation) => {
    if (pending.length || scheduledCreationProgressAction(creation) !== 'supplement') return
    setContinuationId(creation.id)
    setExecution(creation.request.execution ?? defaultExecution)
    setDraft(value => ({ ...value, goal: '', settings: { ...value.settings, workDir: creation.request.workDir, modelId: '',
      permissions: scheduledPermissionsForPreset(hasScheduledFullFileAccess(creation.request.permissions) ? 'full-local' : creation.request.permissions.preset === 'read-only' ? 'read-only' : 'workspace-edit') } }))
    focusComposer()
  }
  const open = (id: string) => workspace.navigate({ name: 'scheduled', taskId: id, view: 'history' })
  const runTaskNow = (item: ScheduledDefinition) => {
    const binding = capture()
    const requestId = crypto.randomUUID()
    void feedback.confirm({
      key: `run-scheduled-task-now:${item.id}`,
      title: '立即执行定时任务',
      message: `立即执行「${item.input.name}」一次？本次使用已确认的计划，原定时安排不变，计划里的发送或写入操作仍会执行。`,
      actionLabel: '立即执行',
      busyLabel: '正在提交…',
      onConfirm: async () => {
        const scopeChanged = { success: false as const, message: '当前工作区已切换，请关闭弹窗后重试。' }
        if (!binding.isCurrent()) return scopeChanged
        const result = await model.runNow(item, requestId)
        if (!binding.isCurrent()) return scopeChanged
        if (!result?.success || !result.data) {
          return { success: false, message: result?.error?.message || '提交结果未确认，请查看执行记录后再操作。' }
        }
        workspace.navigate({ name: 'scheduled', taskId: item.id, view: 'history', runId: result.data.runId })
        return { success: true }
      },
    })
  }
  const deleteTask = (item: ScheduledDefinition) => {
    const binding = capture()
    void feedback.confirm({
      key: `delete-scheduled-task:${item.id}`,
      title: '删除定时任务',
      message: `删除「${item.input.name}」？删除后不再调度，已有执行记录和产出文件会保留。`,
      actionLabel: '删除任务',
      busyLabel: '正在删除…',
      onConfirm: async () => {
        if (!binding.isCurrent()) return { success: false, message: '当前工作区已切换，请关闭弹窗后重试。' }
        const result = await model.archive(item)
        return result?.success ? { success: true } : { success: false, message: result?.error?.message || '删除结果未确认，请刷新后重试。' }
      },
    })
  }
  const focusComposer = () => {
    workspace.replaceRoute({ name: 'scheduled' })
    requestAnimationFrame(() => input.current?.focus({ preventScroll: true }))
  }
  const scrollWithComposer = useCallback(() => {
    if (resizeScrollFrame.current !== null) return
    resizeScrollFrame.current = requestAnimationFrame(() => {
      resizeScrollFrame.current = null
      const pane = mainPane.current
      const target = composer.current
      if (!pane || !target) return
      const overflow = target.getBoundingClientRect().bottom - pane.getBoundingClientRect().bottom + 12
      if (overflow > 0) pane.scrollBy({ top: overflow })
    })
  }, [])
  useEffect(() => () => { if (resizeScrollFrame.current !== null) cancelAnimationFrame(resizeScrollFrame.current) }, [])
  const matches = ({ definition }: ScheduledTaskEntry) => `${definition.input.name} ${definition.input.goal}`.toLocaleLowerCase().includes(searchTerm)
  const list = (items: ScheduledTaskEntry[], group: ScheduledTaskGroup) => items.map(({ definition: item, status }) => {
    const inHistory = group === 'history'
    const time = group === 'disabled' ? item.input.scheduledAt : item.nextRunAt
    const timing = time == null ? recurrenceLabel(item) : `${recurrenceLabel(item)} · ${localDateTime(time, item.input.timezone).replace('T', ' ')}`
    const command = model.taskCommands.get(item.id)
    const operation = command?.pending ? command.action : undefined
    const commandError = command?.action === 'save' ? undefined : command?.error
    const label = operation === 'plan' ? '正在生成计划' : commandError ? '操作未完成' : status.state !== 'enabled' ? definitionLabel(status) : undefined
    return <ContentActionMenu key={item.id} className="ent-sch-nav-row"
        label="定时任务操作" triggerLabel={`更多操作：${item.input.name}`} triggerClassName="ent-sch-nav-menu"
        triggerIcon={<MoreHorizontal size={16} aria-hidden />}
        items={scheduledTaskActions(item, runsByDefinition.get(item.id) ?? [], { inHistory, operation, schedulerState: data?.schedulerState }).map(action => ({ ...taskMenuItems[action.id], ...action }))}
        onSelect={({ id }) => {
          switch (id) {
            case 'run-now': runTaskNow(item); break
            case 'edit': case 'reschedule': workspace.navigate({ name: 'scheduled', taskId: item.id, view: 'edit' }); break
            case 'history': open(item.id); break
            case 'pause': void model.pause(item); break
            case 'resume': void model.confirm(item); break
            case 'archive': deleteTask(item); break
          }
        }}>
      <button type="button" className="ent-sch-nav-task" aria-current={selectedId === item.id ? 'page' : undefined} onClick={() => workspace.navigate({ name: 'scheduled', taskId: item.id, view: group === 'disabled' ? 'configuration' : 'history' })}>
        <span className="ent-sch-nav-task-title"><strong title={item.input.name}>{item.input.name}</strong></span>
        <span className="ent-sch-nav-task-meta"><span className="ent-sch-nav-task-recurrence" title={timing}>{timing}</span>{label && <span className="ent-sch-state" title={commandError}>{label}</span>}</span>
      </button>
    </ContentActionMenu>
  })
  const hasCreations = Boolean(data?.creations?.some(item => !item.deleted) || pending.length)
  const creationsView = workspace.route.name === 'scheduled' && workspace.route.view === 'creations'
  const openCreations = () => workspace.replaceRoute({ name: 'scheduled', view: 'creations' })
  const pendingIds = new Set(pending.map(item => item.request.requestId))
  const progress = (data?.creations ?? []).filter(item => !item.deleted && !pendingIds.has(item.id) && (isScheduledCreationWorking(item.stage) || scheduledCreationProgressAction(item)))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(item => ({ id: item.id, title: item.interpretation?.task.title ?? item.request.message, label: isScheduledCreationWorking(item.stage) ? <CreationProgress label={item.correction ? `正在修正（${item.correction.attempt}/2）` : scheduledCreationLabels[item.stage]} reason={item.correction?.reason} startedAt={item.correction?.startedAt ?? item.updatedAt} /> : scheduledCreationLabels[item.stage], working: isScheduledCreationWorking(item.stage) }))
  const progressRows = [...pending.map(item => ({ id: item.request.requestId, title: item.request.message, label: item.sending ? '正在提交任务' : '发送结果未确认', working: item.sending })), ...progress]
    .filter(item => item.title.toLocaleLowerCase().includes(searchTerm))
  const progressWorking = pending.some(item => item.sending) || progress.some(item => item.working)
  const wechatPreview = previewScheduledWechatIntent(scheduledWechatRequestText(continuation?.messages ?? [], mention.submissionText))
  const progressToggleLabel = progressExpanded ? '收起创建进度明细' : '展开创建进度明细'
  const missingTask = workspace.route.name === 'scheduled' && workspace.route.taskId && !selectedDefinition
  const home = !creationsView && !selectedDefinition && !missingTask
  const detail = !creationsView && selectedDefinition

  return <div className="ent-sch-workspace">
    <aside className="ent-sch-sidebar" aria-label="定时任务导航">
      <header><h2>定时任务</h2><button className="ent-sch-close" type="button" aria-label="搜索定时任务" title="搜索定时任务" aria-expanded={searching} onClick={() => { setSearching(value => !value); setSearch('') }}><Search size={17} /></button></header>
      {searching ? <label className="ent-sch-search"><Search size={14} aria-hidden /><input autoFocus type="search" aria-label="搜索任务名称或内容" value={search} onChange={event => setSearch(event.target.value)} /></label> : null}
      <button type="button" className="ent-sch-nav-new" onClick={focusComposer}><Plus size={18} />新建任务</button>
      {hasCreations || creationsView ? <div className="ent-sch-nav-progress">
        <button type="button" className="ent-sch-nav-new" aria-current={creationsView ? 'page' : undefined} onClick={openCreations}><History size={18} aria-hidden />创建进度{progressWorking && <LoaderCircle className="ent-sch-spin" size={14} aria-hidden />}</button>
        {pending.length || progress.length ? <button type="button" className="ent-sch-close" aria-label={progressToggleLabel} title={progressToggleLabel} aria-expanded={progressExpanded} aria-controls={progressSectionId} onClick={() => setProgressExpanded(value => !value)}><ChevronDown size={15} aria-hidden /></button> : null}
      </div> : null}
      <div className="ent-sch-nav-scroll" aria-label="定时任务概览" tabIndex={0}>
        <section id={progressSectionId} className="ent-sch-nav-group" aria-label="定时任务创建进度" hidden={!progressExpanded || !progressRows.length}>{progressRows.map(item =>
          <button type="button" key={item.id} className="ent-sch-nav-task" onClick={openCreations}>
            <span className="ent-sch-nav-task-title"><strong title={item.title}>{item.title}</strong></span>
            <span className="ent-sch-nav-task-meta">{item.working ? <LoaderCircle className="ent-sch-spin" size={13} aria-hidden /> : null}<span className="ent-sch-state" role="status">{item.label}</span></span>
          </button>)}</section>
        {scheduledTaskGroups.map(group => {
          const items = groups[group].filter(matches)
          return <details key={group} ref={element => { groupElements.current[group] = element }} className="ent-sch-nav-fold" open={group !== 'history'}>
            <summary>{scheduledTaskGroupLabels[group]}<ChevronDown size={14} aria-hidden /><small>{items.length}</small></summary>
            {items.length ? <section className="ent-sch-nav-group" aria-label={`${scheduledTaskGroupLabels[group]}的定时任务`}>{list(items, group)}</section> : null}
          </details>
        })}
        {searchTerm && !progressRows.length && !scheduledTaskGroups.some(group => groups[group].some(matches)) ? <p className="ent-sch-search-empty">没有匹配的任务</p> : null}
      </div>
    </aside>
    <section ref={mainPane} className={`ent-sch-main-pane${home ? ' ent-sch-compose-pane' : detail ? ' ent-sch-detail-pane' : ''}`} aria-label="定时任务内容">
      {!home ? <><button type="button" className="ent-btn ghost sm" onClick={() => workspace.replaceRoute({ name: 'scheduled' })}><ArrowLeft size={14} />返回首页</button>{detail ? <ScheduledTaskDetail key={detail.id} definition={detail} workspace={workspace} model={model} onDelete={deleteTask} /> : creationsView ? hasCreations ? <ScheduledCreationList model={model} onResume={resume} onOpen={open} /> : <p role="status">暂无创建进度。</p> : <p role="status">未找到这项任务，请返回首页。</p>}</> : <>
      <div className="ent-sch-home-content" tabIndex={0} aria-label="定时任务创建区">
        <div className="ent-sch-welcome"><img className="ent-sch-clock" src={scheduledClock} width={80} height={80} alt="" /><h2>安排任务</h2>
        <section className="ent-sch-examples" aria-label="定时任务示例"><h3>常用任务</h3>
        <div className="ent-sch-home-grid">{SCHEDULE_EXAMPLES.map(example => <button type="button" key={example.id} className="ent-sch-example" aria-label={`使用示例：${example.title}`} onClick={() => selectExample(example)}><span><strong>{example.title}</strong><span>{example.description}</span></span><Plus size={19} aria-hidden /></button>)}</div>
        </section>
        </div>
      </div>
    <form className="ent-sch-home-compose" onSubmit={event => { event.preventDefault(); submit() }}>
      <div className="ent-sch-home-compose-actions">
        <div className="ent-sch-execution-selects">
          <label className="ent-rs-compact ent-sch-mode" title="执行方式">
            {automatic ? <Users size={16} aria-hidden /> : <UserRound size={16} aria-hidden />}
            <select aria-label="执行方式" value={automatic ? 'auto' : 'employee'} disabled={awaiting}
              onChange={event => setExecution(event.target.value === 'auto' ? { mode: 'auto' } : defaultExecution)}>
              <option value="employee">指定员工</option>
              <option value="auto">多员工编排</option>
            </select>
          </label>
          {!automatic && <ConversationEmployeePicker employees={[generalAssistant([]), ...availableEmployees]}
            employeeId={execution.mode === 'general' ? GENERAL_ASSISTANT_ID : subscriptionId} label="执行员工" disabled={awaiting}
            currentName={execution.mode === 'employee' && !employee ? '原员工暂不可用' : undefined}
            onChange={id => {
              const general = id === GENERAL_ASSISTANT_ID
              setExecution(general ? defaultExecution : { mode: 'employee', subscriptionId: id })
              const allowedModels = general ? authorizedModels : availableEmployees.find(item => item.id === id)?.allowedModels ?? []
              const modelId = resolveTaskModel(allowedModels, defaultModelId, settings.modelId)
              setDraft(value => ({ ...value, settings: { ...value.settings, modelId } }))
            }} />}
        </div>
        <button type="button" className="ent-btn ghost sm" title="设置任务时间和执行权限" onClick={onCreate}>手动设置</button>
      </div>
      {!models.length && execution.mode !== 'employee' && <small role="status">暂无可用于解析描述的模型。</small>}
      {continuation ? <div className="ent-sch-replying"><span>补充：{continuation.interpretation?.task.title ?? continuation.request.message}</span><button type="button" aria-label="退出补充" title="退出补充" disabled={awaiting} onClick={() => { setContinuationId(null); setDraft(emptyScheduledTaskDraft()); setExecution(defaultExecution) }}><X size={14} /></button></div> : null}
      {canSupplement && !!continuation.interpretation?.questions.length ? <ul className="ent-sch-creation-questions">{continuation.interpretation.questions.map((question, index) => <li key={index}>{question.question}</li>)}</ul> : null}
      {canSupplement ? continuation.interpretation?.reasons.map(reason => <p key={reason.code} className="ent-sch-help">{reason.message}</p>) : null}
      <fieldset ref={composer} disabled={sending} className="ent-sch-composer">
        <label className="sr-only" htmlFor="schedule-home-goal">定时任务工作内容</label><FileMentionEditor mention={mention} id="schedule-home-goal" ref={input} {...mention.editorAria} rows={2} value={draft.goal} maxLength={16000} placeholder={continuation ? '补充缺少的信息…' : '安排一项定期完成的工作…'} onChange={event => mention.change(event.currentTarget, (event.nativeEvent as InputEvent).inputType)} onCompositionStart={mention.compositionStart} onCompositionEnd={event => mention.compositionEnd(event.currentTarget)} onKeyDown={event => { mention.keyDown(event); if (!event.defaultPrevented && event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) { event.preventDefault(); submit() } }} />
        <FileMentionChips mention={mention} />
        {wechatPreview.intent ? <p className="ent-sch-help">{describeScheduledWechatIntent(wechatPreview.intent)}</p>
          : wechatPreview.ambiguous ? <p className="ent-sch-help">微信投递内容待明确，请补充正文或具体文件。</p> : null}
        {(files.referenceFiles || files.error) && <div className="ent-file-reference-tools ent-sch-reference-status">{files.referenceFiles && <small>仅用于创建与补充</small>}{files.error && <span role="alert" className="ent-file-mention-error">{files.error}</span>}</div>}
        <ScheduledExecutionFields naturalLanguage leadingAction={<FileMentionPicker mention={mention} />} value={{ ...draft, mode: execution.mode, subscriptionId, settings }} employees={workspace.myEmployees} onChange={patch => setDraft(value => ({ ...value, ...patch, settings: { ...value.settings, ...patch.settings } }))} action={<button type="submit" className="ent-sch-home-send" aria-label={continuation ? '提交补充并继续创建' : '创建并启用定时任务'} title={continuation ? '提交补充并继续创建' : '创建并启用'} disabled={awaiting || files.blocked || !draft.goal.trim() || !settings.workDir.trim() || !models.includes(settings.modelId) || (continuationId !== null && !canSupplement)}><ArrowUp size={19} aria-hidden /></button>} onChooseFolder={async path => {
          try { const chosen = await workspace.chooseFolder(path); setError(null); return chosen }
          catch { setError('无法选择目录，请重试。'); return null }
        }} />
        <ComposerResizeHandle inputRef={input} resizeTargetRef={composer} onResize={scrollWithComposer} />
      </fieldset>
      {error ? <p role="alert" className="ent-sch-modal-error">{error}</p> : null}
    </form>
      </>}
    </section>
    <Dialog.Root open={replacement !== null} onOpenChange={open => { if (!open) setReplacement(null) }}><Dialog.Portal container={container}><Dialog.Overlay className="ent-sch-modal-overlay" /><Dialog.Content role="alertdialog" className="ent-sch-replace-dialog" onCloseAutoFocus={event => { event.preventDefault(); input.current?.focus({ preventScroll: true }) }}><Dialog.Title>替换当前内容？</Dialog.Title><Dialog.Description>当前内容已编辑，使用新示例会替换工作内容，其他设置保持不变。</Dialog.Description><footer><Dialog.Close asChild><button type="button" className="ent-btn">保留内容</button></Dialog.Close><button type="button" className="ent-btn primary" onClick={() => { if (replacement) applyExample(replacement) }}>替换内容</button></footer></Dialog.Content></Dialog.Portal></Dialog.Root>
  </div>
}
