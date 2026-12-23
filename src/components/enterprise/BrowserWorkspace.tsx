import { ArrowLeft, ArrowRight, Globe2, Maximize2, Minimize2, Minus, Plus, RotateCw, Square, X } from 'lucide-react'
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { browserWorkspaceState, browserWorkspaceUrl, runLoginPrefix, type BrowserWorkspaceCommand, type BrowserWorkspaceState,
  type BrowserWorkspaceViewport } from '../../shared/browser-workspace'
import type { ToolAuthorizationRequest } from '../../shared/types'
import '../../styles/browser-workspace.css'

export const BrowserHandoffs = createContext<{
  requests: ToolAuthorizationRequest[]
  resolve: (id: string, approved: boolean) => void
} | null>(null)

export function useBrowserWorkspace(taskId?: string) {
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined
  const available = !!(taskId && api?.browserWorkspaceCommand && api.browserWorkspaceViewport)
  const [state, setState] = useState<BrowserWorkspaceState>()
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const lastReveal = useRef(0)
  const lastRevision = useRef(-1)
  const viewEpoch = useRef(0)
  const pendingCommand = useRef<symbol>()
  const handoffs = useContext(BrowserHandoffs)
  const handoff = handoffs?.requests.find(request => request.taskId === taskId)
  const accept = useCallback((raw: unknown) => {
    const parsed = browserWorkspaceState.safeParse(raw)
    if (!parsed.success) return false
    const next = parsed.data
    if (next.revision < lastRevision.current) return true
    lastRevision.current = next.revision
    setState(next)
    if (next.reveal !== 0 && next.reveal !== lastReveal.current) {
      setOpen(next.reveal > 0)
      if (next.reveal < 0) setExpanded(false)
    }
    lastReveal.current = next.reveal
    return true
  }, [])

  useLayoutEffect(() => {
    viewEpoch.current++
    lastReveal.current = 0
    lastRevision.current = -1
    setState(undefined)
    setOpen(false)
    setExpanded(false)
    setError(undefined)
    setBusy(false)
    return () => {
      viewEpoch.current++
      pendingCommand.current = undefined
    }
  }, [taskId])

  useEffect(() => {
    if (!available) return
    const epoch = viewEpoch.current
    let frame = 0
    const refresh = async () => {
      try {
        const result = await api!.browserWorkspaceCommand!({ taskId: taskId!, command: { action: 'state' } })
        if (epoch === viewEpoch.current && result.success) accept(result.data)
      } catch { /* The next browser event refreshes the state. */ }
    }
    const off = api?.onBrowserWorkspaceChanged?.(id => {
      if (id !== taskId) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => { void refresh() })
    })
    void refresh()
    return () => { off?.(); cancelAnimationFrame(frame) }
  }, [accept, api, available, taskId])

  const command = async (value: BrowserWorkspaceCommand['command']) => {
    if (!available || pendingCommand.current) return
    const ticket = Symbol()
    pendingCommand.current = ticket
    setBusy(true)
    try {
      setError(undefined)
      const result = await api!.browserWorkspaceCommand!({ taskId: taskId!, command: value })
      if (pendingCommand.current === ticket) {
        if (result.success && accept(result.data)) return true
        setError(result.error?.message || '浏览器操作失败，请重试。')
      }
    } catch {
      if (pendingCommand.current === ticket) setError('浏览器暂不可用，请重试。')
    } finally {
      if (pendingCommand.current === ticket) {
        pendingCommand.current = undefined
        setBusy(false)
      }
    }
  }

  return {
    available, open: open || !!handoff, expanded, state, error, busy, handoff, waiting: state?.handoff || !!handoff,
    toggle: () => {
      setOpen(value => !value)
      setExpanded(false)
    },
    close: () => { setOpen(false); setExpanded(false) },
    expand: () => setExpanded(value => !value),
    cancelHandoff: () => {
      if (handoff) handoffs?.resolve(handoff.requestId, false)
    },
    command,
  }
}

const RunLoginActive = createContext(false)

export function ScheduledLoginHost({ children, hidden }: { children: React.ReactNode; hidden: boolean }) {
  const [queue, setQueue] = useState<string[]>([])
  useEffect(() => window.electronAPI?.onBrowserWorkspaceChanged?.(id => {
    if (id.startsWith(runLoginPrefix)) setQueue(list => list.includes(id) ? list : [...list, id])
  }), [])
  const taskId = queue[0]
  const browser = useBrowserWorkspace(taskId)
  useEffect(() => {
    if (taskId && browser.state && !browser.state.handoff) setQueue(list => list.filter(id => id !== taskId))
  }, [taskId, browser.state])
  const active = !!taskId && !!browser.state?.handoff && !hidden
  return <RunLoginActive.Provider value={active}>
    {children}
    {active && <ScheduledLoginPanel key={taskId} taskId={taskId} browser={browser} />}
  </RunLoginActive.Provider>
}

function ScheduledLoginPanel({ taskId, browser }: { taskId: string; browser: ReturnType<typeof useBrowserWorkspace> }) {
  const { host, attachFailed } = useNativeViewport(taskId, true, false)
  const { state, command, busy } = browser
  const tab = state?.tabs.find(item => item.id === state.activeId)
  const site = tab?.url && browserWorkspaceUrl(tab.url)?.host
  return <aside className="ent-browser-workspace ent-run-login" aria-label="定时任务网站登录">
    <header className="ent-browser-header"><Globe2 size={16} aria-hidden /><strong>{site || '定时任务'} · 等待登录</strong></header>
    <section className="ent-browser-handoff">
      <span role="status">请核对网站并完成登录或验证，返回业务页面后将自动继续。
        {state?.handoffCanConfirm ? '若页面已登录完成，可点击“手动继续”。' : null}</span>
      {state?.handoffCanConfirm && <button type="button" className="ent-btn sm" disabled={busy}
        onClick={() => void command({ action: 'confirmHandoff' })}>手动继续</button>}
      <button type="button" className="ent-btn sm" disabled={busy} onClick={() => void command({ action: 'cancelRunLogin' })}>取消执行</button>
    </section>
    {state && state.tabs.length > 1 && <div className="ent-browser-tabs">{state.tabs.map(item =>
      <button key={item.id} type="button" className="ent-browser-tab-label" aria-pressed={tab === item} disabled={busy}
        onClick={() => void command({ action: 'select', tabId: item.id })}>{item.title || '网页'}</button>)}</div>}
    {(browser.error || tab?.notice || tab?.error) && <p className="ent-browser-error" role="status">{browser.error || tab?.error || tab?.notice}</p>}
    <div className="ent-browser-viewport" ref={host}>
      {attachFailed ? '无法显示网页，请取消后重试。' : tab?.error &&
        <button type="button" className="ent-btn sm" onClick={() => void command({ action: 'reload', tabId: tab.id })}>重新加载</button>}
    </div>
  </aside>
}

function useNativeViewport(taskId: string, show: boolean, obscured: boolean) {
  const host = useRef<HTMLDivElement>(null)
  const [attachFailed, setAttachFailed] = useState(false)
  useLayoutEffect(() => {
    setAttachFailed(false)
    const element = host.current
    const update = window.electronAPI?.browserWorkspaceViewport
    const command = window.electronAPI?.browserWorkspaceCommand
    if (!element || !update || !command || !show || obscured) return
    const token = crypto.randomUUID()
    let active = true
    let authorized = false
    let last = ''
    let frame = 0
    const render = () => {
      if (!active || !authorized) return
      const rect = element.getBoundingClientRect()
      let bounds: BrowserWorkspaceViewport['bounds'] = null
      const modalOpen = Array.from(document.querySelectorAll<HTMLElement>(
        'dialog[open], .feedback-overlay, [aria-modal="true"]:not(dialog)',
      )).some(dialog => dialog.checkVisibility())
      if (rect.width > 0 && rect.height > 0 && document.visibilityState === 'visible' && !modalOpen) {
        const x = Math.max(0, Math.ceil(rect.left))
        const y = Math.max(0, Math.ceil(rect.top))
        const right = Math.min(window.innerWidth, Math.floor(rect.right))
        const bottom = Math.min(window.innerHeight, Math.floor(rect.bottom))
        const inset = right - x > 4 && bottom - y > 4 ? 1 : 0
        const corners = [
          [x + inset, y + inset], [right - 1 - inset, y + inset],
          [x + inset, bottom - 1 - inset], [right - 1 - inset, bottom - 1 - inset],
        ]
        if (right > x && bottom > y && corners.every(([left, top]) => element.contains(document.elementFromPoint(left, top)))) {
          bounds = { x, y, width: right - x, height: bottom - y }
        }
      }
      const next = JSON.stringify(bounds)
      if (next !== last) {
        last = next
        update({ taskId, token, bounds })
      }
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; render() })
    }
    const resync = () => {
      last = ''
      if (document.visibilityState !== 'visible') render()
      else schedule()
    }
    let attaching = false
    let retryTimer = 0
    const attach = async (retriesLeft: number) => {
      if (!active || authorized || attaching) return
      attaching = true
      try {
        const result = await command({ taskId, command: { action: 'attach', token } })
        if (!active) return
        if (!result.success) {
          if (retriesLeft > 0) {
            retryTimer = window.setTimeout(() => { void attach(retriesLeft - 1) }, 120)
            return
          }
          setAttachFailed(true)
          return
        }
        setAttachFailed(false)
        authorized = true
        last = ''
        render()
        schedule()
      } catch {
        if (!active) return
        if (retriesLeft > 0) retryTimer = window.setTimeout(() => { void attach(retriesLeft - 1) }, 120)
        else setAttachFailed(true)
      } finally {
        attaching = false
      }
    }
    // Restore may leave the layout unchanged, or report a transient overlay without a resize.
    const recovery = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return
      if (authorized) resync()
      else if (!attaching) void attach(0)
    }, 1500)
    const size = new ResizeObserver(schedule)
    // The viewport can move without resizing when another column or an overlay opens.
    size.observe(element)
    const observer = new MutationObserver(schedule)
    observer.observe(document.body, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['open', 'hidden', 'inert', 'aria-hidden', 'aria-modal', 'class', 'style'] })
    window.addEventListener('resize', schedule)
    window.addEventListener('focus', resync)
    window.addEventListener('pageshow', resync)
    document.addEventListener('scroll', schedule, true)
    document.addEventListener('visibilitychange', resync)
    void attach(2)
    return () => {
      active = false
      cancelAnimationFrame(frame)
      window.clearTimeout(retryTimer)
      size.disconnect()
      observer.disconnect()
      window.removeEventListener('resize', schedule)
      document.removeEventListener('scroll', schedule, true)
      window.clearInterval(recovery)
      document.removeEventListener('visibilitychange', resync)
      window.removeEventListener('focus', resync)
      window.removeEventListener('pageshow', resync)
      update({ taskId, token, bounds: null, release: true })
    }
  }, [obscured, show, taskId])
  return { host, attachFailed }
}

const browserWidthPreference = 'sep.browser.split'
const defaultShare = 0.46
const zoomSteps = [50, 67, 75, 80, 90, 100, 110, 125, 150]

function useBrowserSplit(expanded: boolean) {
  const divider = useRef<HTMLDivElement>(null)
  const drag = useRef<{ pointerId: number; startX: number; width: number } | null>(null)
  const [available, setAvailable] = useState(0)
  const [share, setShare] = useState(() => {
    try {
      const saved = Number(window.localStorage.getItem(browserWidthPreference))
      if (saved > 0 && saved < 1) return saved
    } catch { /* Local storage is optional. */ }
    return defaultShare
  })
  const currentShare = useRef(share)
  const [dragging, setDragging] = useState(false)

  useLayoutEffect(() => {
    const handle = divider.current
    const container = handle?.parentElement
    if (!handle || !container || expanded) return
    const measure = () => setAvailable(Math.max(0, container.clientWidth - handle.offsetWidth))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [expanded])

  const min = Math.min(250, Math.round(available * 0.42))
  const max = available - Math.min(240, Math.round(available * 0.35))
  const clamp = (width: number) => Math.max(min, Math.min(max, Math.round(width)))
  const width = available > 0 ? clamp(available * share) : undefined
  const remember = () => {
    try { window.localStorage.setItem(browserWidthPreference, String(currentShare.current)) } catch { /* Local storage is optional. */ }
  }
  const change = (next: number, save = false) => {
    currentShare.current = next
    setShare(next)
    if (save) remember()
  }
  const resize = (pixels: number, save = false) => {
    if (available > 0) change(clamp(pixels) / available, save)
  }
  const finish = (pointerId: number) => {
    if (drag.current?.pointerId !== pointerId) return
    drag.current = null
    setDragging(false)
    remember()
  }

  return { divider, drag, width, min, max, resize, finish, dragging, setDragging,
    reset: () => change(defaultShare, true) }
}

export function BrowserWorkspacePanel({ taskId, browser, obscured, onClosed, fullWidth }: {
  fullWidth?: boolean
  taskId: string
  browser: ReturnType<typeof useBrowserWorkspace>
  obscured: boolean
  onClosed?: () => void
}) {
  const { state, handoff, busy, error, command } = browser
  const expanded = fullWidth || browser.expanded
  const tab = state?.tabs.find(item => item.id === state.activeId)
  const split = useBrowserSplit(expanded)
  const panelId = useId()
  const zoom = tab?.zoomPercent ?? 100
  const zoomOut = [...zoomSteps].reverse().find(step => step < zoom)
  const zoomIn = zoomSteps.find(step => step > zoom)
  const setZoom = (percent: number) => {
    if (tab?.url && !tab.error) void command({ action: 'zoom', tabId: tab.id, percent })
  }
  const zoomDisabled = !tab?.url || !!tab.error || busy
  const [draft, setDraft] = useState<string | null>(null)
  const address = useRef<HTMLInputElement>(null)
  const loginActive = useContext(RunLoginActive)
  const { host, attachFailed } = useNativeViewport(taskId, true, obscured || loginActive)
  const handoffHost = tab?.url && browserWorkspaceUrl(tab.url)?.host
  const scheduleLogin = handoff?.input && typeof handoff.input === 'object' && 'scheduleLogin' in handoff.input && handoff.input.scheduleLogin === true
  useEffect(() => { setDraft(null) }, [tab?.id])
  const move = (action: 'back' | 'forward' | 'reload' | 'stop') => {
    if (tab) void command({ action, tabId: tab.id })
  }

  return <>
    {!expanded && <div ref={split.divider} className="ent-browser-divider" role="separator" tabIndex={0}
      aria-label="调整浏览器宽度" aria-orientation="vertical" aria-controls={panelId}
      aria-valuemin={split.min} aria-valuemax={split.max} aria-valuenow={split.width}
      aria-valuetext={split.width === undefined ? undefined : `${split.width} 像素`}
      data-dragging={split.dragging || undefined} title="拖动调整浏览器宽度，双击恢复默认"
      onPointerDown={event => {
        if (event.button !== 0 || split.width === undefined || split.drag.current) return
        event.preventDefault()
        event.currentTarget.focus({ preventScroll: true })
        event.currentTarget.setPointerCapture(event.pointerId)
        split.drag.current = { pointerId: event.pointerId, startX: event.clientX, width: split.width }
        split.setDragging(true)
      }}
      onPointerMove={event => {
        const start = split.drag.current
        if (start?.pointerId === event.pointerId) split.resize(start.width + start.startX - event.clientX)
      }}
      onPointerUp={event => split.finish(event.pointerId)}
      onPointerCancel={event => split.finish(event.pointerId)}
      onLostPointerCapture={event => split.finish(event.pointerId)}
      onDoubleClick={split.reset}
      onKeyDown={event => {
        if (split.width === undefined) return
        const step = event.shiftKey ? 80 : 20
        const positions: Record<string, number> = { ArrowLeft: split.width + step, ArrowRight: split.width - step, Home: split.min, End: split.max }
        const next = positions[event.key]
        if (next === undefined) return
        event.preventDefault()
        split.resize(next, true)
      }} />}
    <aside id={panelId} className={`ent-browser-workspace${expanded ? ' ent-browser-expanded' : ''}`}
      style={expanded ? undefined : { width: split.width }} aria-label="浏览器工作区">
    <header className="ent-browser-header">
      <Globe2 size={16} aria-hidden />
      <strong>浏览器</strong>
      <span className="ent-browser-gap" />
      <div className="ent-browser-zoom" role="group" aria-label="网页缩放">
        <button type="button" className="ent-browser-icon" aria-label="缩小网页" title="缩小网页"
          disabled={zoomDisabled || zoomOut === undefined} onClick={() => { if (zoomOut !== undefined) setZoom(zoomOut) }}>
          <Minus size={14} aria-hidden />
        </button>
        <button type="button" className="ent-browser-zoom-value" aria-label={`网页缩放 ${zoom}%，恢复 100%`}
          title="恢复网页缩放 100%" disabled={zoomDisabled || zoom === 100} onClick={() => setZoom(100)}>{zoom}%</button>
        <button type="button" className="ent-browser-icon" aria-label="放大网页" title="放大网页"
          disabled={zoomDisabled || zoomIn === undefined} onClick={() => { if (zoomIn !== undefined) setZoom(zoomIn) }}>
          <Plus size={14} aria-hidden />
        </button>
      </div>
      {!fullWidth && <button type="button" className="ent-browser-icon" aria-label={expanded ? '恢复并排' : '展开浏览器'}
        title={expanded ? '恢复并排' : '展开浏览器'} onClick={browser.expand}>
        {expanded ? <Minimize2 size={15} aria-hidden /> : <Maximize2 size={15} aria-hidden />}
      </button>}
      <button type="button" className="ent-browser-icon" aria-label="收起浏览器" title="收起浏览器"
        disabled={browser.waiting || (fullWidth && busy)} onClick={() => { browser.close(); onClosed?.() }}><X size={16} aria-hidden /></button>
    </header>
    {(state?.aiRunning || state?.paused || state?.handoff || !!handoff) && <div className="ent-browser-run-status" aria-label="浏览器运行状态">
      <span role="status">{state?.paused ? '已暂停，您可操作此网页' : state?.handoff || handoff ? '等待您完成登录或验证'
        : tab?.loading ? '正在加载网页' : state?.operating === false ? 'AI 正在分析下一步' : 'AI 正在操作此网页'}</span>
      {!handoff && <button type="button" className="ent-btn ghost sm" disabled={busy}
        onClick={() => { void command(state?.paused ? { action: 'resume' } : { action: 'pause' }) }}>
        {state?.paused ? '继续 AI' : '暂停并接管'}
      </button>}
    </div>}
    <div className="ent-browser-tabs" aria-label="浏览器标签页">
      <div className="ent-browser-tab-list">
        {state?.tabs.map(item => <div key={item.id} className="ent-browser-tab" data-active={item.id === tab?.id}>
          <button type="button" className="ent-browser-tab-label" aria-pressed={item.id === tab?.id} disabled={busy}
            title={item.title || '新标签页'} onClick={() => { void command({ action: 'select', tabId: item.id }) }}>
            {item.title || (item.url ? '网页' : '新标签页')}
          </button>
          <button type="button" className="ent-browser-icon ent-browser-tab-close" aria-label={`关闭标签页 ${item.title || '新标签页'}`}
            disabled={busy} onClick={() => { void command({ action: 'close', tabId: item.id }) }}><X size={12} aria-hidden /></button>
        </div>)}
      </div>
      <button type="button" className="ent-browser-icon" aria-label="新建标签页" title="新建标签页" disabled={busy}
        onClick={() => { void command({ action: 'new' }).then(() => address.current?.focus()) }}><Plus size={17} aria-hidden /></button>
    </div>
    <form className="ent-browser-address-bar" onSubmit={event => {
      event.preventDefault()
      if (draft === null) {
        if (tab?.url && !tab.loading) move('reload')
        return
      }
      const url = draft.trim()
      if (url) void command({ action: 'navigate', tabId: tab?.id ?? null, url }).then(accepted => {
        if (accepted) setDraft(current => current === draft ? null : current)
      })
    }}>
      <button type="button" className="ent-browser-icon" aria-label="后退" title="后退" disabled={!tab?.canGoBack || busy} onClick={() => move('back')}><ArrowLeft size={16} aria-hidden /></button>
      <button type="button" className="ent-browser-icon" aria-label="前进" title="前进" disabled={!tab?.canGoForward || busy} onClick={() => move('forward')}><ArrowRight size={16} aria-hidden /></button>
      <button type="button" className="ent-browser-icon" aria-label={tab?.loading ? '停止加载' : '刷新'} title={tab?.loading ? '停止加载' : '刷新'}
        disabled={!tab?.url && !tab?.loading || busy} onClick={() => move(tab?.loading ? 'stop' : 'reload')}>
        {tab?.loading ? <Square size={13} aria-hidden /> : <RotateCw size={15} aria-hidden />}
      </button>
      <input ref={address} aria-label="网页地址" placeholder="输入公网 HTTPS 网址" type="text" inputMode="url" spellCheck={false}
        maxLength={4096} autoComplete="off" value={draft ?? tab?.url ?? ''} onFocus={event => event.currentTarget.select()}
        onKeyDown={event => { if (event.key === 'Escape') setDraft(null) }}
        onChange={event => setDraft(event.target.value)} />
      <button type="submit" className="ent-browser-icon" aria-label="打开网址" title="打开网址" disabled={busy || !(draft ?? tab?.url)?.trim()}><ArrowRight size={17} aria-hidden /></button>
    </form>
    {handoff && <section className="ent-browser-handoff" aria-label="浏览器人工接管">
      <span role="status">{handoffHost ? `请在 ${handoffHost} 完成登录或验证，返回业务页面后会自动继续。` : '请打开目标网站，登录后会自动继续。'}
        {scheduleLogin ? '定时任务将复用该网站的登录状态。' : null}
        {state?.handoffCanConfirm ? '若页面已登录完成，可点击“手动继续”。' : null}</span>
      {state?.handoffCanConfirm && <button type="button" className="ent-btn sm" disabled={busy}
        onClick={() => void command({ action: 'confirmHandoff' })}>手动继续</button>}
      <button type="button" className="ent-btn sm" onClick={browser.cancelHandoff}>取消</button>
    </section>}
    {error && <p role="alert" className="ent-browser-error">{error}</p>}
    {tab?.notice && <p role="status" className="ent-browser-error">{tab.notice}
      {tab.loginOrigin && <button type="button" className="ent-btn sm" disabled={busy || state?.aiRunning}
        onClick={() => void command({ action: 'continueLogin', tabId: tab.id, origin: tab.loginOrigin! })}>前往登录</button>}
    </p>}
    <div className="ent-browser-viewport" ref={host}>
      {tab?.error ? <div className="ent-browser-empty" role="status"><strong>{tab.error}</strong>
        <button type="button" className="ent-btn sm" onClick={() => move('reload')}>重新加载</button>
      </div> : attachFailed ? <div className="ent-browser-empty" role="status"><strong>无法显示网页，请重新打开浏览器工作区。</strong></div>
        : !tab?.url ? <div className="ent-browser-empty">
        <Globe2 size={30} strokeWidth={1.4} aria-hidden />
        <strong>{tab?.loading ? '正在加载网页' : '输入网址打开网页'}</strong>
      </div> : null}
    </div>
    </aside>
  </>
}
