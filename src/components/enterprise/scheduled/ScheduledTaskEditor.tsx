import { useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import type { ScheduledDefinition } from '../../../shared/scheduled-tasks'
import { hasScheduledFullFileAccess, mentionsCountedScheduledClientImages, retiredScheduledExecutionMessage, scheduleInputSchema, scheduledClientImagesMissing, scheduledClientImagesSchema, scheduledGeneralUnavailable } from '../../../shared/scheduled-tasks'
import type { EnterpriseWorkspace } from '../../../features/enterprise/useEnterpriseWorkspace'
import { scheduledSaveTarget, type ScheduledTasksModel } from '../../../features/enterprise/use-scheduled-tasks'
import { initialTiming, timingConfiguration } from '../../../features/enterprise/scheduled-time-form'
import { defaultRunSettings, type RunSettings } from '../../../features/enterprise/run-settings'
import { authorizedScheduledModels, scheduledPermissionsForPreset, type ScheduledTaskDraft } from '../../../features/enterprise/scheduled-task-home'
import { useModelPreference } from '../../workspace/model-preference-scope'
import { resolveTaskModel } from '../../../shared/model-preferences'
import { ScheduledExecutionFields } from './ScheduledExecutionFields'
import { ScheduledTimeSettings } from './ScheduledTimeSettings'
import { ComposerResizeHandle } from '../ComposerResizeHandle'
import { describeScheduledDataRange, scheduledDataBasisSchema, scheduledDataUnitSchema } from '../../../shared/scheduled-data-range'
import { inferScheduledDataRange, initialScheduledRangeFields, parseScheduledRangeFields } from '../../../features/enterprise/scheduled-data-range-form'

interface Props { definition?: ScheduledDefinition; initialDraft?: ScheduledTaskDraft; workspace: EnterpriseWorkspace; model: ScheduledTasksModel; defaultDirectory?: string; openDataRange?: boolean; onSaved?(definition: ScheduledDefinition): void }

export function ScheduledTaskEditor(props: Props & { onClose?(): void; restoreFocus?(): void }) {
  const [parsing, setParsing] = useState(false)
  const [requestId] = useState(() => crypto.randomUUID())
  const panel = useRef<HTMLDivElement>(null)
  const [container] = useState(() => typeof document === 'undefined' ? undefined : document.querySelector<HTMLElement>('.ent-shell') ?? undefined)
  const close = () => props.onClose ? props.onClose() : props.workspace.replaceRoute(props.definition ? { name: 'scheduled', taskId: props.definition.id, view: 'configuration' } : { name: 'scheduled' })
  const busy = props.model.taskCommands.get(scheduledSaveTarget(requestId, props.definition?.id))?.pending || parsing
  return <Dialog.Root open onOpenChange={open => { if (!open && !busy) close() }}>
    <Dialog.Portal container={container}><Dialog.Overlay className="ent-sch-modal-overlay" /><Dialog.Content ref={panel} className="ent-sch-modal" aria-describedby={undefined} onOpenAutoFocus={event => { event.preventDefault(); (props.openDataRange && panel.current?.querySelector<HTMLSelectElement>('#scheduled-range-kind') || panel.current?.querySelector<HTMLInputElement>('.ent-sch-title-input'))?.focus() }} onCloseAutoFocus={event => { if (props.restoreFocus) { event.preventDefault(); props.restoreFocus() } }} onPointerDownOutside={event => event.preventDefault()} onEscapeKeyDown={event => { if (busy || panel.current?.querySelector(':is(.ent-model-trigger, .ent-chat-whobtn)[aria-expanded="true"]')) event.preventDefault() }}>
      <Dialog.Title className="sr-only">{props.definition ? '编辑定时任务' : '新建定时任务'}</Dialog.Title>
      <ScheduledTaskEditorForm {...props} requestId={requestId} onClose={close} parsing={parsing} onParsingChange={setParsing} />
    </Dialog.Content></Dialog.Portal>
  </Dialog.Root>
}

export function ScheduledTaskEditorForm({ definition, initialDraft, workspace, model, defaultDirectory = '', openDataRange = false, requestId, onClose, onSaved, parsing = false, onParsingChange = () => {} }: Props & { requestId: string; onClose(): void; parsing?: boolean; onParsingChange?(value: boolean): void }) {
  const input = useRef<HTMLTextAreaElement>(null)
  // Freeze the revision so polling cannot silently replace the draft during editing.
  const [original] = useState(definition)
  const saved = useRef(original)
  const submitting = useRef(false)
  const [name, setName] = useState(original?.input.name ?? '')
  const prefill = original ? undefined : initialDraft
  const retired = original?.input.mode === 'empty-text' ? original.input.emptyText : undefined
  const [goal, setGoal] = useState(() => {
    if (!retired) return original?.input.goal ?? prefill?.goal ?? ''
    const filename = retired.naming === 'fixed' ? retired.filename : `按${retired.naming === 'started' ? '启动' : '计划'}时间命名（yyyyMMdd-HHmm.txt）`
    return `创建一个 0 字节的空白 .txt 文件：${filename}。不得覆盖已有文件。`
  })
  const [imageCounts, setImageCounts] = useState(() => ({ generate: original?.input.clientImages?.generate ?? 0, edit: original?.input.clientImages?.edit ?? 0 }))
  const requiresImageCounts = (!original || goal.trim() !== original.input.goal) && mentionsCountedScheduledClientImages(goal)
  const [mode, setMode] = useState<ScheduledTaskDraft['mode']>(original && original.input.mode !== 'empty-text' ? original.input.mode ?? 'employee' : prefill?.mode === 'employee' || prefill?.mode === 'auto' ? prefill.mode : 'general')
  const [employeeId, setEmployeeId] = useState(original?.input.subscriptionId ?? prefill?.subscriptionId ?? '')
  const [timing, setTiming] = useState(() => initialTiming(original?.input))
  const storedRange = original?.input.dataRange
  const canInferRange = !original || (!storedRange && !retired && goal.trim() !== original.input.goal)
  const inferred = useMemo(() => canInferRange ? inferScheduledDataRange(goal) : undefined, [canInferRange, goal])
  const [rangeOverride, setRangeOverride] = useState<ReturnType<typeof initialScheduledRangeFields>>()
  const [rangeOpen, setRangeOpen] = useState(openDataRange)
  const rangeControl = useRef<HTMLSelectElement>(null)
  const rangeToggle = useRef<HTMLButtonElement>(null)
  const rangeFields = rangeOverride ?? initialScheduledRangeFields(storedRange ?? (inferred?.kind === 'range' ? inferred.range : undefined))
  const range = parseScheduledRangeFields(rangeFields)
  const ambiguousRange = !rangeOverride && inferred?.kind === 'ambiguous'
  const showRange = rangeOpen || Boolean(rangeOverride || rangeFields.kind || ambiguousRange)
  useEffect(() => { if (rangeOpen) rangeControl.current?.focus() }, [rangeOpen])
  const [draftSettings, setSettings] = useState<RunSettings>(() => ({ ...defaultRunSettings(), workDir: original?.input.workDir ?? prefill?.settings.workDir ?? '', modelId: original?.input.modelId ?? prefill?.settings.modelId ?? '', permissions: scheduledPermissionsForPreset(original ? (hasScheduledFullFileAccess(original.input.permissions) ? 'full-local' : original.input.permissions.preset === 'read-only' ? 'read-only' : 'workspace-edit') : prefill?.settings.permissions.preset ?? 'full-local') }))
  const [error, setError] = useState<string | null>(null)
  const employee = workspace.myEmployees.find(item => item.id === employeeId)
  const available = workspace.myEmployees.filter(item => item.assignedToMe && !['unavailable', 'needs-auth'].includes(item.availability))
  const general = mode === 'general'
  const { defaultModelId } = useModelPreference()
  const generalModels = authorizedScheduledModels(available)
  const settings = { ...draftSettings, workDir: draftSettings.workDir || defaultDirectory,
    modelId: general && !draftSettings.modelId ? resolveTaskModel(generalModels, defaultModelId) : draftSettings.modelId }
  const generalUnavailable = general && !generalModels.includes(settings.modelId)

  const command = model.taskCommands.get(scheduledSaveTarget(requestId, original?.id))
  const busy = command?.pending || parsing
  const saveError = command?.action === 'save' ? command.error : undefined
  const submit = async () => {
    if (submitting.current || busy) return
    setError(null)
    let configuration: ReturnType<typeof timingConfiguration>
    try { configuration = timingConfiguration(timing) }
    catch (failure) { setError(failure instanceof Error ? failure.message : '时间配置无效。'); return }
    if (generalUnavailable) { setError(scheduledGeneralUnavailable); return }
    if (!general && (!available.some(item => item.id === employeeId) || !employee?.allowedModels.includes(settings.modelId))) { setError('请选择可用的伙伴及其允许使用的模型。'); return }
    const { scheduledAt, recurrence } = configuration
    const base = { mode, name, workDir: settings.workDir, scheduledAt, timezone: timing.timezone, recurrence }
    const clientImages = imageCounts.generate || imageCounts.edit ? imageCounts : undefined
    if (requiresImageCounts && !clientImages) { setError(scheduledClientImagesMissing); return }
    if (clientImages && !scheduledClientImagesSchema.safeParse(clientImages).success) { setError('客户端图片交付总数不得超过 32 张。'); return }
    if (!clientImages && original?.input.clientImages && goal.trim() === original.input.goal) { setError('取消客户端图片交付时，请同时修改工作目标。'); return }
    if (ambiguousRange) {
      setError('工作目标中的数据日期不明确，请补充或确认数据范围。')
      if (rangeOpen) rangeControl.current?.focus()
      else rangeToggle.current?.focus()
      return
    }
    if (!range.success) { setRangeOpen(true); setError('请检查数据日期范围：结束日期不得早于开始日期，周期与小时须填写有效整数。'); return }
    const input = scheduleInputSchema.safeParse({ ...base, goal, ...(clientImages ? { clientImages } : {}), ...(range.data ? { dataRange: range.data } : {}), permissions: scheduledPermissionsForPreset(settings.permissions.preset), modelId: settings.modelId, ...(general ? {} : { subscriptionId: employeeId }) })
    if (!input.success) { setError('请检查标题、工作目录、执行设置和时间。'); return }
    submitting.current = true
    try {
      const result = await model.save(requestId, input.data, saved.current)
      if (result?.success && result.data) {
        saved.current = result.data
        if (onSaved) onSaved(result.data)
        else workspace.replaceRoute({ name: 'scheduled', taskId: result.data.id, view: 'configuration' })
      }
    } finally { submitting.current = false }
  }

  return <form className="ent-sch-editor" onSubmit={event => { event.preventDefault(); void submit() }}>
    <header><h2>{original ? '编辑定时任务' : '新建定时任务'}</h2><button type="button" className="ent-sch-close" title="关闭" aria-label="关闭定时任务弹窗" disabled={busy} onClick={onClose}><X size={19} /></button></header>
    <div className="ent-sch-editor-body"><fieldset disabled={busy}>
      <label className="sr-only" htmlFor="scheduled-title">任务名称</label><input id="scheduled-title" className="ent-sch-title-input" value={name} maxLength={160} required onChange={event => setName(event.target.value)} placeholder="定时任务标题" />
      <div className="ent-sch-composer">
        <label className="sr-only" htmlFor="scheduled-goal">工作目标</label><textarea id="scheduled-goal" ref={input} value={goal} maxLength={16000} required rows={5} onChange={event => { setGoal(event.target.value); if (ambiguousRange) { setError(null); setRangeOpen(false) } }} placeholder="描述要完成的工作及需要交付的文件" />
        <ScheduledExecutionFields value={{ goal, mode, subscriptionId: employeeId, settings }} employees={workspace.myEmployees} onChange={patch => { if (patch.mode) setMode(patch.mode); if (patch.subscriptionId !== undefined) setEmployeeId(patch.subscriptionId); if (patch.settings) setSettings(value => ({ ...value, ...patch.settings })) }} action={<ComposerResizeHandle inputRef={input} />} onChooseFolder={async path => { try { return await workspace.chooseFolder(path) } catch { setError('无法选择目录，请重试。'); return null } }} />
      </div>
      {(requiresImageCounts || original?.input.clientImages || !!imageCounts.generate || !!imageCounts.edit) && <div className="ent-sch-repeat" role="group" aria-label="客户端图片交付">
        <div className="ent-sch-time-row"><label htmlFor="scheduled-image-generate">客户端生图（张）</label><input id="scheduled-image-generate" type="number" min={0} max={32} value={imageCounts.generate} onChange={event => setImageCounts(counts => ({ ...counts, generate: Number(event.target.value) }))} /></div>
        <div className="ent-sch-time-row"><label htmlFor="scheduled-image-edit">参考图编辑（张）</label><input id="scheduled-image-edit" type="number" min={0} max={32} value={imageCounts.edit} onChange={event => setImageCounts(counts => ({ ...counts, edit: Number(event.target.value) }))} /></div>
      </div>}
      {retired && <p className="ent-sch-help">{retiredScheduledExecutionMessage}</p>}
      {original?.input.actions?.length ? <p className="ent-sch-help">旧版附加发送已停用。请将仍需发送的对象和正文写入工作目标。</p> : null}
      {(generalUnavailable || !available.length) ? <p className="ent-sch-modal-error" role="status">{general ? scheduledGeneralUnavailable : '当前没有可用伙伴，请先检查伙伴授权。'}</p> : null}
      <ScheduledTimeSettings value={timing} onChange={setTiming} employeeId={employeeId} modelId={settings.modelId} model={model} allowTimeInterpretation={!general} onParsingChange={onParsingChange} />
      {showRange && <div className="ent-sch-repeat ent-sch-data-range" role="group" aria-label="数据日期设置">
        <div className="ent-sch-time-row"><span className="ent-sch-range-summary" aria-live="polite">{ambiguousRange ? '要查询哪个日期或时间段？' : range.success && range.data ? <>数据日期：{describeScheduledDataRange(range.data)}</> : range.success ? '数据日期：仅按工作目标' : '数据日期：待填写'}</span><button type="button" ref={rangeToggle} className="ent-btn sm" aria-expanded={rangeOpen} aria-controls="scheduled-range-fields" onClick={() => setRangeOpen(!rangeOpen)}>{rangeOpen ? '收起数据日期' : ambiguousRange ? '确认数据日期' : '修改数据日期'}</button></div>
        <div id="scheduled-range-fields" hidden={!rangeOpen}>{rangeOpen && <>
        <div className="ent-sch-time-row"><label htmlFor="scheduled-range-kind">数据日期</label><select ref={rangeControl} id="scheduled-range-kind" className="feedback-field" value={rangeFields.kind} onChange={event => { const kind = event.target.value; if (kind === '' || kind === 'fixed' || kind === 'calendar' || kind === 'rolling') { setError(null); setRangeOverride({ ...rangeFields, kind }) } }}>
          <option value="">不单独设置</option><option value="fixed">固定日期</option><option value="calendar">相对自然周期</option><option value="rolling">过去若干小时</option>
        </select></div>
        {rangeFields.kind === 'fixed' && <>
          <div className="ent-sch-time-row"><label htmlFor="scheduled-range-from">开始日期</label><input id="scheduled-range-from" className="feedback-field" type="date" required value={rangeFields.from} onChange={event => setRangeOverride({ ...rangeFields, from: event.target.value })} /></div>
          <div className="ent-sch-time-row"><label htmlFor="scheduled-range-through">结束日期（含）</label><input id="scheduled-range-through" className="feedback-field" type="date" required min={rangeFields.from || undefined} value={rangeFields.through} onChange={event => setRangeOverride({ ...rangeFields, through: event.target.value })} /></div>
        </>}
        {rangeFields.kind === 'calendar' && <>
          <div className="ent-sch-time-row"><label htmlFor="scheduled-range-unit">自然周期</label><select id="scheduled-range-unit" className="feedback-field" value={rangeFields.unit} onChange={event => setRangeOverride({ ...rangeFields, unit: scheduledDataUnitSchema.parse(event.target.value) })}>
            <option value="day">日</option><option value="week">周（周一开始）</option><option value="month">月</option>
          </select></div>
          <div className="ent-sch-time-row"><label htmlFor="scheduled-range-periods">向前推几个周期（0 为本期）</label><input id="scheduled-range-periods" className="feedback-field" type="number" required min={0} max={366} value={rangeFields.periods} onChange={event => setRangeOverride({ ...rangeFields, periods: event.target.value })} /></div>
        </>}
        {rangeFields.kind === 'rolling' && <div className="ent-sch-time-row"><label htmlFor="scheduled-range-hours">过去小时数</label><input id="scheduled-range-hours" className="feedback-field" type="number" required min={1} max={8760} value={rangeFields.hours} onChange={event => setRangeOverride({ ...rangeFields, hours: event.target.value })} /></div>}
        {(rangeFields.kind === 'calendar' || rangeFields.kind === 'rolling') && <div className="ent-sch-time-row"><label htmlFor="scheduled-range-basis">计算基准</label><select id="scheduled-range-basis" className="feedback-field" value={rangeFields.basis} onChange={event => setRangeOverride({ ...rangeFields, basis: scheduledDataBasisSchema.parse(event.target.value) })}>
          <option value="reference">计划时间 / 重跑提交时间</option><option value="started">本轮开始准备</option>
        </select></div>}
        {ambiguousRange && <div className="ent-sch-time-row"><button type="button" className="ent-btn sm" onClick={() => { setRangeOverride(initialScheduledRangeFields()); setError(null); setRangeOpen(false); rangeToggle.current?.focus() }}>仅保留工作目标原文</button></div>}
        </>}</div>
      </div>}
    </fieldset>
    {original && <p className="ent-sch-help">保存后将自动生成工作计划并启用任务。</p>}
    {error || saveError ? <p className="ent-sch-modal-error" role="alert">{error || saveError}</p> : null}</div>
    <footer><button type="button" className="ent-btn" disabled={busy} onClick={onClose}>取消</button><button type="submit" className="ent-btn primary" disabled={busy || generalUnavailable || !name.trim() || !settings.workDir || (!goal.trim() || (!general && !employeeId) || !settings.modelId)}>{command?.pending && command.action === 'save' ? '正在生成并启用…' : original ? '保存并启用' : '创建并启用'}</button></footer>
  </form>
}
