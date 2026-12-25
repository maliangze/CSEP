import { Check, ChevronDown, History, Search } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { scheduleTime, scheduledRunPresentation } from '../../../features/enterprise/scheduled-task-model'
import type { WorkItem } from '../../../features/enterprise/types'
import { scheduledRunRecordedAt } from '../../../shared/scheduled-task-state'
import type { ScheduledOccurrence, ScheduledSnapshot } from '../../../shared/scheduled-tasks'
import { useAnchoredPopover } from '../use-anchored-popover'

function duration({ startedAt, finishedAt }: ScheduledOccurrence) {
  if (startedAt === null || finishedAt === null || finishedAt < startedAt) return '—'
  const seconds = Math.floor((finishedAt - startedAt) / 1000)
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  return (hours ? hours + ' 小时 ' : '') + (minutes ? minutes + ' 分 ' : '') + (seconds % 60) + ' 秒'
}

function trigger(run: ScheduledOccurrence) {
  if (!run.manualRetry) return '定时触发'
  if (run.manualRetry.kind === 'run-now') return '立即执行'
  return run.manualRetry.kind === 'rerun' ? '重新执行' : '手动重试'
}

const allTasks = '全部任务'

function RunTaskFilter({ names, value, onChange }: {
  names: ReadonlyMap<string, string>
  value: string
  onChange(value: string): void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const { root, popover, position } = useAnchoredPopover(open, setOpen)
  const trigger = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const popupId = useId()
  const label = names.get(value) ?? allTasks
  const keyword = query.trim().toLocaleLowerCase()
  const options = [['', allTasks], ...names].filter(([, name]) => name.toLocaleLowerCase().includes(keyword))

  useEffect(() => { if (open) input.current?.focus() }, [open])

  const show = () => {
    setQuery('')
    setOpen(true)
  }
  const choose = (id: string) => {
    onChange(id)
    setOpen(false)
    trigger.current?.focus()
  }
  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter' && event.target === input.current) {
      event.preventDefault()
      if (options.length) choose(options[0][0])
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const buttons = Array.from(popover.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [])
    if (!buttons.length) return
    const current = buttons.indexOf(event.target as HTMLButtonElement)
    const next = event.key === 'ArrowDown' ? (current + 1) % buttons.length : current <= 0 ? buttons.length - 1 : current - 1
    buttons[next]?.focus()
  }

  return <div ref={root} className="ent-sch-task-filter" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
  }}>
    <button ref={trigger} type="button" className="ent-sch-task-filter-trigger" title={label} aria-label={`筛选任务：${label}`}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? popupId : undefined}
      onClick={() => { if (open) setOpen(false); else show() }}
      onKeyDown={event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        event.preventDefault()
        if (open) input.current?.focus()
        else show()
      }}>
      <span>{label}</span><ChevronDown size={14} aria-hidden />
    </button>
    {open && <div ref={popover} className="ent-sch-task-filter-popover" id={popupId} role="dialog" aria-label="筛选任务"
      style={position} onKeyDown={navigate}>
      <label className="ent-sch-task-filter-search">
        <Search size={15} aria-hidden />
        <input ref={input} aria-label="搜索任务名称" placeholder="请搜索任务名称" value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      <div className="ent-sch-task-filter-options" role="listbox" aria-label="任务" tabIndex={-1}>
        {options.map(([id, name]) => <button type="button" role="option" aria-selected={value === id} tabIndex={-1}
          key={id} title={name} onClick={() => choose(id)}>
          <span>{name}</span>{value === id && <Check size={15} aria-hidden />}
        </button>)}
      </div>
      {!options.length && <span className="ent-sch-task-filter-empty" role="status">没有匹配的任务</span>}
    </div>}
  </div>
}

export function ScheduledRunsTable({ data, works, navigation, onOpen }: {
  data: ScheduledSnapshot
  works: readonly WorkItem[]
  navigation: ReactNode
  onOpen(run: ScheduledOccurrence, hasWork: boolean): void
}) {
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('')
  const [task, setTask] = useState('')
  const definitions = useMemo(() => new Map(data.definitions.map(item => [item.id, item.input.name])), [data.definitions])
  const workOrigins = useMemo(() => new Map(works.map(work => [work.id, work.scheduledOrigin])), [works])
  const runs = useMemo(() => data.occurrences.slice().sort((a, b) => scheduledRunRecordedAt(b) - scheduledRunRecordedAt(a)), [data.occurrences])
  const names = new Map<string, string>()
  const statuses = new Set<string>()
  const rows = runs.map(run => {
    const currentName = definitions.get(run.definitionId)
    if (!names.has(run.definitionId)) names.set(run.definitionId, currentName ?? run.input.name)
    const presentation = scheduledRunPresentation(run)
    statuses.add(presentation.label)
    return { run, presentation, currentName }
  })
  const keyword = search.trim().toLocaleLowerCase()
  const visible = rows.filter(({ run, presentation, currentName }) => (!names.has(task) || task === run.definitionId) &&
    (!statuses.has(status) || status === presentation.label) && (run.input.name + ' ' + (currentName ?? '')).toLocaleLowerCase().includes(keyword))

  return <>
    <header className="ent-sch-board-header">
      {navigation}
      <div className="ent-sch-runs-filters">
        <label className="ent-sch-search ent-sch-runs-search">
          <Search size={15} aria-hidden />
          <input type="search" aria-label="搜索运行记录" placeholder="搜索任务名称" value={search} onChange={event => setSearch(event.target.value)} />
        </label>
        <select aria-label="筛选运行状态" value={statuses.has(status) ? status : ''} onChange={event => setStatus(event.target.value)}>
          <option value="">全部状态</option>{[...statuses].map(label => <option key={label}>{label}</option>)}
        </select>
        <RunTaskFilter names={names} value={names.has(task) ? task : ''} onChange={setTask} />
      </div>
    </header>
    {visible.length ? <div className="ent-sch-runs-card" role="region" aria-label="运行记录表格" tabIndex={0}>
      <table className="ent-sch-runs-table">
        <thead><tr>{['任务名称', '状态', '运行时间', '耗时', '触发方式'].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{visible.map(({ run, presentation, currentName }) => {
          const timestamp = run.startedAt ?? scheduledRunRecordedAt(run)
          const { timezone } = run.input
          const timeLabel = scheduleTime(timestamp, timezone)
          const origin = workOrigins.get(run.taskId)
          const hasWork = origin?.definitionId === run.definitionId && origin?.occurrenceId === run.id
          const open = hasWork || currentName !== undefined ? () => onOpen(run, hasWork) : undefined
          return <tr key={run.id} className={open ? 'ent-sch-run-row' : undefined} onClick={open}>
            <th scope="row" title={run.input.name}>{open
              ? <button className="ent-sch-run-title" type="button" aria-label={run.input.name + '，' + timeLabel}>{run.input.name}</button>
              : run.input.name}</th>
            <td><span className={'ent-sch-status ' + presentation.tone}>{presentation.label}</span></td>
            <td><time dateTime={new Date(timestamp).toISOString()} title={timezone}>{timeLabel}</time></td>
            <td>{duration(run)}</td>
            <td>{trigger(run)}</td>
          </tr>
        })}</tbody>
      </table>
    </div> : <div className="ent-sch-empty"><History size={30} aria-hidden /><h3>{runs.length ? '没有匹配的运行记录' : '暂无运行记录'}</h3></div>}
  </>
}
