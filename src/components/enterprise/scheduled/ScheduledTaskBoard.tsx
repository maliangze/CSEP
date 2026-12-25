import * as Dialog from '@radix-ui/react-dialog'
import { CalendarClock, History, MoreHorizontal, Pencil, Play, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { ScheduledTasksModel } from '../../../features/enterprise/use-scheduled-tasks'
import { definitionLabel, recurrenceLabel, scheduleTime, scheduledTaskActions } from '../../../features/enterprise/scheduled-task-model'
import type { ScheduledTaskEntry } from '../../../shared/scheduled-task-state'
import type { ScheduledDefinition, ScheduledOccurrence } from '../../../shared/scheduled-tasks'
import { ContentActionMenu, type ContentMenuItem } from '../../ContentCopyMenu'
import { useOperationFeedback } from '../../feedback/use-operation-feedback'

type TaskAction = ReturnType<typeof scheduledTaskActions>[number]['id']
type CardAction = TaskAction | 'configuration'
type MenuAction = 'history' | 'configuration' | 'archive'
const taskMenuItems: Record<MenuAction, ContentMenuItem> = {
  history: { label: '查看运行记录', icon: History },
  configuration: { label: '打开任务', icon: CalendarClock },
  archive: { label: '删除任务', icon: Trash2, separator: true, danger: true },
}
const filters = [
  ['all', '全部'], ['enabled', '已启用'], ['paused', '已暂停'], ['deleted', '已删除'],
] as const
type Filter = typeof filters[number][0]

function inFilter({ status }: ScheduledTaskEntry, filter: Filter) {
  switch (filter) {
    case 'all': return status.group !== 'history'
    case 'enabled': return status.group === 'enabled'
    case 'paused': return status.state === 'paused' || status.state === 'ended'
    case 'deleted': return status.state === 'deleted'
  }
}

function nextExecutionLabel(time: number, timezone: string, now: number) {
  const minutes = Math.ceil((time - now) / 60_000)
  if (minutes <= 0) return '等待执行'
  if (minutes < 60) return minutes + ' 分钟后执行'
  if (minutes < 24 * 60) return Math.floor(minutes / 60) + ' 小时后执行'
  return scheduleTime(time, timezone)
}

interface BoardProps {
  entries: ScheduledTaskEntry[]
  runsByDefinition: ReadonlyMap<string, ScheduledOccurrence[]>
  model: ScheduledTasksModel
  search: string
  batch: boolean
  onExitBatch(): void
  onCreate(): void
  onOpenCard(item: ScheduledDefinition, fallback: 'configuration' | 'history'): void
  onAction(action: CardAction, item: ScheduledDefinition): void
  scopeKey: string
  container?: HTMLElement
}

export function ScheduledTaskBoard({ entries, runsByDefinition, model, search, batch, onExitBatch, onCreate, onOpenCard, onAction, scopeKey, container }: BoardProps) {
  const { capture } = useOperationFeedback(scopeKey)
  const [filter, setFilter] = useState<Filter>('all')
  const [selected, setSelected] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [confirmation, setConfirmation] = useState<ScheduledDefinition[] | null>(null)
  const [deleting, setDeleting] = useState(false)
  const deleteInFlight = useRef(false)
  const selectAll = useRef<HTMLInputElement>(null)
  const deleteButton = useRef<HTMLButtonElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(interval)
  }, [])
  useEffect(() => {
    if (!batch) setSelected(new Map())
  }, [batch])

  const filtered = entries.filter(entry => inFilter(entry, filter) &&
    (entry.definition.input.name + ' ' + entry.definition.input.goal).toLocaleLowerCase().includes(search))
  const cards = filtered.map(entry => {
    const item = entry.definition
    const command = model.taskCommands.get(item.id)
    const actions = scheduledTaskActions(item, runsByDefinition.get(item.id) ?? [], {
      inHistory: entry.status.group === 'history', operation: command?.pending ? command.action : undefined, now,
      schedulerState: model.data?.schedulerState,
    })
    const archive = actions.find(action => action.id === 'archive')
    return { ...entry, actions, archive, command }
  })
  const selectable = cards.filter(card => card.archive && !card.archive.disabledReason).map(card => card.definition)
  const selection = selectable.filter(item => selected.get(item.id) === item.revision)
  const allSelected = selectable.length > 0 && selection.length === selectable.length
  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = selection.length > 0 && !allSelected
  }, [allSelected, batch, selection.length])
  useEffect(() => {
    setSelected(current => current.size ? new Map() : current)
  }, [search])

  const archiveSelection = async () => {
    if (!confirmation || deleteInFlight.current) return
    const binding = capture()
    deleteInFlight.current = true
    setDeleting(true)
    const failures: string[] = []
    let deleted = 0
    try {
      for (const item of confirmation) {
        if (!binding.isCurrent()) break
        let reason: string | undefined
        try {
          const result = await model.archive(item)
          if (result?.success) deleted++
          else reason = result?.error?.message || '删除结果未确认'
        } catch {
          reason = '删除结果未确认'
        }
        if (reason) failures.push(item.input.name + '（' + reason + '）')
      }
      if (!binding.isCurrent()) return
      setSelected(new Map())
      setConfirmation(null)
      if (failures.length) binding.show('已删除 ' + deleted + ' 项。以下任务未确认删除：' + failures.join('、'))
      else binding.show('已删除 ' + deleted + ' 项定时任务。', 'success')
      onExitBatch()
    } finally {
      deleteInFlight.current = false
      if (binding.isCurrent()) setDeleting(false)
    }
  }

  return <>
    <div className="ent-sch-board-filters" role="group" aria-label="任务状态">
      {filters.map(([id, label]) => <button type="button" key={id} aria-pressed={filter === id} onClick={() => {
        if (filter === id) return
        setFilter(id)
        setSelected(new Map())
      }}>{label}<small>{entries.filter(entry => inFilter(entry, id)).length}</small></button>)}
    </div>
    <div className="ent-sch-board-scroll" role="region" aria-label="定时任务列表" tabIndex={0}>
      {cards.length ? <div className="ent-sch-board-grid">{cards.map(({ definition: item, status, actions, archive, command }) => {
        const runNow = actions.find(action => action.id === 'run-now')
        const edit = actions.find(action => action.id === 'edit' || action.id === 'reschedule')
        const toggle = actions.find(action => action.id === 'pause' || action.id === 'resume')
        const canSelect = Boolean(archive && !archive.disabledReason)
        const checked = canSelect && selected.get(item.id) === item.revision
        const openCard = () => onOpenCard(item, status.group === 'disabled' ? 'configuration' : 'history')
        const updateSelection = (checked: boolean) => {
          if (deleting || !canSelect) return
          setSelected(current => {
            const next = new Map(current)
            if (checked) next.set(item.id, item.revision)
            else next.delete(item.id)
            return next
          })
        }
        const menu: (ContentMenuItem & { id: MenuAction })[] = [
          { id: 'history', ...taskMenuItems.history },
          { id: 'configuration', ...taskMenuItems.configuration },
        ]
        if (archive) menu.push({ ...taskMenuItems.archive, id: 'archive', disabledReason: archive.disabledReason })
        return <article className="ent-sch-board-card" key={item.id} data-selected={batch && checked} aria-label={item.input.name}
          onClick={event => {
            const target = event.target
            if (!(target instanceof Element) || !event.currentTarget.contains(target) || target.closest('button, input, [role="menu"]')) return
            if (batch) updateSelection(!checked)
            else openCard()
          }}>
          <header>
            <div className="ent-sch-board-title-row">
              {batch && <input className="ent-sch-board-check" type="checkbox" aria-label={'选择' + item.input.name}
                title={archive?.disabledReason} disabled={deleting || !canSelect} checked={checked}
                onChange={event => updateSelection(event.target.checked)} />}
              <h3>{batch
                ? <span title={item.input.name}>{item.input.name}</span>
                : <button type="button" title={item.input.name} onClick={openCard}>{item.input.name}</button>}</h3>
            </div>
            {!batch && <div className="ent-sch-board-card-actions">
              {runNow && <button className="ent-sch-close" type="button" aria-label={'立即执行：' + item.input.name} title={runNow.disabledReason ?? '立即执行'}
                disabled={Boolean(runNow.disabledReason)} onClick={() => onAction(runNow.id, item)}><Play size={15} aria-hidden /></button>}
              {edit && <button className="ent-sch-close" type="button" aria-label={(edit.id === 'edit' ? '编辑任务：' : '重新安排：') + item.input.name}
                title={edit.disabledReason ?? (edit.id === 'edit' ? '编辑任务' : '重新安排')} disabled={Boolean(edit.disabledReason)} onClick={() => onAction(edit.id, item)}><Pencil size={15} aria-hidden /></button>}
              <ContentActionMenu label="定时任务操作" triggerLabel={'更多操作：' + item.input.name} triggerClassName="ent-sch-close"
                triggerIcon={<MoreHorizontal size={16} aria-hidden />} openOnContextMenu={false}
                items={menu} onSelect={({ id }) => onAction(id, item)} />
            </div>}
            {toggle && <button className="ent-sch-board-switch" role="switch" type="button" aria-checked={item.enabled}
              aria-label={item.input.name + '的调度'} title={toggle.disabledReason ?? (item.enabled ? '暂停后续调度' : '恢复调度')}
              disabled={Boolean(toggle.disabledReason) || deleting} onClick={() => onAction(toggle.id, item)} />}
          </header>
          <p className="ent-sch-board-goal" title={item.input.goal}>{item.input.goal}</p>
          <footer>
            <span title={scheduleTime(item.input.scheduledAt, item.input.timezone)}><CalendarClock size={14} aria-hidden />{recurrenceLabel(item)}</span>
            {command?.pending ? <span role="status">{command.action === 'plan' ? '正在生成计划' : '正在处理'}</span>
              : command?.error && command.action !== 'save' ? <span className="ent-sch-board-error" role="status" title={command.error}>操作未完成</span>
              : status.state === 'enabled' && item.nextRunAt != null
                ? <span title={scheduleTime(item.nextRunAt, item.input.timezone)}>{nextExecutionLabel(item.nextRunAt, item.input.timezone, now)}</span>
                : <span className={'ent-sch-board-state ' + status.state}
                    data-run-status={status.state === 'executing' ? status.runStatus : undefined}>
                    {definitionLabel(status)}
                  </span>}
          </footer>
        </article>
      })}</div> : <div className="ent-sch-empty"><CalendarClock size={30} aria-hidden />
        <h3>{search ? '没有匹配的任务' : filter === 'all' ? '还没有定时任务' : '此状态下暂无任务'}</h3>
        {!search && filter === 'all' && <button type="button" className="ent-btn sm" onClick={onCreate}>新建任务</button>}
      </div>}
    </div>
    {batch && <footer className="ent-sch-batch-bar" aria-label="批量管理操作">
      <label><input className="ent-sch-board-check" type="checkbox" ref={selectAll} checked={allSelected} disabled={deleting || !selectable.length}
        onChange={event => setSelected(event.target.checked ? new Map(selectable.map(item => [item.id, item.revision])) : new Map())} />全选</label>
      <span role="status">已选中 {selection.length} 项</span>
      <button ref={deleteButton} type="button" className="ent-btn danger" disabled={!selection.length || deleting}
        onClick={() => setConfirmation(selection)}>删除</button>
    </footer>}
    <Dialog.Root open={confirmation !== null} onOpenChange={open => { if (!open && !deleteInFlight.current) setConfirmation(null) }}>
      <Dialog.Portal container={container}>
        <Dialog.Overlay className="ent-sch-modal-overlay" />
        <Dialog.Content role="alertdialog" className="ent-sch-replace-dialog" aria-busy={deleting}
          onOpenAutoFocus={event => { event.preventDefault(); cancelButton.current?.focus() }}
          onCloseAutoFocus={event => { event.preventDefault(); deleteButton.current?.focus() }}>
          <Dialog.Title>删除 {confirmation?.length} 项定时任务？</Dialog.Title>
          <Dialog.Description>这些任务将移入历史任务，已有运行记录仍可查看。</Dialog.Description>
          <ul className="ent-sch-batch-names">{confirmation?.map(item => <li key={item.id}>{item.input.name}</li>)}</ul>
          <footer><Dialog.Close asChild><button ref={cancelButton} type="button" className="ent-btn" disabled={deleting}>取消</button></Dialog.Close>
            <button type="button" className="ent-btn danger" disabled={deleting} onClick={() => void archiveSelection()}>{deleting ? '正在删除…' : '确认删除'}</button></footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </>
}
