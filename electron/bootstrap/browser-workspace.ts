import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { app, session, WebContentsView, type BrowserWindow, type Session, type WebContents } from 'electron'
import { browserWorkspaceDisplayUrl, browserWorkspaceUrl, type BrowserWorkspaceHostCommand, type BrowserWorkspaceState, type BrowserWorkspaceViewport } from '../../src/shared/browser-workspace'
import type { BrowserPageAction, BrowserWorkspaceAgent, BrowserWorkspaceOwner, BrowserWorkspacePage, BrowserWorkspaceRuntimePort } from '../domain/browser-workspace'
import { BrowserWorkspaceActionDenied, BrowserWorkspaceNavigationFailed, BrowserWorkspacePolicyDenied, BrowserWorkspaceRedirectBlocked } from '../domain/browser-workspace'
import { browserWorkspaceAllowsRedirect, browserWorkspaceLoadError } from '../common/browser-workspace-navigation'
import { redactText } from '../common/redact'
import { appError } from '../errors/app-error'
import { browserWorkspaceAllowsFrame, browserWorkspaceAllowsPage, installBrowserWorkspaceNetworkGuard, validateBrowserFixtureOrigin } from './browser-workspace-network'
import { browserPageScript, type BrowserPageGuard } from './browser-workspace-page'

const maxTabs = 12
const idleMs = 30 * 60_000
const ownerKey = (owner: BrowserWorkspaceOwner) => JSON.stringify([owner.enterpriseId, owner.memberId])
const workKey = (owner: BrowserWorkspaceOwner, taskId: string) => JSON.stringify([ownerKey(owner), taskId])

interface Tab {
  view: WebContentsView
  partition: Session
  revision: number
  status?: number
  error: string | null
  notice?: string
  agentNavigation?: { origin: string; blockedOrigin?: string }
}

interface Workspace {
  owner: BrowserWorkspaceOwner
  taskId: string
  tabs: Map<number, Tab>
  activeId: number | null
  revision: number
  reveal: number
  handoff: boolean
  paused: boolean
  controlRevision: number
  operation?: AbortController
  idle?: ReturnType<typeof setTimeout>
}

const partitions = new WeakMap<Session, Set<number>>()
const notices = new Map<number, (message: string) => void>()
function workspaceSession(owner: BrowserWorkspaceOwner, fixtureOrigin?: string): Session {
  const hash = createHash('sha256').update(ownerKey(owner))
  // Test fixtures use a fresh memory-only partition; no session settings can
  // affect the normal account's browsing history or network policy.
  if (fixtureOrigin) hash.update(fixtureOrigin)
  const digest = hash.digest('hex')
  const isolated = session.fromPartition(`${fixtureOrigin ? '' : 'persist:'}browser-workspace-${digest}`)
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
    isolated.on('will-download', (event, _item, contents) => {
      event.preventDefault()
      notices.get(contents.id)?.('下载已拦截。浏览器工作区暂不支持直接下载文件。')
    })
    installBrowserWorkspaceNetworkGuard(isolated, () => tabs.size > 0, fixtureOrigin,
      (id, message) => notices.get(id)?.(message))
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
  private attached?: { window: BrowserWindow; view: WebContentsView }
  private revision = 0
  private epoch = 0
  private readonly fixtureOrigin?: string

  constructor(
    private readonly window: () => BrowserWindow | null,
    private readonly changed: (taskId: string) => void,
    testFixtureOrigin?: string,
  ) {
    this.fixtureOrigin = validateBrowserFixtureOrigin(testFixtureOrigin)
  }

  command(owner: BrowserWorkspaceOwner, { taskId, command }: BrowserWorkspaceHostCommand): BrowserWorkspaceState {
    const key = workKey(owner, taskId)
    if (command.action === 'state') return this.state(this.workspaces.get(key))
    const work = this.getOrCreate(owner, taskId)
    this.keepAlive(work)
    switch (command.action) {
      case 'pause': this.pause(work); break
      case 'resume':
        work.paused = false
        work.controlRevision++
        this.update(work)
        break
      case 'new': this.open(work); break
      case 'select': this.select(work, command.tabId); break
      case 'close': this.closeTab(work, command.tabId); break
      case 'navigate': {
        const input = command.url
        const address = /^[a-z][a-z\d+.-]*:\/\//i.test(input) ? input : `https://${input}`
        const url = browserWorkspaceUrl(address)
        if (!url || !browserWorkspaceAllowsPage(url.href, this.fixtureOrigin)) {
          throw appError('INVALID_ARGUMENT', { message: '浏览器工作区只允许打开公网 HTTPS 网页。' })
        }
        if (command.tabId !== work.activeId) throw appError('INVALID_STATE', { message: '标签页已切换，请重试。' })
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
      this.presented = undefined
      const work = this.workspaces.get(key)
      if (work?.operation) this.pause(work)
    }
    this.present()
  }

  agent(owner: BrowserWorkspaceOwner, taskId: string): BrowserWorkspaceAgent {
    const epoch = this.epoch
    const key = workKey(owner, taskId)
    let work: Workspace | undefined
    const assertCurrent = () => {
      if (epoch !== this.epoch || (work && this.workspaces.get(key) !== work)) throw new Error('浏览器会话已结束。')
    }
    const existing = () => { assertCurrent(); return work ??= this.workspaces.get(key) }
    const ensure = () => work = existing() ?? this.getOrCreate(owner, taskId)
    return {
      beginOperation: async signal => {
        const target = ensure()
        if (target.paused || target.handoff) throw new BrowserWorkspaceActionDenied('浏览器已暂停或由用户接管，请等待用户点击“继续 AI”。')
        if (target.operation) throw new BrowserWorkspaceActionDenied('上一项浏览器操作仍在结束，请稍后重试。')
        const operation = new AbortController()
        target.operation = operation
        const abort = () => operation.abort()
        signal.addEventListener('abort', abort, { once: true })
        const combined = AbortSignal.any([signal, operation.signal])
        const finish = () => {
          signal.removeEventListener('abort', abort)
          if (target.operation !== operation) return
          target.operation = undefined
          this.update(target)
        }
        target.reveal = Math.abs(target.reveal) + 1
        this.keepAlive(target)
        this.update(target)
        try {
          for (let attempt = 0; attempt < 100; attempt++) {
            combined.throwIfAborted()
            assertCurrent()
            if (this.presented?.key === key && this.window()?.isVisible()) return { signal: combined, finish }
            await delay(50, undefined, { signal: combined })
          }
          throw new BrowserWorkspaceActionDenied('请打开此对话的浏览器工作区后继续，AI 操作需要页面可见。')
        } catch (error) { finish(); throw error }
      },
      navigationError: raw => browserWorkspaceAllowsPage(raw, this.fixtureOrigin)
        ? undefined : '浏览器工作区只允许打开公网 HTTPS 网页，HTTP、IP 地址和内网地址均不受支持。',
      state: () => this.state(existing()),
      current: () => {
        const current = existing()
        if (!current || current.activeId === null) return undefined
        this.keepAlive(current)
        return this.page(current, this.requireTab(current, current.activeId))
      },
      open: () => { const target = ensure(); return this.page(target, this.open(target)) },
      select: id => this.select(ensure(), id),
      close: id => { const target = existing(); if (target) this.closeTab(target, id) },
      reveal: handoff => {
        const target = ensure()
        target.handoff = handoff
        target.reveal = Math.abs(target.reveal) + 1
        this.update(target)
      },
      conceal: () => {
        const target = existing()
        if (!target) return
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

  close(owner: BrowserWorkspaceOwner, taskId: string): void {
    const key = workKey(owner, taskId)
    const work = this.workspaces.get(key)
    if (!work) return
    clearTimeout(work.idle)
    work.operation?.abort()
    this.workspaces.delete(key)
    this.present()
    for (const [id, tab] of work.tabs) {
      detachPartitionTab(tab.partition, id)
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()
    }
    this.changed(taskId)
  }

  clear(): void {
    this.epoch++
    this.presented = undefined
    for (const work of this.workspaces.values()) this.close(work.owner, work.taskId)
  }

  private getOrCreate(owner: BrowserWorkspaceOwner, taskId: string): Workspace {
    const key = workKey(owner, taskId)
    const existing = this.workspaces.get(key)
    if (existing) return existing
    if (this.workspaces.size >= 24) {
      const empty = [...this.workspaces.values()].find(work => work.tabs.size === 0 && !work.handoff)
      if (empty) this.close(empty.owner, empty.taskId)
      else throw appError('INVALID_STATE', { message: '打开的浏览器工作区过多，请先关闭不用的标签页。' })
    }
    const work: Workspace = { owner, taskId, tabs: new Map(), activeId: null, revision: ++this.revision,
      handoff: false, paused: false, controlRevision: 0, reveal: 0 }
    this.workspaces.set(key, work)
    this.keepAlive(work)
    return work
  }

  private state(work?: Workspace): BrowserWorkspaceState {
    return {
      revision: work?.revision ?? this.revision, activeId: work?.activeId ?? null, reveal: work?.reveal ?? 0, handoff: work?.handoff ?? false,
      paused: work?.paused ?? false, aiRunning: !!work?.operation, controlRevision: work?.controlRevision ?? 0,
      tabs: work ? [...work.tabs].flatMap(([id, tab]) => {
        const page = tab.view.webContents
        if (page.isDestroyed()) return []
        return [{ id, title: redactText(page.getTitle().slice(0, 2_048)).slice(0, 240), url: browserWorkspaceDisplayUrl(page.getURL()),
          error: tab.error, notice: tab.notice, loading: page.isLoadingMainFrame(), canGoBack: page.navigationHistory.canGoBack(), canGoForward: page.navigationHistory.canGoForward(),
          zoomPercent: Math.round(page.getZoomFactor() * 100) }]
      }) : [],
    }
  }

  private update(work: Workspace): void {
    if (this.workspaces.get(workKey(work.owner, work.taskId)) !== work) return
    work.revision = ++this.revision
    this.present()
    this.changed(work.taskId)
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

  private open(work: Workspace, contents?: WebContents): Tab {
    if (this.workspaces.get(workKey(work.owner, work.taskId)) !== work) throw appError('INVALID_STATE', { message: '浏览器会话已结束。' })
    if (['no-sandbox', 'disable-web-security', 'ignore-certificate-errors'].some(flag => app.commandLine.hasSwitch(flag))) {
      throw appError('INVALID_STATE', { message: '客户端安全配置不允许打开浏览器工作区。' })
    }
    if (work.tabs.size >= maxTabs) throw appError('INVALID_STATE', { message: '一个浏览器工作区最多打开 12 个标签页。' })
    const partition = workspaceSession(work.owner, this.fixtureOrigin)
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
    const changed = () => this.update(work)
    const notify = (message: string) => { tab.notice = message.slice(0, 240); changed() }
    notices.set(id, notify)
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
          notify(`跨站跳转已拦截，目标站点为 ${destination.origin}。请核对后在地址栏打开。`)
          return false
        }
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
        createWindow: (options: Electron.BrowserWindowConstructorOptions & { webContents?: WebContents }) =>
          this.open(work, options.webContents).view.webContents,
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
      tab.revision++
      if (!inPlace) { tab.error = null; tab.status = undefined }
      changed()
    })
    page.on('did-navigate', (_event, _url, status) => { tab.status = status; changed() })
    page.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
      if (mainFrame && code !== -3) { tab.error = browserWorkspaceLoadError(code); changed() }
    })
    page.on('render-process-gone', () => { tab.revision++; tab.error = '网页进程已退出，请刷新重试。'; changed() })
    page.on('did-stop-loading', changed)
    page.on('page-title-updated', changed)
    page.once('destroyed', () => {
      notices.delete(id)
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
      if (code !== -3 && !page.isDestroyed() && !page.isLoadingMainFrame() && !tab.error && page.getURL() !== url) {
        tab.error = browserWorkspaceLoadError(code)
        this.update(work)
      }
      throw new BrowserWorkspaceNavigationFailed(tab.notice ?? tab.error ?? '网页加载已中断，请核对当前页面。', { cause: error })
    }
  }

  private page(work: Workspace, tab: Tab): BrowserWorkspacePage {
    const contents = tab.view.webContents
    const operation = work.operation
    type ElementClaim = { generation: string; index: number; revision: number }
    let pointer: ElementClaim | undefined
    let focus: ElementClaim | undefined
    const assertActive = (allowBlank = false) => {
      if (!usable(contents) || work.activeId !== contents.id || this.workspaces.get(workKey(work.owner, work.taskId)) !== work) {
        throw new BrowserWorkspaceActionDenied('活动标签页已变化，请重新读取页面。')
      }
      if (work.handoff) throw new BrowserWorkspaceActionDenied('浏览器正在等待用户操作，请完成接管后继续。')
      if (work.paused || !operation || work.operation !== operation || operation.signal.aborted ||
        this.presented?.key !== workKey(work.owner, work.taskId) || !this.window()?.isVisible()) {
        throw new BrowserWorkspaceActionDenied('浏览器已暂停或页面不可见，请等待用户继续 AI。')
      }
      if (!allowBlank && !browserWorkspaceAllowsPage(contents.getURL(), this.fixtureOrigin)) throw new BrowserWorkspaceActionDenied('请先打开受支持的网页。')
    }
    const assertSameDocument = (revision: number) => {
      assertActive()
      if (tab.revision !== revision) throw new BrowserWorkspaceActionDenied('网页已变化，请重新读取。')
    }
    const inspect = async (input: BrowserPageAction | BrowserPageGuard, revision: number): Promise<unknown> => {
      assertSameDocument(revision)
      const value: unknown = await contents.executeJavaScriptInIsolatedWorld(1001, [{ code: browserPageScript(input) }])
      assertSameDocument(revision)
      return value
    }
    const confirmFocus = async (revision: number, key?: string) => {
      if (focus && focus.revision !== revision) throw new BrowserWorkspaceActionDenied('页面输入目标已变化，请重新读取。')
      const action = focus ? { ...focus, key, action: 'verifyFocus' as const } : { key, action: 'verifyKey' as const }
      if (await inspect(action, revision) !== true) throw new BrowserWorkspaceActionDenied('输入目标已变化或需人工操作。')
    }
    const cdp = async (method: string, args: Record<string, unknown>) => {
      assertActive()
      if (!contents.debugger.isAttached()) contents.debugger.attach('1.3')
      await contents.debugger.sendCommand(method, args)
    }
    return {
      id: contents.id,
      get revision() { return tab.revision },
      get url() { return contents.isDestroyed() ? '' : contents.getURL() },
      get status() { return tab.status },
      get error() { return tab.error },
      navigate: async (raw, signal) => {
        // A newly created tab may still be blank at the first navigation.
        assertActive(true)
        const url = browserWorkspaceUrl(raw)
        if (!url || !browserWorkspaceAllowsPage(url.href, this.fixtureOrigin)) throw new BrowserWorkspacePolicyDenied('浏览器工作区只允许打开公网 HTTPS 网页。')
        signal.throwIfAborted()
        const navigation: NonNullable<Tab['agentNavigation']> = { origin: url.origin }
        tab.agentNavigation = navigation
        const stop = () => {
          if (!contents.isDestroyed() && tab.agentNavigation === navigation) contents.stop()
        }
        signal.addEventListener('abort', stop, { once: true })
        try {
          try { await this.load(work, tab, url.href) } catch (error) {
            if (!navigation.blockedOrigin) throw error
          }
          if (navigation.blockedOrigin) throw new BrowserWorkspaceRedirectBlocked(navigation.blockedOrigin)
        } finally {
          if (tab.agentNavigation === navigation) tab.agentNavigation = undefined
          signal.removeEventListener('abort', stop)
        }
      },
      back: () => { assertActive(); if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack() },
      inspect: async (input: BrowserPageAction) => {
        const revision = tab.revision
        pointer = undefined
        focus = undefined
        const value = await inspect(input, revision)
        if (value && (input.action === 'resolve' || input.action === 'focus')) {
          const claim = { generation: input.generation, index: input.index, revision }
          if (input.action === 'resolve') pointer = claim
          else focus = claim
        }
        return value
      },
      click: async (x, y, clickCount, button) => {
        const claim = pointer
        if (!claim) throw new BrowserWorkspaceActionDenied('请先定位需要点击的网页元素。')
        const value = await inspect({ ...claim, action: 'verifyPointer' }, claim.revision)
        if (!value || typeof value !== 'object' || !('x' in value) || !('y' in value) || value.x !== x || value.y !== y) {
          throw new BrowserWorkspaceActionDenied('元素位置已变化，请重新读取页面。')
        }
        assertSameDocument(claim.revision)
        const args = { x, y, clickCount, button }
        await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...args })
        try {
          assertSameDocument(claim.revision)
          await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...args })
        } catch (cause) {
          throw new Error('网页状态在点击过程中发生变化。', { cause })
        }
      },
      type: async text => {
        if (!focus) throw new BrowserWorkspaceActionDenied('请先定位需要填写的网页输入框。')
        const revision = focus.revision
        await confirmFocus(revision)
        assertSameDocument(revision)
        await cdp('Input.insertText', { text })
      },
      key: async key => {
        const code = key === ' ' ? 'Space' : key
        const codes: Record<string, number> = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46,
          ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34, Space: 32 }
        if (!Object.hasOwn(codes, code)) throw new BrowserWorkspaceActionDenied('此浏览器按键需手动操作。')
        const revision = tab.revision
        await confirmFocus(revision, key)
        assertSameDocument(revision)
        const args = { key, code, windowsVirtualKeyCode: codes[code], ...(key === 'Enter' ? { text: '\r' } : {}) }
        await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...args })
        try { await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...args }) }
        catch (cause) { throw new Error('网页状态在按键过程中发生变化。', { cause }) }
      },
      screenshot: async () => { assertActive(); return (await contents.capturePage(undefined, { stayHidden: true })).toPNG() },
    }
  }

  private present(): void {
    const candidate = this.window()
    const window = candidate && !candidate.isDestroyed() ? candidate : null
    const target = this.presented
    const work = target && this.workspaces.get(target.key)
    const tab = work?.activeId == null ? undefined : work.tabs.get(work.activeId)
    const [width, height] = window?.getContentSize() ?? [0, 0]
    const zoom = window?.webContents.getZoomFactor() ?? 1
    const css = target?.bounds
    const bounds = css && { x: Math.ceil(css.x * zoom), y: Math.ceil(css.y * zoom),
      width: Math.floor(css.width * zoom), height: Math.floor(css.height * zoom) }
    const visible = window && tab && !tab.error && !tab.view.webContents.isDestroyed() && tab.view.webContents.getURL() && bounds && bounds.width > 0 && bounds.height > 0 && bounds.x < width && bounds.y < height &&
      !tab.view.webContents.isDestroyed() ? { window, view: tab.view, bounds: {
        ...bounds, width: Math.min(bounds.width, width - bounds.x), height: Math.min(bounds.height, height - bounds.y),
      } } : undefined
    if (this.attached && (this.attached.view !== visible?.view || this.attached.window !== visible?.window)) {
      if (!this.attached.window.isDestroyed()) this.attached.window.contentView.removeChildView(this.attached.view)
      this.attached = undefined
    }
    if (!visible) return
    visible.view.setBounds(visible.bounds)
    if (!this.attached) {
      visible.window.contentView.addChildView(visible.view)
      this.attached = visible
    }
  }
}
