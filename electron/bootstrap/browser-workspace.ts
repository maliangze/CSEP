import { createHash, randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { captureButtonDownload, handleWorkspaceDownload } from './browser-workspace-download'
import { app, session, WebContentsView, BrowserWindow, type Session, type WebContents } from 'electron'
import { isWebsiteLoginUrl } from '../../src/shared/browser-navigation'
import { browserWorkspaceDisplayUrl, browserWorkspaceUrl, runLoginPrefix, type BrowserWorkspaceHostCommand, type BrowserWorkspaceState, type BrowserWorkspaceViewport } from '../../src/shared/browser-workspace'
import type { BrowserPageAction, BrowserWorkspaceAgent, BrowserWorkspaceOwner, BrowserWorkspacePage, BrowserWorkspaceRuntimePort } from '../domain/browser-workspace'
import { BrowserWorkspaceActionDenied, BrowserWorkspaceDataResponse, BrowserWorkspaceNavigationFailed, BrowserWorkspacePolicyDenied, BrowserWorkspaceRedirectBlocked } from '../domain/browser-workspace'
import { browserWorkspaceAllowsRedirect, browserWorkspaceLoadError, sameLoginSite } from '../common/browser-workspace-navigation'
import { redactText } from '../common/redact'
import { appError } from '../errors/app-error'
import { browserWorkspaceAllowsFrame, browserWorkspaceAllowsPage, installBrowserWorkspaceNetworkGuard, validateBrowserFixtureOrigin } from './browser-workspace-network'
import { connectWorkspacePage } from './browser-workspace-cdp'
import { browserPageScript } from './browser-workspace-page'
import { updateCursor } from './browser-workspace-cursor'

const maxTabs = 12
const idleMs = 30 * 60_000
const ownerKey = (owner: BrowserWorkspaceOwner) => JSON.stringify([owner.enterpriseId, owner.memberId])
const workKey = (owner: BrowserWorkspaceOwner, taskId: string) => JSON.stringify([ownerKey(owner), taskId])

interface Tab {
  agentOpenedAt?: number
  loginBlocked?: boolean
  view: WebContentsView
  partition: Session
  revision: number
  status?: number
  error: string | null
  notice?: string
  blockedDataUrl?: string
  loginRedirect?: URL
  requestedOrigin?: string
  agentNavigation?: { origin: string; blockedOrigin?: string; authentication?: boolean; jsonStatus?: number }
}

interface Workspace {
  lastAgentOpen?: number
  autoHidden?: boolean
  owner: BrowserWorkspaceOwner
  scheduledSources?: readonly string[]
  login?: { origin: string; cancel(): void; confirm(): boolean; canConfirm: boolean }
  taskId: string
  tabs: Map<number, Tab>
  activeId: number | null
  revision: number
  reveal: number
  handoff: boolean
  paused: boolean
  controlRevision: number
  operation?: AbortController
  operationSignal?: AbortSignal
  idleConnection?: { id: number; revision: number; close(): void }
  aiTurn?: symbol
  idle?: ReturnType<typeof setTimeout>
}

const partitions = new WeakMap<Session, Set<number>>()
const notices = new Map<number, (message: string, jsonStatus?: number, url?: string) => void>()
const scheduledRequests = new Map<number, (url: string, mainFrame?: boolean) => boolean>()
// Only an uncommitted child created by this opener can inherit its download context.
const downloadPopups = new Map<number, { opener: WebContents; valid(): boolean; close(): void }>()
function workspaceSession(owner: BrowserWorkspaceOwner, fixtureOrigin?: string, anonymousRun?: string): Session {
  const hash = createHash('sha256').update(ownerKey(owner))
  // Test fixtures use a fresh memory-only partition; no session settings can
  // affect the normal account's browsing history or network policy.
  if (fixtureOrigin) hash.update(fixtureOrigin)
  if (anonymousRun) hash.update(anonymousRun)
  const digest = hash.digest('hex')
  const isolated = session.fromPartition(`${fixtureOrigin || anonymousRun ? '' : 'persist:'}browser-workspace-${digest}`)
  if (!partitions.has(isolated)) {
    const tabs = new Set<number>()
    partitions.set(isolated, tabs)
    isolated.setPermissionCheckHandler(() => false)
    isolated.setPermissionRequestHandler((_contents, _permission, reply) => reply(false))
    isolated.setDevicePermissionHandler(() => false)
    isolated.setDisplayMediaRequestHandler((_request, reply) => reply({}))
    isolated.on('select-hid-device', (event, _details, reply) => { event.preventDefault(); reply() })
    isolated.on('select-usb-device', (event, _details, reply) => { event.preventDefault(); reply() })
    isolated.on('select-serial-port', (event, _ports, _page, reply) => { event.preventDefault(); reply('') })
    isolated.on('will-download', (event, item, contents) => {
      const id = contents?.id
      const source = item.getURL().replace(/^blob:/, '')
      const popup = downloadPopups.get(id)
      const owner = popup?.valid() ? popup.opener : contents
      const allowed = !!owner && tabs.has(id) && tabs.has(owner.id) && owner.session === isolated &&
        browserWorkspaceAllowsPage(owner.getURL(), fixtureOrigin) &&
        browserWorkspaceAllowsPage(source, fixtureOrigin) && scheduledRequests.get(id)?.(source, true) !== false
      const notify = notices.get(owner?.id)
      if (!allowed) {
        event.preventDefault()
        notify?.('下载来源不符合当前浏览器的访问范围。')
        return
      }
      if (handleWorkspaceDownload(event, item, owner, source, popup?.close)) return
      const name = basename(item.getFilename()).replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, '_').replace(/[. ]+$/, '') || 'download'
      const file = randomUUID().slice(0, 12) + '-' + name.slice(-128)
      item.setSavePath(join(app.getPath('downloads'), file))
      notify?.('下载已开始。')
      item.once('done', (_event, status) => {
        notify?.(status === 'completed' ? '已保存到下载目录：' + file : '下载未完成。')
        popup?.close()
      })
    })
    installBrowserWorkspaceNetworkGuard(isolated, () => tabs.size > 0, fixtureOrigin,
      (id, message, jsonStatus, url) => notices.get(id)?.(message, jsonStatus, url),
      (id, url, mainFrame) => scheduledRequests.get(id)?.(url, mainFrame) ?? true)
  }
  return isolated
}

function detachPartitionTab(partition: Session, id: number): void {
  const tabs = partitions.get(partition)
  if (tabs?.delete(id) && tabs.size === 0) {
    // The guard denies any new requests before these asynchronous cleanup
    // calls run. Cookies and site storage can still be used next time.
    void partition.closeAllConnections().catch(() => undefined)
    void partition.clearStorageData({ storages: ['serviceworkers'] }).catch(() => undefined)
  }
}

function usable(contents: WebContents): boolean {
  return !contents.isDestroyed() && !contents.isCrashed()
}

export class BrowserWorkspace implements BrowserWorkspaceRuntimePort {
  private readonly workspaces = new Map<string, Workspace>()
  private presented?: { key: string; token: string; bounds: NonNullable<BrowserWorkspaceViewport['bounds']> }
  private readonly attached = new Map<WebContentsView, BrowserWindow>()
  private cursorView?: WebContentsView
  private readonly turns = new Map<string, symbol>()
  private backgroundWindow?: BrowserWindow
  private revision = 0
  private epoch = 0
  private readonly fixtureOrigin?: string

  constructor(
    private readonly window: () => BrowserWindow | null,
    private readonly changed: (taskId: string) => void,
    testFixtureOrigin?: string,
    private readonly onRunLoginChanged?: (taskId: string, active: boolean, site?: string) => void,
  ) {
    this.fixtureOrigin = validateBrowserFixtureOrigin(testFixtureOrigin)
  }

  /** Reconcile native views after the host window was hidden or restored. */
  refresh(): void {
    this.present()
    const work = this.presented && this.workspaces.get(this.presented.key)
    if (work?.activeId) {
      const page = work.tabs.get(work.activeId)?.view.webContents
      if (page && usable(page)) page.invalidate()
    }
  }

  command(owner: BrowserWorkspaceOwner, { taskId, command }: BrowserWorkspaceHostCommand): BrowserWorkspaceState {
    const key = workKey(owner, taskId)
    const active = this.workspaces.get(key)
    if (taskId.startsWith(runLoginPrefix)) {
      if (!active?.login) return this.state()
      if (command.action === 'cancelRunLogin') active.login.cancel()
      if (command.action === 'confirmHandoff') {
        if (!active.login.confirm()) throw appError('INVALID_STATE', { message: '当前页面尚未进入可继续的业务页面，请先完成登录或等待加载完成。' })
        return this.state(active.login ? active : undefined)
      }
      if (!active.login || !['select', 'reload'].includes(command.action)) return this.state(active.login ? active : undefined)
    }
    if (command.action === 'state') return this.state(active)
    if (command.action === 'releaseLogin') {
      this.close(owner, taskId)
      return this.state()
    }
    const work = this.getOrCreate(owner, taskId)
    this.keepAlive(work)
    switch (command.action) {
      case 'cancelRunLogin': throw appError('INVALID_ARGUMENT')
      case 'confirmHandoff':
        if (!work.login?.confirm()) throw appError('INVALID_STATE', { message: '当前页面尚未进入可继续的业务页面，请先完成登录或等待加载完成。' })
        break
      case 'pause': this.pause(work); break
      case 'resume':
        work.paused = false
        work.controlRevision++
        this.update(work)
        break
      case 'new': this.open(work); break
      case 'select': this.select(work, command.tabId); break
      case 'close': this.closeTab(work, command.tabId); break
      case 'continueLogin': {
        const tab = this.requireTab(work, command.tabId)
        if (command.tabId !== work.activeId || tab.loginRedirect?.origin !== command.origin || work.operation) {
          throw appError('INVALID_STATE', { message: '登录地址已变化，请重新打开网站。' })
        }
        const target = tab.loginRedirect
        tab.loginRedirect = undefined
        tab.agentNavigation = undefined
        void this.load(work, tab, target.href).catch(() => undefined)
        break
      }
      case 'openLogin':
      case 'navigate': {
        const input = command.url
        const address = /^[a-z][a-z\d+.-]*:\/\//i.test(input) ? input : `https://${input}`
        const url = browserWorkspaceUrl(address)
        if (!url || !browserWorkspaceAllowsPage(url.href, this.fixtureOrigin)) {
          throw appError('INVALID_ARGUMENT', { message: '浏览器工作区只允许打开公网 HTTPS 网页。' })
        }
        if (command.action === 'navigate' && command.tabId !== work.activeId) throw appError('INVALID_STATE', { message: '标签页已切换，请重试。' })
        const tab = work.activeId === null ? this.open(work) : this.requireTab(work, work.activeId)
        tab.agentNavigation = undefined
        void this.load(work, tab, url.href).catch(() => undefined)
        break
      }
      default: {
        if (command.tabId !== work.activeId) throw appError('INVALID_STATE', { message: '标签页已切换，请重试。' })
        const { webContents: page } = this.requireTab(work, command.tabId).view
        if (command.action === 'back' && page.navigationHistory.canGoBack()) page.navigationHistory.goBack()
        if (command.action === 'forward' && page.navigationHistory.canGoForward()) page.navigationHistory.goForward()
        if (command.action === 'reload') page.reload()
        if (command.action === 'stop') page.stop()
        if (command.action === 'zoom') {
          page.setZoomFactor(command.percent / 100)
          this.update(work)
        }
      }
    }
    return this.state(work)
  }

  viewport(owner: BrowserWorkspaceOwner, input: BrowserWorkspaceViewport): void {
    const key = workKey(owner, input.taskId)
    if (input.bounds) this.presented = { key, token: input.token, bounds: input.bounds }
    else if (this.presented?.token === input.token && this.presented.key === key) {
      // The panel can unmount while its conversation keeps running.
      this.presented = undefined
    }
    this.present()
  }

  /** Snapshot the turn without allocating a browser for text-only conversations. */
  beginConversationTurn(owner: BrowserWorkspaceOwner, taskId: string): (completed?: boolean) => void {
    const key = workKey(owner, taskId)
    const epoch = this.epoch
    const start = this.revision
    const turn = Symbol()
    this.turns.set(key, turn)
    return (completed = true) => {
      if (this.turns.get(key) !== turn) return
      this.turns.delete(key)
      const work = this.workspaces.get(key)
      if (!work || epoch !== this.epoch) return
      if (work.aiTurn === turn) {
        work.aiTurn = undefined
        this.update(work)
      }
      if (!completed || work.operation || work.paused || work.handoff) return
      if ((work.lastAgentOpen ?? 0) <= start) return
      for (const [id, tab] of work.tabs) {
        if (tab.agentOpenedAt !== undefined && tab.agentOpenedAt > start) this.closeTab(work, id)
      }
      if (!work.tabs.size) {
        work.autoHidden = true
        work.reveal = -(Math.abs(work.reveal) + 1)
        this.update(work)
      }
    }
  }

  agent(owner: BrowserWorkspaceOwner, taskId: string): BrowserWorkspaceAgent {
    return this.createAgent(owner, taskId)
  }

  scheduledAgent(owner: BrowserWorkspaceOwner, runId: string, sources: readonly string[], manualLogin = false): BrowserWorkspaceAgent {
    return this.createAgent(owner, manualLogin ? runLoginPrefix + randomUUID() : `scheduled:${runId}`, sources.slice())
  }

  private createAgent(owner: BrowserWorkspaceOwner, taskId: string, scheduledSources?: readonly string[]): BrowserWorkspaceAgent {
    const epoch = this.epoch
    const key = workKey(owner, taskId)
    let work: Workspace | undefined
    const assertCurrent = () => {
      if (epoch !== this.epoch || (work && this.workspaces.get(key) !== work)) throw new Error('浏览器会话已结束。')
    }
    const existing = () => { assertCurrent(); return work ??= this.workspaces.get(key) }
    const ensure = () => work = existing() ?? this.getOrCreate(owner, taskId, scheduledSources)
    return {
      beginOperation: async signal => {
        signal.throwIfAborted()
        const target = ensure()
        if (target.paused || target.handoff) throw new BrowserWorkspaceActionDenied('浏览器已暂停或由用户接管，请等待用户点击“继续 AI”。')
        if (target.operation) throw new BrowserWorkspaceActionDenied('上一项浏览器操作仍在结束，请稍后重试。')
        if (target.autoHidden) {
          target.autoHidden = false
          target.reveal = 0
        }
        const operation = new AbortController()
        target.operation = operation
        target.aiTurn = this.turns.get(key)
        const abort = () => operation.abort()
        signal.addEventListener('abort', abort, { once: true })
        const combined = AbortSignal.any([signal, operation.signal])
        target.operationSignal = combined
        const finish = () => {
          signal.removeEventListener('abort', abort)
          if (target.operation !== operation) return
          target.operation = undefined
          target.operationSignal = undefined
          this.update(target)
        }
        try {
          this.keepAlive(target)
          this.update(target)
          combined.throwIfAborted()
          assertCurrent()
          return { signal: combined, finish }
        } catch (error) { finish(); throw error }
      },
      navigationError: raw => !browserWorkspaceAllowsPage(raw, this.fixtureOrigin)
        ? '浏览器工作区只允许打开公网 HTTPS 网页，HTTP、IP 地址和内网地址均不受支持。'
        : scheduledSources?.length && !scheduledSources.some(source => browserWorkspaceAllowsRedirect(source, raw))
          ? '此站点超出了该定时任务保存的网页来源。' : undefined,
      state: () => this.state(existing()),
      current: () => {
        const current = existing()
        if (!current || current.activeId === null) return undefined
        this.keepAlive(current)
        return this.page(current, this.requireTab(current, current.activeId))
      },
      open: () => { const target = ensure(); return this.page(target, this.open(target, true)) },
      waitForLogin: scheduledSources && taskId.startsWith(runLoginPrefix)
        ? signal => this.waitForLogin(ensure(), signal) : undefined,
      waitForHandoff: scheduledSources ? undefined : async (signal, source) => {
        const target = existing()
        if (!target?.handoff || !await this.waitForLogin(target, signal, source)) {
          throw new BrowserWorkspaceActionDenied('网站登录已中断。')
        }
      },
      prepareLogin: url => {
        if (scheduledSources) throw new BrowserWorkspaceActionDenied('后台任务无法请求登录。')
        const target = ensure()
        if (url && !browserWorkspaceAllowsPage(url, this.fixtureOrigin)) throw new BrowserWorkspacePolicyDenied('登录网址不受支持。')
        const reusable = [...target.tabs.entries()].find(([, tab]) => {
          const page = tab.view.webContents
          return usable(page) && !!url && browserWorkspaceAllowsRedirect(url, page.getURL())
        }) ?? [...target.tabs.entries()].find(([, tab]) => {
          const page = tab.view.webContents
          return usable(page) && !page.isLoading() && (!page.getURL() || page.getURL() === 'about:blank')
        })
        if (reusable) this.select(target, reusable[0])
        if (!reusable && target.tabs.size >= maxTabs) {
          const active = target.activeId && target.tabs.get(target.activeId)
          if (active) {
            active.notice = '标签页已满，请关闭闲置标签页并打开目标业务页面。'
            this.update(target)
          }
          return
        }
        const tab = reusable?.[1] ?? this.open(target, true)
        if (url) void this.load(target, tab, url).catch(() => undefined)
      },
      select: id => this.select(ensure(), id),
      close: id => { const target = existing(); if (target) this.closeTab(target, id) },
      reveal: handoff => {
        if (scheduledSources) return
        const target = ensure()
        target.handoff = handoff
        target.reveal = Math.abs(target.reveal) + 1
        this.update(target)
      },
      conceal: () => {
        if (scheduledSources) return
        const target = ensure()
        target.reveal = -(Math.abs(target.reveal) + 1)
        this.update(target)
      },
      finishHandoff: () => {
        const target = existing()
        if (target?.handoff) { target.handoff = false; this.update(target) }
      },
      release: () => { if (work && this.workspaces.get(key) === work) this.close(owner, taskId) },
    }
  }

  private async waitForLogin(work: Workspace, signal: AbortSignal, source?: string): Promise<boolean> {
    const scheduled = !!work.scheduledSources
    const initial = work.activeId !== null ? work.tabs.get(work.activeId) : undefined
    if (work.operation || work.login || signal.aborted || (scheduled && !initial)) return false
    const origin = source ?? (scheduled || initial?.loginRedirect ? initial?.requestedOrigin : undefined)
      ?? (scheduled && initial ? browserWorkspaceUrl(initial.view.webContents.getURL())?.origin : undefined)
      ?? (!scheduled && initial?.requestedOrigin ? initial.requestedOrigin : undefined)
    if (scheduled && (!origin || work.scheduledSources?.length && !work.scheduledSources.some(url => browserWorkspaceAllowsRedirect(url, origin)))) return false
    const redirect = scheduled ? initial?.loginRedirect : undefined
    if (redirect && (!origin || !sameLoginSite(origin, redirect.href))) return false
    if (scheduled) {
      work.handoff = true
      work.controlRevision++
      work.reveal = Math.abs(work.reveal) + 1
      this.onRunLoginChanged?.(work.taskId, true, origin)
    }
    return new Promise<boolean>(resolve => {
      let checking = false
      let stable: string | undefined
      let stalledKey: string | undefined
      let stalledSince: number | undefined
      const cancel = () => finish(false)
      const finish = (success: boolean) => {
        if (work.login !== login) return
        clearInterval(poll)
        signal.removeEventListener('abort', cancel)
        work.login = undefined
        if (!scheduled) {
          this.update(work)
          resolve(success)
          return
        }
        work.handoff = false
        work.reveal = -work.reveal
        work.controlRevision++
        if (this.presented?.key === workKey(work.owner, work.taskId)) this.presented = undefined
        this.update(work)
        this.changed(work.taskId)
        this.onRunLoginChanged?.(work.taskId, false)
        resolve(success)
      }
      const siteAllowed = (tab: Tab, url: string) => {
        if (scheduled) {
          return !!origin && (browserWorkspaceAllowsRedirect(origin, url) ||
            (work.scheduledSources?.some(item => browserWorkspaceAllowsRedirect(item, url)) ?? false))
        }
        if (source) return browserWorkspaceAllowsRedirect(source, url) || sameLoginSite(source, url)
        if (origin && tab === initial) return browserWorkspaceAllowsRedirect(origin, url) || sameLoginSite(origin, url)
        return true
      }
      const baseReady = (tab: Tab, page: WebContents, revision: number) => {
        if (work.login !== login || !work.handoff || work.paused || !usable(page) || page.id !== work.activeId || revision !== tab.revision) return false
        if (page.isLoadingMainFrame() || tab.error || tab.loginBlocked || (tab.status ?? 200) >= 400 || tab.loginRedirect) return false
        const url = page.getURL()
        if (!browserWorkspaceAllowsPage(url, this.fixtureOrigin) || !siteAllowed(tab, url)) return false
        return !isWebsiteLoginUrl(new URL(url))
      }
      const setCanConfirm = (value: boolean) => {
        if (login.canConfirm === value) return
        login.canConfirm = value
        this.update(work)
      }
      const confirm = (): boolean => {
        if (!login.canConfirm || work.login !== login || work.activeId === null) return false
        const tab = work.tabs.get(work.activeId)
        if (!tab || !baseReady(tab, tab.view.webContents, tab.revision)) return false
        finish(true)
        return true
      }
      const check = async () => {
        if (checking || work.login !== login) return
        const tab = work.activeId !== null ? work.tabs.get(work.activeId) : undefined
        if (!tab) {
          if (scheduled) return cancel()
          stable = undefined
          stalledKey = undefined
          stalledSince = undefined
          setCanConfirm(false)
          return
        }
        const page = tab.view.webContents
        const revision = tab.revision
        const ready = () => baseReady(tab, page, revision)
        checking = true
        try {
          if (!ready()) {
            stable = undefined
            stalledKey = undefined
            stalledSince = undefined
            setCanConfirm(false)
            return
          }
          const key = `${page.id}:${revision}`
          const valid = await page.executeJavaScriptInIsolatedWorld(1001, [{
            code: browserPageScript({ action: 'authentication', requireContent: true }, false),
          }]) === false && ready()
          if (valid) {
            stalledKey = undefined
            stalledSince = undefined
            if (stable === key) return finish(true)
            stable = key
            return
          }
          stable = undefined
          if (!ready()) {
            stalledKey = undefined
            stalledSince = undefined
            setCanConfirm(false)
            return
          }
          if (stalledKey !== key) {
            stalledKey = key
            stalledSince = Date.now()
            setCanConfirm(false)
          } else if (stalledSince !== undefined && Date.now() - stalledSince >= 5000) {
            setCanConfirm(true)
          }
        } catch {
          stable = undefined
        } finally { checking = false }
      }
      const login = { origin: origin ?? '', cancel, confirm, canConfirm: false }
      const poll = setInterval(() => { void check() }, 1200)
      signal.addEventListener('abort', cancel, { once: true })
      work.login = login
      if (scheduled && initial) initial.loginRedirect = undefined
      this.update(work)
      if (redirect && initial) void this.load(work, initial, redirect.href).catch(() => undefined)
    })
  }

  close(owner: BrowserWorkspaceOwner, taskId: string): void {
    const key = workKey(owner, taskId)
    const work = this.workspaces.get(key)
    if (!work) return
    clearTimeout(work.idle)
    work.login?.cancel()
    work.operation?.abort()
    work.idleConnection?.close()
    this.workspaces.delete(key)
    this.present()
    for (const [id, tab] of work.tabs) {
      detachPartitionTab(tab.partition, id)
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()
    }
    if (!work.scheduledSources) this.changed(taskId)
  }

  clear(): void {
    this.epoch++
    this.turns.clear()
    this.presented = undefined
    for (const work of this.workspaces.values()) this.close(work.owner, work.taskId)
  }

  private getOrCreate(owner: BrowserWorkspaceOwner, taskId: string, scheduledSources?: readonly string[]): Workspace {
    const key = workKey(owner, taskId)
    const existing = this.workspaces.get(key)
    if (existing) return existing
    if (this.workspaces.size >= 24) {
      const empty = [...this.workspaces.values()].find(work => work.tabs.size === 0 && !work.handoff && !work.operation)
      if (empty) this.close(empty.owner, empty.taskId)
      else throw appError('INVALID_STATE', { message: '打开的浏览器工作区过多，请先关闭不用的标签页。' })
    }
    const work: Workspace = { owner, taskId, scheduledSources, tabs: new Map(), activeId: null, revision: ++this.revision,
      handoff: false, paused: false, controlRevision: 0, reveal: 0 }
    this.workspaces.set(key, work)
    this.keepAlive(work)
    return work
  }

  private state(work?: Workspace): BrowserWorkspaceState {
    return {
      revision: work?.revision ?? this.revision, activeId: work?.activeId ?? null, reveal: work?.reveal ?? 0, handoff: work?.handoff ?? false,
      ...(work?.login?.canConfirm ? { handoffCanConfirm: true } : {}),
      paused: work?.paused ?? false,
      aiRunning: !!(work?.operation || work?.aiTurn) && !work?.paused && !work?.handoff, operating: !!work?.operation,
      controlRevision: work?.controlRevision ?? 0,
      tabs: work ? [...work.tabs].flatMap(([id, tab]) => {
        const page = tab.view.webContents
        if (page.isDestroyed()) return []
        return [{ id, title: redactText(page.getTitle().slice(0, 2_048)).slice(0, 240), url: browserWorkspaceDisplayUrl(page.getURL()),
          error: tab.error, notice: tab.notice, loginOrigin: tab.loginRedirect?.origin,
          loading: page.isLoadingMainFrame(), canGoBack: page.navigationHistory.canGoBack(), canGoForward: page.navigationHistory.canGoForward(),
          zoomPercent: Math.round(page.getZoomFactor() * 100) }]
      }) : [],
    }
  }

  private update(work: Workspace): void {
    if (this.workspaces.get(workKey(work.owner, work.taskId)) !== work) return
    const idle = work.idleConnection
    if (idle && (work.paused || work.handoff || work.activeId !== idle.id || work.tabs.get(idle.id)?.revision !== idle.revision)) {
      idle.close()
    }
    work.revision = ++this.revision
    this.present()
    if (!work.scheduledSources || work.login) this.changed(work.taskId)
  }

  private keepAlive(work: Workspace): void {
    clearTimeout(work.idle)
    work.idle = setTimeout(() => this.close(work.owner, work.taskId), idleMs)
    work.idle.unref()
  }

  private pause(work: Workspace): void {
    work.paused = true
    work.controlRevision++
    work.operation?.abort()
    for (const tab of work.tabs.values()) {
      if (tab.agentNavigation && !tab.view.webContents.isDestroyed()) tab.view.webContents.stop()
    }
    this.update(work)
  }

  private requireTab(work: Workspace, id: number): Tab {
    const tab = work.tabs.get(id)
    if (!tab || tab.view.webContents.isDestroyed()) throw appError('INVALID_STATE', { message: '标签页已关闭。' })
    return tab
  }

  private select(work: Workspace, id: number): void {
    this.requireTab(work, id)
    work.activeId = id
    this.keepAlive(work)
    this.update(work)
  }

  private closeTab(work: Workspace, id: number): void {
    const tab = work.tabs.get(id)
    if (!tab) return
    const ids = [...work.tabs.keys()]
    work.tabs.delete(id)
    detachPartitionTab(tab.partition, id)
    if (work.activeId === id) work.activeId = ids[ids.indexOf(id) + 1] ?? ids[ids.indexOf(id) - 1] ?? null
    this.update(work)
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()
  }

  private open(work: Workspace, agentOpened = false, contents?: WebContents): Tab {
    if (this.workspaces.get(workKey(work.owner, work.taskId)) !== work) throw appError('INVALID_STATE', { message: '浏览器会话已结束。' })
    if (['no-sandbox', 'disable-web-security', 'ignore-certificate-errors'].some(flag => app.commandLine.hasSwitch(flag))) {
      throw appError('INVALID_STATE', { message: '客户端安全配置不允许打开浏览器工作区。' })
    }
    if (work.tabs.size >= maxTabs) throw appError('INVALID_STATE', { message: '一个浏览器工作区最多打开 12 个标签页。' })
    const partition = workspaceSession(work.owner, this.fixtureOrigin, work.scheduledSources?.length === 0 ? work.taskId : undefined)
    const webPreferences: Electron.WebPreferences = {
      session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false,
      nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webSecurity: true, allowRunningInsecureContent: false,
      webviewTag: false, navigateOnDragDrop: false, devTools: false, disableHtmlFullscreenWindowResize: true,
      backgroundThrottling: false, disableDialogs: true,
    }
    const view = new WebContentsView(contents ? { webContents: contents } : { webPreferences })
    view.setBounds({ x: 0, y: 0, width: 1024, height: 768 })
    const page = view.webContents
    if (page.session !== partition) {
      page.close()
      throw appError('INVALID_STATE', { message: '浏览器页面无法使用隔离会话。' })
    }
    page.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    const id = page.id
    const tab: Tab = { view, partition, revision: 0, error: null }
    if (agentOpened) {
      tab.agentOpenedAt = this.revision + 1
      work.lastAgentOpen = tab.agentOpenedAt
    }
    const changed = () => this.update(work)
    const notify = (message: string, jsonStatus?: number, url?: string) => {
      if (jsonStatus !== undefined && tab.agentNavigation) tab.agentNavigation.jsonStatus = jsonStatus
      if (jsonStatus !== undefined) tab.blockedDataUrl = url
      tab.notice = redactText(message).slice(0, 240)
      changed()
    }
    notices.set(id, notify)
    if (work.scheduledSources?.length) {
      const sources = work.scheduledSources
      scheduledRequests.set(id, (url, mainFrame = true) => {
        if (url === 'about:blank' || url === 'about:srcdoc') return true
        if (!mainFrame && (url.startsWith('data:') || url.startsWith('blob:null/'))) return true
        const destination = url.replace(/^blob:/, '')
        const allowed = sources.some(source => browserWorkspaceAllowsRedirect(source, destination))
        const blocked = !allowed && mainFrame && browserWorkspaceUrl(url)
        if (work.login && sameLoginSite(work.login.origin, destination)) return true
        if (blocked && isWebsiteLoginUrl(blocked)) {
          tab.loginBlocked = true
          if (work.taskId.startsWith(runLoginPrefix)) tab.loginRedirect = blocked
        }
        return allowed
      })
    }
    let lastInputAt = 0
    const activity = () => {
      const now = Date.now()
      if (now - lastInputAt >= 1000) { lastInputAt = now; this.keepAlive(work) }
    }
    page.on('before-input-event', activity)
    page.on('input-event', activity)
    work.tabs.set(id, tab)
    partitions.get(partition)!.add(id)
    const canNavigate = (url: string, mainFrame: boolean) => {
      if (!browserWorkspaceAllowsFrame(url, mainFrame, this.fixtureOrigin)) {
        notify('导航已拦截。浏览器工作区只允许打开公网 HTTPS 网页。')
        return false
      }
      if (mainFrame && tab.agentNavigation) {
        const destination = browserWorkspaceUrl(url)
        if (destination && !browserWorkspaceAllowsRedirect(tab.agentNavigation.origin, destination.href)) {
          tab.agentNavigation.blockedOrigin = destination.origin
          tab.agentNavigation.authentication = isWebsiteLoginUrl(destination)
          if ((!work.scheduledSources || work.taskId.startsWith(runLoginPrefix)) && tab.agentNavigation.authentication) {
            tab.loginRedirect = destination
            notify(`网站请求跳转到 ${destination.origin}，请核对登录站点。`)
          } else notify(`跨站跳转已拦截，目标站点为 ${destination.origin}。请核对后在地址栏打开。`)
          return false
        }
      }
      if (scheduledRequests.get(id)?.(url, mainFrame) === false) {
        notify('导航已拦截，此站点超出了定时任务保存的网页来源。')
        return false
      }
      return true
    }
    page.setWindowOpenHandler(({ url }) => {
      if (this.workspaces.get(workKey(work.owner, work.taskId)) !== work) return { action: 'deny' }
      if (work.tabs.size >= maxTabs) { notify('新窗口已拦截，最多可打开 12 个标签页。'); return { action: 'deny' } }
      if (!canNavigate(url, true)) return { action: 'deny' }
      return {
        action: 'allow',
        outlivesOpener: true,
        overrideBrowserWindowOptions: { webPreferences },
        // A renderer-created popup already has WebContents. Adopt it to keep the
        // original navigation and opener instead of substituting a new page.
        createWindow: (options: Electron.BrowserWindowConstructorOptions & { webContents?: WebContents }) => {
          const revision = tab.revision
          const child = this.open(work, !!work.operation && !work.handoff && !work.paused, options.webContents).view.webContents
          const childId = child.id
          const context = {
            opener: page,
            valid: () => work.tabs.get(id) === tab && usable(page) && revision === tab.revision &&
              work.tabs.get(childId)?.view.webContents === child && usable(child),
            close: () => {
              if (!context.valid() || downloadPopups.get(childId) !== context || child.getURL() && child.getURL() !== 'about:blank') return
              if (work.activeId === childId) this.select(work, id)
              this.closeTab(work, childId)
            },
          }
          downloadPopups.set(childId, context)
          return child
        },
      }
    })
    page.on('will-attach-webview', event => event.preventDefault())
    page.on('content-bounds-updated', event => event.preventDefault())
    page.on('select-bluetooth-device', (event, _devices, reply) => { event.preventDefault(); reply('') })
    page.on('certificate-error', (event, _url, _error, _certificate, reply) => {
      event.preventDefault()
      reply(false)
    })
    page.on('will-frame-navigate', event => {
      if (!canNavigate(event.url, event.isMainFrame)) event.preventDefault()
    })
    page.on('will-redirect', (event, url, _inPlace, mainFrame) => {
      if (!canNavigate(url, mainFrame)) event.preventDefault()
    })
    page.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (!mainFrame) return
      this.keepAlive(work)
      tab.notice = undefined
      tab.blockedDataUrl = undefined
      tab.loginRedirect = undefined
      tab.revision++
      if (!inPlace) {
        tab.error = null
        tab.status = undefined
        tab.loginBlocked = false
      }
      changed()
    })
    page.on('did-navigate', (_event, url, status) => {
      if (url && url !== 'about:blank') downloadPopups.delete(id)
      tab.status = status
      changed()
    })
    page.on('did-fail-load', (_event, code, _description, url, mainFrame) => {
      if (mainFrame && code === -20 && tab.blockedDataUrl === url) return
      if (mainFrame && code !== -3) { tab.error = browserWorkspaceLoadError(code); changed() }
    })
    page.on('render-process-gone', () => { tab.revision++; tab.error = '网页进程已退出，请刷新重试。'; changed() })
    page.on('did-stop-loading', changed)
    page.on('dom-ready', () => {
      if (this.cursorView === tab.view) void updateCursor(page, 'show')
    })
    page.on('page-title-updated', changed)
    page.once('destroyed', () => {
      downloadPopups.delete(id)
      notices.delete(id)
      scheduledRequests.delete(id)
      this.closeTab(work, id)
    })
    this.select(work, id)
    return tab
  }

  private async load(work: Workspace, tab: Tab, url: string): Promise<void> {
    const page = tab.view.webContents
    try { await page.loadURL(url) }
    catch (error) {
      const code = error && typeof error === 'object' && 'errno' in error && typeof error.errno === 'number' ? error.errno : -2
      if (code !== -3 && !(code === -20 && tab.blockedDataUrl) && !page.isDestroyed() && !page.isLoadingMainFrame() && !tab.error && page.getURL() !== url) {
        tab.error = browserWorkspaceLoadError(code)
        this.update(work)
      }
      throw new BrowserWorkspaceNavigationFailed(tab.notice ?? tab.error ?? '网页加载已中断，请核对当前页面。', { cause: error })
    }
  }

  private page(work: Workspace, tab: Tab): BrowserWorkspacePage {
    const contents = tab.view.webContents
    const operation = work.operation
    const assertActive = (allowBlank = false, expected = operation) => {
      if (!usable(contents) || work.activeId !== contents.id || this.workspaces.get(workKey(work.owner, work.taskId)) !== work) {
        throw new BrowserWorkspaceActionDenied('活动标签页已变化，请重新读取页面。')
      }
      if (work.handoff) throw new BrowserWorkspaceActionDenied('浏览器正在等待用户操作，请完成接管后继续。')
      if (work.paused || !expected || work.operation !== expected || expected.signal.aborted) {
        throw new BrowserWorkspaceActionDenied('浏览器已暂停或本次操作已结束。')
      }
      if (!allowBlank && !browserWorkspaceAllowsPage(contents.getURL(), this.fixtureOrigin)) throw new BrowserWorkspaceActionDenied('请先打开受支持的网页。')
    }
    const assertSameDocument = (revision: number) => {
      assertActive()
      if (tab.revision !== revision) throw new BrowserWorkspaceActionDenied('网页已变化，请重新读取。')
    }
    const inspect = async (input: BrowserPageAction, revision: number): Promise<unknown> => {
      assertSameDocument(revision)
      const value: unknown = await contents.executeJavaScriptInIsolatedWorld(1001, [{ code: browserPageScript(input, this.cursorView === tab.view) }])
      assertSameDocument(revision)
      return value
    }
    return {
      id: contents.id,
      get revision() { return tab.revision },
      get url() { return contents.isDestroyed() ? '' : contents.getURL() },
      get status() { return tab.status },
      get error() { return tab.error },
      connect: signal => {
        assertActive(true)
        work.idleConnection?.close()
        let bound = operation
        const control = work.controlRevision
        const transport = connectWorkspacePage(contents, signal, () => assertActive(true, bound), () => this.cursorView === tab.view)
        const { close, suspend, resume } = transport
        transport.close = () => {
          if (work.idleConnection?.close === transport.close) work.idleConnection = undefined
          close()
        }
        transport.suspend = () => {
          if (work.activeId !== contents.id || work.paused || work.handoff || work.controlRevision !== control ||
              !bound || bound !== work.operation || !suspend?.()) return false
          bound = undefined
          work.idleConnection = { id: contents.id, revision: tab.revision, close: transport.close }
          return true
        }
        transport.resume = next => {
          if (work.idleConnection?.close !== transport.close || work.operationSignal !== next || !work.operation ||
              work.controlRevision !== control || tab.revision !== work.idleConnection.revision) return false
          bound = work.operation
          work.idleConnection = undefined
          return resume?.(next) === true
        }
        return transport
      },
      navigate: async (raw, signal, dispatch) => {
        // A newly created tab may still be blank at the first navigation.
        assertActive(true)
        const url = browserWorkspaceUrl(raw)
        if (!url || !browserWorkspaceAllowsPage(url.href, this.fixtureOrigin)) throw new BrowserWorkspacePolicyDenied('浏览器工作区只允许打开公网 HTTPS 网页。')
        if (scheduledRequests.get(contents.id)?.(url.href) === false) throw new BrowserWorkspacePolicyDenied('目标站点超出定时任务的网页来源。')
        // Playwright needs a committed main frame before attaching to a fresh WebContentsView.
        if (!contents.getURL()) await contents.loadURL('about:blank')
        assertActive(true)
        signal.throwIfAborted()
        const navigation: NonNullable<Tab['agentNavigation']> = { origin: url.origin }
        tab.requestedOrigin = url.origin
        tab.agentNavigation = navigation
        const stop = () => {
          if (!contents.isDestroyed() && tab.agentNavigation === navigation) contents.stop()
        }
        signal.addEventListener('abort', stop, { once: true })
        try {
          try { await dispatch() } catch (error) {
            if (!navigation.blockedOrigin && navigation.jsonStatus === undefined) throw error
          }
          if (navigation.blockedOrigin) throw new BrowserWorkspaceRedirectBlocked(navigation.blockedOrigin, navigation.authentication)
          if (navigation.jsonStatus !== undefined) throw new BrowserWorkspaceDataResponse(navigation.jsonStatus)
        } finally {
          if (tab.agentNavigation === navigation) tab.agentNavigation = undefined
          signal.removeEventListener('abort', stop)
        }
      },
      inspect: async input => {
        if (input.action !== 'authentication') return inspect(input, tab.revision)
        assertActive()
        const current = browserWorkspaceUrl(contents.getURL())
        if (!current || tab.loginBlocked || isWebsiteLoginUrl(current)) return true
        const result = await inspect(input, tab.revision)
        return tab.loginBlocked || result
      },
      captureDownload: async (signal, dispatch) => {
        const revision = tab.revision
        assertSameDocument(revision)
        // A Content-Disposition response starts a navigation but never commits a new document.
        const original = contents.getURL()
        let changed = false
        const invalidate = () => { changed = true }
        const check = () => {
          if (changed || contents.isDestroyed() || contents.getURL() !== original ||
              work.tabs.get(contents.id) !== tab || work.operation !== operation) {
            throw new BrowserWorkspaceNavigationFailed('下载页面已变化，未保存文件。')
          }
        }
        contents.on('did-navigate', invalidate)
        contents.on('did-navigate-in-page', invalidate)
        contents.on('render-process-gone', invalidate)
        try {
          const bytes = await captureButtonDownload(contents, signal, dispatch, check)
          check()
          assertActive()
          return bytes
        } finally {
          contents.off('did-navigate', invalidate)
          contents.off('did-navigate-in-page', invalidate)
          contents.off('render-process-gone', invalidate)
        }
      },
      download: async (raw, signal) => {
        const revision = tab.revision
        assertSameDocument(revision)
        const url = browserWorkspaceUrl(raw)
        if (!url || !browserWorkspaceAllowsPage(raw, this.fixtureOrigin) || url.origin !== browserWorkspaceUrl(contents.getURL())?.origin) {
          throw new BrowserWorkspacePolicyDenied('仅支持当前站点的文件链接。')
        }
        const response = await tab.partition.fetch(url.href, { redirect: 'error', signal })
        const maxBytes = 32 * 1024 * 1024
        if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > maxBytes ||
          /^(text\/html|application\/xhtml\+xml)/i.test(response.headers.get('content-type') ?? '')) {
          await response.body?.cancel()
          throw new BrowserWorkspaceNavigationFailed('未取得可保存的文件。')
        }
        const reader = response.body.getReader()
        const chunks: Uint8Array[] = []
        let size = 0
        try {
          while (true) {
            const { done, value } = await reader.read()
            signal.throwIfAborted()
            assertSameDocument(revision)
            if (done) break
            size += value.byteLength
            if (size > maxBytes) throw new BrowserWorkspaceNavigationFailed('文件超过 32 MiB。')
            chunks.push(value)
          }
        } finally { await reader.cancel().catch(() => undefined) }
        return Buffer.concat(chunks, size)
      },
    }
  }

  private present(): void {
    const candidate = this.window()
    const window = candidate && !candidate.isDestroyed() ? candidate : null
    const target = this.presented
    const work = target && this.workspaces.get(target.key)
    const tab = work?.activeId == null || (work.scheduledSources && !work.login) ? undefined : work.tabs.get(work.activeId)
    const [width, height] = window?.getContentSize() ?? [0, 0]
    const zoom = window?.webContents.getZoomFactor() ?? 1
    const css = target?.bounds
    const bounds = css && { x: Math.ceil(css.x * zoom), y: Math.ceil(css.y * zoom),
      width: Math.floor(css.width * zoom), height: Math.floor(css.height * zoom) }
    const visible = window && tab && !tab.error && !tab.view.webContents.isDestroyed() && tab.view.webContents.getURL() && bounds && bounds.width > 0 && bounds.height > 0 && bounds.x < width && bounds.y < height &&
      !tab.view.webContents.isDestroyed() ? { window, view: tab.view, bounds: {
        ...bounds, width: Math.min(bounds.width, width - bounds.x), height: Math.min(bounds.height, height - bounds.y),
      } } : undefined
    const cursorView = (work?.aiTurn || work?.operation) && !work.paused && !work.handoff && !work.scheduledSources ? visible?.view : undefined
    const showCursor = cursorView && cursorView !== this.cursorView
    if (this.cursorView && this.cursorView !== cursorView) void updateCursor(this.cursorView.webContents)
    this.cursorView = cursorView
    // Detached views stop producing animation frames. Keep only active operations
    // mounted outside the client area so Playwright can check element stability.
    const views = new Map<WebContentsView, { parent: BrowserWindow; rect: Electron.Rectangle }>()
    let backgroundNeeded = false
      for (const background of this.workspaces.values()) {
        if ((!background.operation && !background.scheduledSources) || background.activeId === null) continue
        const view = background.tabs.get(background.activeId)?.view
        if (!view || view === visible?.view || view.webContents.isDestroyed()) continue
        const { width, height } = view.getBounds()
        if (background.scheduledSources) {
          backgroundNeeded = true
          if (this.backgroundWindow?.isDestroyed()) this.backgroundWindow = undefined
          this.backgroundWindow ??= new BrowserWindow({ show: false, skipTaskbar: true, focusable: false,
            width: 1024, height: 768, webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true } })
          views.set(view, { parent: this.backgroundWindow, rect: { x: 0, y: 0, width, height } })
        } else if (window) views.set(view, { parent: window, rect: { x: -width - 1, y: 0, width, height } })
      }
    if (visible) views.set(visible.view, { parent: visible.window, rect: visible.bounds })
    for (const [view, parent] of this.attached) {
      if (!parent.isDestroyed() && parent === views.get(view)?.parent && parent.contentView.children.includes(view)) continue
      if (!parent.isDestroyed()) parent.contentView.removeChildView(view)
      this.attached.delete(view)
    }
    for (const [view, { parent, rect }] of views) {
      view.setBounds(rect)
      if (this.attached.has(view)) continue
      parent.contentView.addChildView(view)
      this.attached.set(view, parent)
    }
    if (!backgroundNeeded && this.backgroundWindow) {
      const hidden = this.backgroundWindow
      this.backgroundWindow = undefined
      if (!hidden.isDestroyed()) hidden.destroy()
    }
    if (showCursor && cursorView) void updateCursor(cursorView.webContents, 'show')
  }
}
