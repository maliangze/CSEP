import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowLeft, ArrowUp, CalendarClock, ChevronDown, Plus, Search, Sparkles, UserRound, Users, X } from 'lucide-react'
import scheduledClock from '../../../assets/scheduled-clock.png'
import type { ScheduledDefinition } from '../../../shared/scheduled-tasks'
import { hasScheduledFullFileAccess } from '../../../shared/scheduled-tasks'
import { groupScheduledTasks, indexScheduledRuns } from '../../../shared/scheduled-task-state'
import type { EnterpriseWorkspace } from '../../../features/enterprise/useEnterpriseWorkspace'
import type { ScheduledTasksModel } from '../../../features/enterprise/use-scheduled-tasks'
import { authorizedScheduledModels, emptyScheduledTaskDraft, isScheduledEmployeeAvailable, scheduledPermissionsForPreset, SCHEDULE_EXAMPLES } from '../../../features/enterprise/scheduled-task-home'
import { ownsScheduledDefinition, scheduledCreationProgressAction, type ScheduledCreation, type ScheduledCreationExecution, type ScheduledCreationRequest } from '../../../shared/scheduled-creation'
import { creationAccepted } from '../../../features/enterprise/scheduled-task-client'
import { scheduledHistoryRoute, scheduledTaskRuns } from '../../../features/enterprise/scheduled-task-model'
import { previewScheduledWechatIntent, describeScheduledWechatIntent, scheduledWechatRequestText } from '../../../shared/scheduled-wechat-delivery'
import { ScheduledExecutionFields } from './ScheduledExecutionFields'
import { ScheduledCreationList } from './ScheduledCreationList'
import { ScheduledTaskDetail } from './ScheduledTaskDetail'
import { ComposerResizeHandle } from '../ComposerResizeHandle'
import { ConversationEmployeePicker } from '../ConversationEmployeePicker'
import { generalAssistant, GENERAL_ASSISTANT_ID } from '../../../features/enterprise/general-assistant'
import { useModelPreference } from '../../workspace/model-preference-scope'
import { resolveTaskModel } from '../../../shared/model-preferences'
import { FileMentionChips, FileMentionPicker } from '../attachments/FileMentionPicker'
import { FileMentionEditor } from '../attachments/FileMentionEditor'
import { useTextReferenceComposer } from '../attachments/use-text-reference-composer'
import { ScheduledTaskBoard } from './ScheduledTaskBoard'
import { ScheduledRunsTable } from './ScheduledRunsTable'
import { ContentActionMenu, type ContentMenuItem } from '../../ContentCopyMenu'
import { useOperationFeedback } from '../../feedback/use-operation-feedback'

interface Props { workspace: EnterpriseWorkspace; model: ScheduledTasksModel; selectedDefinition?: ScheduledDefinition; defaultDirectory?: string; onCreate(): void }
type Example = typeof SCHEDULE_EXAMPLES[number]
const defaultExecution = { mode: 'general' } satisfies ScheduledCreationExecution
type CreateTaskAction = ContentMenuItem & { id: 'describe' | 'manual' }
const createTaskActions: CreateTaskAction[] = [
  { id: 'describe', label: '描述创建', description: '输入目标，由 AI 生成定时任务配置', icon: Sparkles },
  { id: 'manual', label: '手动创建', description: '直接填写任务内容、执行时间和权限', icon: CalendarClock },
]

export function ScheduledTaskHome({ workspace, model, selectedDefinition, defaultDirectory = '', onCreate }: Props) {
  const { capture } = useOperationFeedback(workspace.attachmentScopeKey)
  const [searching, setSearching] = useState(false)
  const [search, setSearch] = useState('')
  const [batch, setBatch] = useState(false)
  const [returnToRuns, setReturnToRuns] = useState(false)
  const batchToggle = useRef<HTMLButtonElement>(null)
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
  const route = workspace.route.name === 'scheduled' ? workspace.route : { name: 'scheduled' as const }
  const searchTerm = search.trim().toLocaleLowerCase()
  const creationsView = route.view === 'creations'
  const compose = route.view === 'compose'
  const runsView = route.view === 'runs'
  const missingTask = Boolean(route.taskId && !selectedDefinition)
  const detail = !creationsView && !(route.view === 'edit' && route.returnToBoard) && selectedDefinition
  const board = !detail && !creationsView && !compose && !runsView && !missingTask
  useEffect(() => {
    if (!board) setBatch(false)
  }, [board])
  useEffect(() => {
    if (compose) input.current?.focus({ preventScroll: true })
  }, [compose])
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
  const openCard = (item: ScheduledDefinition, fallback: 'configuration' | 'history') => {
    const worksById = new Map(workspace.works.map(work => [work.id, work]))
    const latest = scheduledTaskRuns(data, item.id).find(run => {
      const work = worksById.get(run.taskId)
      return work?.workType.state === 'resolved' && work.workType.kind === 'arrangement' &&
        work.scheduledOrigin?.definitionId === run.definitionId && work.scheduledOrigin.occurrenceId === run.id
    })
    workspace.navigate(latest ? { name: 'work', workId: latest.taskId } : { name: 'scheduled', taskId: item.id, view: fallback })
  }
  const runTaskNow = async (item: ScheduledDefinition) => {
    const binding = capture()
    const result = await model.runNow(item, crypto.randomUUID())
    if (!binding.isCurrent()) return
    if (!result?.success || !result.data) {
      binding.show(result?.error?.message || '提交结果未确认，请查看执行记录后再操作。')
      return
    }
    workspace.navigate({ name: 'scheduled', taskId: item.id, view: 'history', runId: result.data.runId })
  }
  const deleteTask = async (item: ScheduledDefinition) => {
    const binding = capture()
    const result = await model.archive(item)
    if (!result?.success) binding.show(result?.error?.message || '删除结果未确认，请刷新后重试。')
  }
  const focusComposer = () => {
    if (compose) input.current?.focus({ preventScroll: true })
    else workspace.navigate({ name: 'scheduled', view: 'compose' })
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
  const hasCreations = Boolean(data?.creations?.some(item => !item.deleted) || pending.length)
  const wechatPreview = previewScheduledWechatIntent(scheduledWechatRequestText(continuation?.messages ?? [], mention.submissionText))
  const closeBatch = () => {
    setBatch(false)
    batchToggle.current?.focus()
  }
  const openList = (showRuns: boolean) => {
    setReturnToRuns(false)
    setSearching(false)
    setSearch('')
    workspace.replaceRoute(showRuns ? { name: 'scheduled', view: 'runs' } : { name: 'scheduled' })
  }

  const listNavigation = <div className="ent-sch-board-pages" role="group" aria-label="定时任务页面">
    <button type="button" aria-pressed={board} onClick={() => { if (!board) openList(false) }}>定时任务</button>
    <button type="button" aria-pressed={runsView} onClick={() => { if (!runsView) openList(true) }}>运行记录</button>
  </div>

  return <section ref={mainPane} className={'ent-sch-main-pane ent-sch-board-pane' + (compose ? ' ent-sch-compose-pane' : detail ? ' ent-sch-detail-pane' : '')} aria-label="定时任务内容">
    {board && <header className="ent-sch-board-header">
      {listNavigation}
      <div className="ent-sch-board-toolbar">
          {searching && <label className="ent-sch-search"><Search size={14} aria-hidden />
            <input autoFocus type="search" aria-label="搜索任务名称或内容" value={search}
              onChange={event => setSearch(event.target.value)} />
          </label>}
          <button className="ent-sch-close" type="button" aria-label="搜索定时任务" title="搜索"
            aria-expanded={searching} onClick={() => { setSearching(value => !value); setSearch('') }}><Search size={17} aria-hidden /></button>
          <button ref={batchToggle} type="button" className="ent-btn ent-sch-batch-toggle" aria-pressed={batch}
            onClick={() => setBatch(value => !value)}>{batch ? <><X size={15} aria-hidden />取消批量管理</> : '批量管理'}</button>
          <ContentActionMenu<CreateTaskAction> label="新建定时任务方式" triggerLabel="新建定时任务" triggerTitle="新建"
            triggerClassName="ent-btn primary" triggerIcon={<><Plus size={16} aria-hidden />新建<ChevronDown size={14} aria-hidden /></>}
            items={createTaskActions} onSelect={action => { if (action.id === 'manual') onCreate(); else focusComposer() }} />
      </div>
    </header>}
    {board && <ScheduledTaskBoard entries={[...groups.enabled, ...groups.disabled, ...groups.history]}
      runsByDefinition={runsByDefinition} model={model} search={searchTerm} batch={batch} onExitBatch={closeBatch}
      onCreate={focusComposer} onOpenCard={openCard} scopeKey={workspace.attachmentScopeKey} container={container}
      onAction={(action, item) => {
        switch (action) {
          case 'run-now': void runTaskNow(item); break
          case 'edit': case 'reschedule': workspace.navigate({ name: 'scheduled', taskId: item.id, view: 'edit', returnToBoard: true }); break
          case 'history': open(item.id); break
          case 'configuration': workspace.navigate({ name: 'scheduled', taskId: item.id, view: 'configuration' }); break
          case 'pause': void model.pause(item); break
          case 'resume': void model.confirm(item); break
          case 'archive': void deleteTask(item); break
        }
      }} />}
    {runsView && data && <ScheduledRunsTable data={data} works={workspace.works} navigation={listNavigation} onOpen={(run, hasWork) => {
      if (hasWork) {
        workspace.navigate({ name: 'work', workId: run.taskId })
        return
      }
      setReturnToRuns(true)
      workspace.navigate(scheduledHistoryRoute({ definitionId: run.definitionId, occurrenceId: run.id }))
    }} />}
    {!board && !runsView && <button type="button" className="ent-sch-back" onClick={() => openList(Boolean(detail && returnToRuns))}>
      <ArrowLeft size={14} aria-hidden />{detail && returnToRuns ? '返回运行记录' : '返回首页'}
    </button>}
    {detail ? <ScheduledTaskDetail key={detail.id} definition={detail} workspace={workspace} model={model} onDelete={deleteTask} />
      : creationsView ? hasCreations ? <ScheduledCreationList model={model} onResume={resume} onOpen={open} /> : <p role="status">暂无创建进度。</p>
      : missingTask ? <p role="status">未找到这项任务，请返回首页。</p>
      : compose && <>
      <div className="ent-sch-home-content" tabIndex={0} aria-label="定时任务创建区">
        <div className="ent-sch-welcome"><img className="ent-sch-clock" src={scheduledClock} width={80} height={80} alt="" /><h2>今天想安排什么工作？</h2><p>选择常用任务开始，或直接描述希望元机定期完成的工作。</p>
        <section className="ent-sch-examples" aria-label="定时任务示例"><h3>常用任务</h3>
        <div className="ent-sch-home-grid">{SCHEDULE_EXAMPLES.map(example => <button type="button" key={example.id} className="ent-sch-example" aria-label={`使用示例：${example.title}`} onClick={() => selectExample(example)}><span><strong>{example.title}</strong><span>{example.description}</span></span><Plus size={19} aria-hidden /></button>)}<button type="button" className="ent-sch-example ent-sch-manual-example" aria-label="手动创建定时任务" onClick={onCreate}><span><strong>手动创建</strong><span>从空白任务开始，自行设置工作内容和执行安排</span></span><CalendarClock size={19} aria-hidden /></button></div>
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
              <option value="employee">指定伙伴</option>
              <option value="auto">多伙伴编排</option>
            </select>
          </label>
          {!automatic && <ConversationEmployeePicker employees={[generalAssistant([]), ...availableEmployees]}
            employeeId={execution.mode === 'general' ? GENERAL_ASSISTANT_ID : subscriptionId} label="执行伙伴" disabled={awaiting}
            currentName={execution.mode === 'employee' && !employee ? '原伙伴暂不可用' : undefined}
            onChange={id => {
              const general = id === GENERAL_ASSISTANT_ID
              setExecution(general ? defaultExecution : { mode: 'employee', subscriptionId: id })
              const allowedModels = general ? authorizedModels : availableEmployees.find(item => item.id === id)?.allowedModels ?? []
              const modelId = resolveTaskModel(allowedModels, defaultModelId, settings.modelId)
              setDraft(value => ({ ...value, settings: { ...value.settings, modelId } }))
            }} />}
        </div>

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
    <Dialog.Root open={replacement !== null} onOpenChange={open => { if (!open) setReplacement(null) }}><Dialog.Portal container={container}><Dialog.Overlay className="ent-sch-modal-overlay" /><Dialog.Content role="alertdialog" className="ent-sch-replace-dialog" onCloseAutoFocus={event => { event.preventDefault(); input.current?.focus({ preventScroll: true }) }}><Dialog.Title>替换当前内容？</Dialog.Title><Dialog.Description>当前内容已编辑，使用新示例会替换工作内容，其他设置保持不变。</Dialog.Description><footer><Dialog.Close asChild><button type="button" className="ent-btn">保留内容</button></Dialog.Close><button type="button" className="ent-btn primary" onClick={() => { if (replacement) applyExample(replacement) }}>替换内容</button></footer></Dialog.Content></Dialog.Portal></Dialog.Root>
  </section>
}
