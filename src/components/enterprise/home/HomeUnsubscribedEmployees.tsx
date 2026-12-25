import * as Dialog from '@radix-ui/react-dialog'
import { ChevronRight, RefreshCw, Search, UserPlus, Users, X } from 'lucide-react'
import { useRef, useState } from 'react'
import { groupUnsubscribedEmployees } from '../../../features/enterprise/home-view-model'
import type { UnsubscribedEmployeeStat } from '../../../features/enterprise/use-workspace-employees'
import type { PlatformEmployeeCatalogEntry } from '../../../shared/platform-supplement-contracts'
import { EmployeeFace } from '../EmployeeFace'
import { IconHint } from '../IconHint'
import { HomeEmployeeDetailDrawer } from './HomeEmployeeDetailDrawer'
import '../../feedback/feedback.css'

export interface HomeEnterpriseSubscriptions {
  activeEmployeeIds: ReadonlySet<string> | null
  loading: boolean
  retry: () => void
}

export function HomeUnsubscribedEmployees({ directory, enterprise }: { directory?: UnsubscribedEmployeeStat; enterprise?: HomeEnterpriseSubscriptions }) {
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<'enterpriseUnsubscribed' | 'memberUnassigned' | null>(null)
  const [employeeId, setEmployeeId] = useState<string | null>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const employeeCard = useRef<HTMLButtonElement | null>(null)
  const listClose = useRef<HTMLButtonElement>(null)
  const entries = directory?.entries ?? null
  const loading = directory?.loading ?? !directory
  const groups = entries && enterprise?.activeEmployeeIds ? groupUnsubscribedEmployees(entries, enterprise.activeEmployeeIds) : null
  const selected = scope ?? (groups?.enterpriseUnsubscribed.length ? 'enterpriseUnsubscribed' : 'memberUnassigned')
  const currentEntries = groups ? groups[selected] : entries
  const keyword = query.trim().toLocaleLowerCase()
  const visible = currentEntries?.filter(({ name, position }) => `${name} ${position}`.toLocaleLowerCase().includes(keyword)) ?? []
  const employee = entries?.find(entry => entry.employeeId === employeeId)
  const companySubscribed = employee && enterprise?.activeEmployeeIds ? enterprise.activeEmployeeIds.has(employee.employeeId) : null
  const retry = directory?.error && !loading ? directory.retry
    : entries?.length && !groups && enterprise && !enterprise.loading ? enterprise.retry : undefined
  const emptyMessage = keyword ? '没有匹配的伙伴。' : '此分类暂无伙伴。'

  return <Dialog.Root onOpenChange={open => { if (!open) { setQuery(''); setScope(null); setEmployeeId(null) } }}>
    <Dialog.Trigger asChild>
      <button type="button" className="sep-home-stat unsubscribed">
        <span className="sep-home-stat-icon" aria-hidden="true">{directory?.error && !loading ? <RefreshCw /> : <UserPlus />}</span>
        <span><strong aria-busy={loading || undefined}>{entries?.length ?? '—'}</strong><small>未订阅</small></span>
      </button>
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Overlay className="feedback-overlay" />
      <Dialog.Content className="feedback-dialog home-subscription-dialog">
        <Dialog.Close ref={listClose} className="feedback-corner-close" aria-label="关闭未订阅名单"><X size={17} aria-hidden /></Dialog.Close>
        <header className="home-subscription-header">
          <span className="home-subscription-heading-icon" aria-hidden="true"><Users size={20} /></span>
          <div>
            <Dialog.Title className="feedback-title">未订阅伙伴</Dialog.Title>
            <Dialog.Description>{entries ? `共 ${entries.length} 名伙伴` : '当前成员尚不可用的伙伴'}</Dialog.Description>
          </div>
        </header>
        <div className="home-subscription-body">
          {entries?.length ? <div className="home-subscription-toolbar">
            {groups ? <div className="ent-segment home-subscription-segment" role="group" aria-label="伙伴订阅范围">
              {(['enterpriseUnsubscribed', 'memberUnassigned'] as const).map(key => <button key={key} type="button"
                className={key === selected ? 'active' : ''} aria-pressed={key === selected}
                onClick={() => { setScope(key); if (scroll.current) scroll.current.scrollTop = 0 }}>
                {key === 'enterpriseUnsubscribed' ? '企业未订阅' : '未分配给我'} <span>{groups[key].length}</span>
              </button>)}
            </div> : null}
            <label className="ent-find home-subscription-search">
              <Search size={16} aria-hidden />
              <input type="search" aria-label="搜索伙伴" placeholder="搜索伙伴名称或岗位…" value={query}
                onChange={event => { setQuery(event.target.value); if (scroll.current) scroll.current.scrollTop = 0 }} />
            </label>
            <div className="home-subscription-result" role="status">
              <strong>{keyword ? `找到 ${visible.length} / ${currentEntries?.length ?? 0} 名伙伴` : `${visible.length} 名伙伴`}</strong>
              {groups ? (selected === 'memberUnassigned' ? <span>企业已订阅</span> : null)
                : <span>{enterprise?.loading ? '正在核对企业订阅…' : '企业订阅状态暂不可用'}</span>}
            </div>
          </div> : null}
          <div className="home-subscription-scroll" ref={scroll} role="region" aria-label="伙伴名单" tabIndex={visible.length ? 0 : undefined}>
            {loading ? <p className="home-subscription-note" role="status">正在加载未订阅名单…</p>
              : directory?.error ? <p className="home-subscription-note" role="status">{directory.error}</p>
              : !entries?.length ? <p className="home-subscription-note" role="status">没有未订阅的伙伴。</p>
              : visible.length ? <EmployeeGrid entries={visible} onSelect={(id, card) => { employeeCard.current = card; setEmployeeId(id) }} />
              : <p className="home-subscription-note" role="status">{emptyMessage}</p>}
          </div>
        </div>
        <div className="feedback-actions">
          {retry ? <button type="button" onClick={retry}>重试</button> : null}
          <Dialog.Close>关闭</Dialog.Close>
        </div>
        <HomeEmployeeDetailDrawer employee={employee} companySubscribed={companySubscribed} checkingSubscription={enterprise?.loading === true}
          onClose={() => setEmployeeId(null)} onRestoreFocus={() => {
            const card = employeeCard.current
            const target = card?.isConnected ? card : listClose.current
            target?.focus({ preventScroll: true })
          }} />
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}

function EmployeeGrid({ entries, onSelect }: { entries: readonly PlatformEmployeeCatalogEntry[]; onSelect: (id: string, card: HTMLButtonElement) => void }) {
  return <ul className="home-subscription-grid">{entries.map(({ employeeId, name, position, avatar, avatarAsset }) => <li key={employeeId}>
    <IconHint label="查看详情" side="top" withinDialog>
      <button type="button" className="home-subscription-card" aria-haspopup="dialog" onClick={event => onSelect(employeeId, event.currentTarget)}>
        <EmployeeFace employee={{ name, avatar: avatar ?? null, avatarAsset }} />
        <span><strong>{name}</strong>{position && position !== name ? <small>{position}</small> : null}</span>
        <ChevronRight size={16} className="home-subscription-card-chevron" aria-hidden />
      </button>
    </IconHint>
  </li>)}</ul>
}
