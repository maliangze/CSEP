import { ChevronDown, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, CircleAlert, CircleCheck, CircleHelp, Layers, ListFilter, LoaderCircle, MessageSquare, MoreHorizontal, Pin, Plus, RotateCcw, Search, Square, Workflow, X } from 'lucide-react'
import { memo } from 'react'
import { IconHint } from '../../components/enterprise/IconHint'
import { messageSummary } from '../../features/enterprise/message-markdown'
import { WorkStatusIcon, WorkTypeTag, workStatusLabel, workTypeLabel } from '../../components/enterprise/WorkIndicators'
import type { WorkItem } from '../../features/enterprise/types'
import { countWorkRecordStatuses, countWorkRecordTypes, countUnresolvedWorkRecordTypes, type WorkRecordBucket, type WorkRecordFilterState, type WorkRecordTypeFilter } from '../../features/enterprise/work-record-filters'
import { relativeTime } from '../../features/enterprise/vocabulary'
import { workListActivityAt } from '../../features/enterprise/work-hub-state'
import type { WorkListPagination } from '../../features/enterprise/use-work-list-pagination'
import { PageSizeControl } from '../../components/enterprise/PageSizeControl'

const BUCKETS: { id: WorkRecordBucket; label: string; icon: typeof Layers }[] = [
  { id: 'all', label: '全部工作', icon: Layers },
  { id: 'active', label: '工作中', icon: LoaderCircle },
  { id: 'mine', label: '待处理', icon: CircleAlert },
  { id: 'done', label: '已完成', icon: CircleCheck },
  { id: 'stopped', label: '未完成（失败或终止）', icon: Square },
]
const TYPES: { id: WorkRecordTypeFilter; label: string; icon: typeof Layers }[] = [
  { id: 'all', label: '全部类型', icon: ListFilter },
  { id: 'conversation', label: '会话', icon: MessageSquare },
  { id: 'arrangement', label: '编排', icon: Workflow },
]

const WorkSummary = memo(function WorkSummary({ content }: { content: string }) {
  return <span className="ent-work-row-summary">{messageSummary(content)}</span>
})

interface Props {
  works: WorkItem[]
  records: WorkItem[]
  pagination: WorkListPagination
  selectedWorkId: string | null
  filters: WorkRecordFilterState
  filtersOpen?: boolean
  onToggleFilters?: () => void
  onFilters: (filters: WorkRecordFilterState) => void
  onSelect: (id: string) => void
  onCreate: () => void
  onClose: () => void
  onRetryTypes: () => void
  menuWorkId: string | null
  onWorkMenu: (workId: string, trigger: HTMLElement, point?: { x: number; y: number }) => void
}

export function WorkListPane({ works, records, pagination, selectedWorkId, filters, filtersOpen = false, onToggleFilters, onFilters, onSelect, onCreate, onClose, onRetryTypes, menuWorkId, onWorkMenu }: Props) {
  const statuses = countWorkRecordStatuses(works, filters)
  const types = countWorkRecordTypes(works, filters)
  const unresolved = countUnresolvedWorkRecordTypes(works, filters)
  const activeFilterLabels = [
    filters.bucket !== 'all' ? BUCKETS.find(item => item.id === filters.bucket)?.label : null,
    filters.workType !== 'all' ? TYPES.find(item => item.id === filters.workType)?.label : null,
  ].filter((label): label is string => Boolean(label))
  const hasActiveFilter = activeFilterLabels.length > 0
  const filterToggleLabel = filtersOpen
    ? '收起筛选'
    : hasActiveFilter
      ? `展开筛选（已选：${activeFilterLabels.join('、')}）`
      : '展开筛选'
  return <aside className="ent-work-list" aria-label="工作列表" tabIndex={-1}>
    <div className={`ent-work-list-top${filtersOpen ? ' filters-open' : ''}`}>
      <header className="ent-work-list-heading">
        <label className="ent-work-search"><Search size={15} aria-hidden /><input type="search" placeholder="搜索工作或员工" aria-label="搜索工作或员工" value={filters.search} onChange={event => onFilters({ ...filters, search: event.target.value })} /></label>
        <IconHint label={filterToggleLabel} side="bottom"><button type="button" aria-label={filterToggleLabel} aria-expanded={filtersOpen} aria-controls="ent-work-filters-panel" className={`ent-work-icon ent-work-filter-toggle${hasActiveFilter ? ' has-active-filter' : ''}`} onClick={onToggleFilters}><ChevronDown size={16} aria-hidden /></button></IconHint>
        <IconHint label="新建工作" side="bottom"><button type="button" aria-label="新建工作" className="ent-work-icon create" onClick={onCreate}><Plus size={18} aria-hidden /></button></IconHint>
        <IconHint label="收起工作列表" side="bottom"><button type="button" aria-label="收起工作列表" className="ent-work-icon" onClick={onClose}><X size={16} aria-hidden /></button></IconHint>
      </header>
      <div id="ent-work-filters-panel" className={`ent-work-filters-panel${filtersOpen ? ' is-open' : ''}`} aria-hidden={!filtersOpen}>
        <div className="ent-work-filters-panel-inner">
          <div className="ent-work-filters status-filters" role="group" aria-label="按状态筛选工作">
            {BUCKETS.map(({ id, label, icon: Icon }) => <IconHint key={id} label={`${label} · ${statuses[id]} 项`} side="bottom"><button type="button" className={`bucket-${id}`} aria-label={`${label}，${statuses[id]} 项`} aria-pressed={filters.bucket === id} tabIndex={filtersOpen ? undefined : -1} onClick={() => onFilters({ ...filters, bucket: id })}><Icon size={16} className={id === 'active' && statuses.active > 0 ? 'ent-spin' : undefined} aria-hidden /><span>{statuses[id]}</span></button></IconHint>)}
          </div>
          <div className="ent-work-filters type-filters" role="group" aria-label="按类型筛选工作">
            {TYPES.map(({ id, label, icon: Icon }) => <IconHint key={id} label={`${label} · ${types[id]} 项`} side="bottom"><button type="button" aria-label={`${label}，${types[id]} 项`} aria-pressed={filters.workType === id} tabIndex={filtersOpen ? undefined : -1} onClick={() => onFilters({ ...filters, workType: id })}><Icon size={14} aria-hidden /><span>{types[id]}</span></button></IconHint>)}
            {unresolved.loading > 0 && <IconHint label={`${unresolved.loading} 项工作类型加载中，仅显示在全部类型中`}><span role="status" tabIndex={filtersOpen ? 0 : -1} aria-label={`${unresolved.loading} 项工作类型加载中`}><LoaderCircle size={14} className="ent-spin" aria-hidden /></span></IconHint>}
            {unresolved.unavailable > 0 && <IconHint label={`${unresolved.unavailable} 项工作类型暂不可用，点击重试`}><button type="button" tabIndex={filtersOpen ? undefined : -1} onClick={onRetryTypes} aria-label="重新读取工作类型"><CircleHelp size={14} aria-hidden /></button></IconHint>}
          </div>
        </div>
      </div>
    </div>
    <div className="ent-work-list-scroll" ref={pagination.listRef}>
      {!records.length && <div className="ent-work-list-empty"><p>{works.length ? '没有符合筛选条件的工作' : '还没有工作'}</p>{works.length ? <button type="button" className="ent-btn sm ghost" onClick={() => onFilters({ bucket: 'all', workType: 'all', search: '' })}><RotateCcw size={14} aria-hidden />清除筛选</button> : <button type="button" className="ent-btn sm ghost" onClick={onCreate}><Plus size={14} aria-hidden />开始第一项工作</button>}</div>}
      {records.map(work => {
        const latest = work.messages.at(-1)
        const backgroundLabel = work.backgroundSummary?.active || work.backgroundSummary?.needsReview ? workStatusLabel(work) : ''
        const summary = work.nextUserAction || backgroundLabel || latest?.content || latest?.attachments?.map(attachment => attachment.displayName).join('、')
          || work.goal || (work.hasInitialAttachments ? '' : '尚无消息')
        return <div key={work.recordKey ?? work.id} className="ent-work-row-wrap">
        <button type="button" className={`ent-work-row${work.id === selectedWorkId ? ' selected' : ''}`} aria-current={work.id === selectedWorkId ? 'true' : undefined} aria-label={`${work.title}，${workStatusLabel(work)}，${workTypeLabel(work.workType)}`} aria-keyshortcuts="Shift+F10" onClick={() => onSelect(work.id)}
          onContextMenu={event => { event.preventDefault(); onWorkMenu(work.id, event.currentTarget, { x: event.clientX, y: event.clientY }) }}
          onKeyDown={event => { if ((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') { event.preventDefault(); onWorkMenu(work.id, event.currentTarget) } }}>
        <WorkStatusIcon work={work} focusable={false} />
        <span className="ent-work-row-body"><span className="ent-work-row-title"><strong>{work.title || '未命名工作'}</strong>{work.pinnedAt ? <span className="ent-work-pinned" role="img" aria-label="已置顶"><Pin size={12} aria-hidden /></span> : null}<WorkTypeTag workType={work.workType} focusable={false} /></span>{summary ? <WorkSummary content={summary} /> : null}<span className="ent-work-row-meta"><span>{work.currentEmployeeName || '待分配员工'}</span><time>{relativeTime(workListActivityAt(work))}</time></span></span>
        </button>
        <IconHint label="更多操作"><button type="button" className="ent-work-row-menu" aria-label={`更多操作：${work.title || '未命名工作'}`} aria-haspopup="menu" aria-expanded={menuWorkId === work.id} aria-controls={menuWorkId === work.id ? 'ent-work-context-menu' : undefined} onClick={event => onWorkMenu(work.id, event.currentTarget)}><MoreHorizontal size={16} aria-hidden /></button></IconHint>
      </div>})}
    </div>
    <nav className="ent-work-pagination" aria-label="工作列表分页">
      <div className="ent-work-pagination-summary">
        <span className="ent-work-pagination-count">共 {pagination.total} 项</span>
        <PageSizeControl pageSize={pagination.pageSize} choice={pagination.pageSizeChoice} onChange={pagination.onPageSizeChange} />
      </div>
      <div className="ent-work-pagination-controls">
        <IconHint label="第一页" side="top"><button type="button" className="ent-work-icon" aria-label="第一页" disabled={pagination.page === 1} onClick={() => pagination.onPageChange(1)}><ChevronsLeft size={16} aria-hidden /></button></IconHint>
        <IconHint label="上一页" side="top"><button type="button" className="ent-work-icon" aria-label="上一页" disabled={pagination.page === 1} onClick={() => pagination.onPageChange(pagination.page - 1)}><ChevronLeft size={16} aria-hidden /></button></IconHint>
        <span className="ent-work-pagination-page" role="status" aria-live="polite" aria-atomic="true">{pagination.page} / {pagination.pageCount}</span>
        <IconHint label="下一页" side="top"><button type="button" className="ent-work-icon" aria-label="下一页" disabled={pagination.page === pagination.pageCount} onClick={() => pagination.onPageChange(pagination.page + 1)}><ChevronRight size={16} aria-hidden /></button></IconHint>
        <IconHint label="最后一页" side="top"><button type="button" className="ent-work-icon" aria-label="最后一页" disabled={pagination.page === pagination.pageCount} onClick={() => pagination.onPageChange(pagination.pageCount)}><ChevronsRight size={16} aria-hidden /></button></IconHint>
      </div>
    </nav>
  </aside>
}
