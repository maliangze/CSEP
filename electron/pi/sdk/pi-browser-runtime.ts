import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Browser, BrowserContext, BrowserServer, CDPSession, Page, Request, Response } from 'playwright-core'
import { Type } from 'typebox'
import { z } from 'zod'
import { BrowserAssetStore } from '../../data/browser-asset-store'
import { prepareBrowserProfile, prepareBrowserProfileScope } from '../../data/browser-profile'
import { logger } from '../../common/logger'
import { settleWithTimeout, TimeoutError, withTimeout } from '../../common/with-timeout'
import type { McpServerConfig } from './pi-agent-runtime'
import { createMcpRuntime, type BrowserToolFailure, type McpFetches, type McpRuntime, type McpToolResult } from './pi-mcp-client'
import { createBrowserWindowController, type BrowserWindowController } from './pi-browser-window'
import type { BrowserHandoff, SharedBrowserOwner } from './pi-browser-owner'
import { BROWSER_SAVE_ASSETS, BrowserPageAssets, createBrowserPageTools } from './pi-browser-page-tools'
import { createPublicBrowserReadTool } from './pi-public-browser-tool'
import { handoffCompletionSchema, prepareHandoffDetection } from './pi-browser-handoff'
import { BrowserAccessGuard, type BrowserRateLimit } from './pi-browser-access-guard'
import { createPlaywrightMcpServer, isOrdinaryBrowserOrigin, isRoutineBrowserCall } from './pi-playwright-mcp'
import type { ScheduledToolExecution } from '../../domain/connectors'
import type { BrowserWorkspaceAgent } from '../../domain/browser-workspace'
import { createEmbeddedBrowserRuntime } from './pi-browser-workspace'

export const BROWSER_MODE_TOOL = 'mcp__playwright__browser_set_mode'
const BROWSER_SNAPSHOT_TOOL = 'mcp__playwright__browser_snapshot'
const BROWSER_NAVIGATE_TOOL = 'mcp__playwright__browser_navigate'
const BROWSER_CLICK_TOOL = 'mcp__playwright__browser_click'
const log = logger.child('pi-browser')
const launchTimeoutMs = 12_000
const cleanupTimeoutMs = 3_000
const operationTimeoutMs = 90_000
const handoffTimeoutMs = 220_000
const transientConnectionError = /^net::ERR_(?:CONNECTION_CLOSED|CONNECTION_RESET|NETWORK_CHANGED)$/
class BrowserLaunchError extends Error {}
class BrowserProfileBusyError extends BrowserLaunchError {}
const browserLaunchMessage = '无法启动浏览器。请检查 Microsoft Edge 或 Google Chrome 是否已安装且允许启动。'
const inlineSnapshotSchema = z.object({ depth: z.number().optional(), boxes: z.boolean().optional() }).strict()
const simpleClick = z.object({ target: z.string().regex(/^(?:f[1-9]\d{0,8})?e[1-9]\d{0,8}$/), element: z.string().max(500).optional(),
  button: z.literal('left').optional(), doubleClick: z.literal(false).optional(), modifiers: z.tuple([]).optional() }).strict()

function ordinaryPage(url: string): boolean {
  try { return isOrdinaryBrowserOrigin(new URL(url)) } catch { return false }
}

async function ordinaryLinkDestination(page: Page, target: string): Promise<string | undefined> {
  // Resolve a native link and navigate to its href, never dispatch its click handlers.
  const link = page.locator(`aria-ref=${target}`).and(page.locator('a[href]:visible:not([download],[ping],[onclick],[onmousedown],[onpointerdown],[data-method],[role])'))
  const href = await link.evaluate(node => {
    const element = node as unknown as { href: string; getAttribute(name: string): string | null; closest(selector: string): unknown;
      ownerDocument: { defaultView: { top: unknown } | null } }
    const view = element.ownerDocument.defaultView
    const target = element.getAttribute('target')
    return view && view.top === view && (!target || target === '_self') && !element.closest('form, [contenteditable=true]') ? element.href : undefined
  }, undefined, { timeout: 500 }).catch(() => undefined)
  if (!href || !isRoutineBrowserCall(BROWSER_NAVIGATE_TOOL, { url: href })) return undefined
  return new URL(href).origin === pageOrigin(page) ? href : undefined
}

function pageOrigin(page: Page): string | undefined {
  try {
    const url = new URL(page.url())
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin
  } catch { /* Unusable page. */ }
}
const modeSchema = z.object({ mode: z.enum(['background', 'visible']), purpose: z.enum(['handoff', 'observe']).optional(),
  completion: handoffCompletionSchema.optional() }).strict()
type BrowserMode = z.infer<typeof modeSchema>['mode']
const require = createRequire(import.meta.url)
// Use the MCP package's pinned browser engine, including after asar unpacking.
const browserEngine = () => createRequire(require.resolve('@playwright/mcp/package.json'))('playwright-core') as typeof import('playwright-core')

async function releaseBrowser(server?: BrowserServer, context?: BrowserContext, window?: BrowserWindowController): Promise<boolean> {
  try {
    if (server) {
      const closed = await settleWithTimeout(Promise.resolve().then(() => server.close()), cleanupTimeoutMs, 'Close dedicated browser')
      if (!closed.ok) return (await settleWithTimeout(Promise.resolve().then(() => server.kill()), cleanupTimeoutMs, 'Kill dedicated browser')).ok
    } else if (context) {
      const closed = await settleWithTimeout(Promise.resolve().then(() => context.close()), cleanupTimeoutMs, 'Close persistent browser context')
      if (!closed.ok) {
        const browser = context.browser()
        return !!browser && (await settleWithTimeout(Promise.resolve().then(() => browser.close()), cleanupTimeoutMs, 'Close persistent browser')).ok
      }
    }
    return true
  } finally {
    if (window) await settleWithTimeout(Promise.resolve().then(() => window.dispose()), cleanupTimeoutMs, 'Release browser window controller')
  }
}

export class BrowserModeSession {
  private static readonly profileOwners = new Map<string, BrowserModeSession>()
  private profileKey?: string
  private activeOperations = 0
  private cleanupFailed = false
  readonly pageAssets = new BrowserPageAssets()
  private browser?: Browser
  private server?: BrowserServer
  private window?: BrowserWindowController
  private context?: BrowserContext
  private mode: BrowserMode = 'background'
  private visibilityApplied = false
  private lost = false
  private disposed = false
  private profileFallbackNoticePending = false
  private opening?: Promise<BrowserContext>
  private changing?: Promise<boolean>
  private watchedNavigation?: { url: string; failedPage?: Page; httpStatus?: number; responseLimit?: BrowserRateLimit }
  private readonly lifetime = new AbortController()
  private closingResources: Promise<void> = Promise.resolve()

  constructor(private readonly createWindow = createBrowserWindowController, private readonly profileScopeDir?: string,
    private readonly unattended = false, private readonly accessGuard = new BrowserAccessGuard(),
    private readonly onProfileYield?: () => void) {}

  beginOperation(): () => void {
    this.activeOperations++
    return () => { this.activeOperations-- }
  }

  private async claimProfile(key: string): Promise<void> {
    const owners = BrowserModeSession.profileOwners
    const previous = owners.get(key)
    if (previous === this) return
    if (previous?.cleanupFailed) throw new BrowserLaunchError('无法确认之前的浏览器已关闭，请关闭 CSEP 的浏览器窗口后重启客户端。')
    if (previous && (!this.unattended || previous.unattended || previous.activeOperations || previous.opening || previous.changing)) {
      throw new BrowserProfileBusyError('其他对话或定时任务正在使用浏览器，请等它完成后再试。')
    }
    // Reserve the profile synchronously, before waiting for the previous browser to flush it.
    owners.set(key, this)
    this.profileKey = key
    if (previous) {
      previous.lost = true
      const closing = previous.closeResources()
      previous.onProfileYield?.()
      await closing
      if (previous.cleanupFailed) {
        owners.set(key, previous)
        throw new BrowserLaunchError('无法确认之前的浏览器已关闭，请关闭 CSEP 的浏览器窗口后重启客户端。')
      }
    }
  }

  private releaseProfile(): void {
    const key = this.profileKey
    if (!key || this.cleanupFailed) return
    this.profileKey = undefined
    if (BrowserModeSession.profileOwners.get(key) === this) BrowserModeSession.profileOwners.delete(key)
  }

  private get hasAppliedVisibility(): boolean { return this.visibilityApplied && !!this.window && !this.window.unavailable }
  get backgroundHidden(): boolean { return this.mode === 'background' && this.hasAppliedVisibility }
  get unavailable(): boolean { return this.disposed || this.lost }

  limitForUrl(url: string): BrowserRateLimit | undefined { return this.accessGuard.limitForUrl(url) }
  beginLease(): void { this.accessGuard.beginLease() }
  rateLimitSnapshot(): ReadonlyMap<string, BrowserRateLimit> { return this.accessGuard.snapshot() }
  inspectRateLimit(page?: Page): Promise<BrowserRateLimit | undefined> { return this.accessGuard.inspect(page) }
  openedPages(): Page[] { return this.context?.pages() ?? [] }
  takeProfileFallbackNotice(): boolean {
    const pending = this.profileFallbackNoticePending
    this.profileFallbackNoticePending = false
    return pending
  }

  async watchNavigation(destination: URL, signal: AbortSignal, run: () => Promise<McpToolResult>): Promise<{
    result: McpToolResult; canRetry: boolean; blocked?: BrowserRateLimit; httpStatus?: number
  }> {
    destination.hash = ''
    const attempt: NonNullable<BrowserModeSession['watchedNavigation']> = { url: destination.href }
    const sessions: CDPSession[] = []
    let blocked: BrowserRateLimit | undefined
    let outcome: { result: McpToolResult; canRetry: boolean; blocked?: BrowserRateLimit; httpStatus?: number }
    let detachTimedOut = false
    this.watchedNavigation = attempt
    try {
      const limits = this.accessGuard.snapshot()
      if (limits.size) {
        const context = await this.getContext()
        const pages = context.pages()
        if (!pages.length) pages.push(await withTimeout(context.newPage(), 5_000, 'Open navigation tab'))
        // Playwright route handlers see only the first URL of a server redirect chain.
        for (const page of pages) {
          signal.throwIfAborted()
          const session = await withTimeout(context.newCDPSession(page), 5_000, 'Attach navigation guard')
          sessions.push(session)
          const { frameTree } = await withTimeout(session.send('Page.getFrameTree'), 5_000, 'Read navigation frame')
          session.on('Fetch.requestPaused', event => {
            const limit = this.limitForUrl(event.request.url)
            if (limit && event.frameId === frameTree.frame.id) {
              blocked = limit
              void session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }).catch(() => undefined)
            } else void session.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => undefined)
          })
          await withTimeout(session.send('Fetch.enable', { patterns: [...limits.keys()].map(origin => ({ urlPattern: `${origin}/*`, resourceType: 'Document' as const })) }), 5_000, 'Enable navigation guard')
        }
      }
      signal.throwIfAborted()
      const result = await run()
      const pages = this.openedPages()
      outcome = { result, blocked: attempt.responseLimit ?? (result.details.isError ? blocked : undefined), httpStatus: attempt.httpStatus,
        canRetry: !!attempt.failedPage && pages.length === 1 && pages[0] === attempt.failedPage && this.mode === 'background' }
    } finally {
      this.watchedNavigation = undefined
      const detached = await Promise.all(sessions.map(session => settleWithTimeout(session.detach(), cleanupTimeoutMs, 'Detach navigation guard')))
      detachTimedOut = detached.some(result => !result.ok && result.timedOut)
      if (detachTimedOut) await this.dispose()
    }
    if (detachTimedOut) throw new TimeoutError('Detach navigation guard', cleanupTimeoutMs)
    return outcome
  }

  private recordNavigationResponse(response: Response): void {
    const attempt = this.watchedNavigation
    const request = response.request()
    if (!attempt || !request.isNavigationRequest() || response.status() < 400 || response.status() > 599) return
    try {
      const frame = request.frame()
      if (frame !== frame.page().mainFrame()) return
      let initial = request
      for (let prior = initial.redirectedFrom(); prior; prior = prior.redirectedFrom()) initial = prior
      if (initial.url() !== attempt.url) return
      attempt.httpStatus = response.status()
      if (response.status() === 429) attempt.responseLimit = this.limitForUrl(response.url())
    } catch { /* A request without an accessible frame is unrelated to the current navigation. */ }
  }

  private recordTransientNavigationFailure(request: Request): void {
    const attempt = this.watchedNavigation
    // Require a failure on the original top-level GET, not a redirect or a resource on an already loaded page.
    if (!attempt || request.url() !== attempt.url || request.method() !== 'GET' || !request.isNavigationRequest() ||
        request.redirectedFrom() || request.existingResponse() || !transientConnectionError.test(request.failure()?.errorText ?? '')) return
    try {
      const frame = request.frame()
      const page = frame.page()
      if (frame === page.mainFrame()) attempt.failedPage = page
    } catch { /* A request without an accessible frame is not eligible for replay. */ }
  }

  singleBackgroundPage(url: string): Page | undefined {
    const pages = this.context?.pages()
    if (!this.backgroundHidden || pages?.length !== 1) return undefined
    try { if (pages[0].url() === new URL(url).href) return pages[0] }
    catch { return undefined }
  }

  routinePage(): Page | undefined {
    const pages = this.context?.pages()
    return this.backgroundHidden && pages?.length === 1 && ordinaryPage(pages[0].url()) ? pages[0] : undefined
  }

  canReadCurrentPage(): boolean {
    return !this.unavailable && this.mode === 'background' && (this.context?.pages().every(page => page.url() === 'about:blank' || ordinaryPage(page.url())) ?? true)
  }

  hasNavigatedPage(): boolean {
    return !!this.context?.pages().some(page => /^https?:\/\//i.test(page.url()))
  }

  async getContext(signal?: AbortSignal): Promise<BrowserContext> {
    signal?.throwIfAborted()
    if (this.disposed) throw new Error('Browser session is closed.')
    if (this.lost) throw new Error('Browser window was closed. The open tabs are no longer available; start a new browser session explicitly.')
    if (this.context && this.browser?.isConnected()) return this.context
    if (this.opening) return this.opening
    this.opening = this.openContext(signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal)
    try { return await this.opening }
    finally { this.opening = undefined }
  }

  private async openContext(signal: AbortSignal): Promise<BrowserContext> {
    await this.closingResources
    signal.throwIfAborted()
    const channels = process.platform === 'win32' ? ['msedge', 'chrome'] as const : ['chrome', 'msedge'] as const
    let playwright: ReturnType<typeof browserEngine>
    try { playwright = browserEngine() }
    catch (error) { throw new BrowserLaunchError(browserLaunchMessage, { cause: error }) }
    let profileRoot: string | undefined
    if (this.profileScopeDir) {
      try { profileRoot = await withTimeout(prepareBrowserProfileScope(this.profileScopeDir), 5_000, 'Prepare browser profile storage') }
      catch (error) { throw new BrowserLaunchError('无法打开 CSEP 的浏览器资料目录。', { cause: error }) }
    }
    signal.throwIfAborted()
    try {
      if (profileRoot) {
        try { await this.claimProfile(profileRoot) }
        catch (error) {
          if (!(error instanceof BrowserProfileBusyError) || this.unattended) throw error
          profileRoot = undefined
          this.profileFallbackNoticePending = true
        }
      }
      for (const channel of channels) {
        signal.throwIfAborted()
        const context = await this.openCandidate(playwright, channel, profileRoot, signal)
        if (context) return context
      }
      throw new BrowserLaunchError(browserLaunchMessage)
    } catch (error) {
      this.releaseProfile()
      throw error
    }
  }

  private async openCandidate(playwright: ReturnType<typeof browserEngine>, channel: 'msedge' | 'chrome', profileRoot: string | undefined,
    signal: AbortSignal): Promise<BrowserContext | undefined> {
    let server: BrowserServer | undefined
    let context: BrowserContext | undefined
    let window: BrowserWindowController | undefined
    try {
      const profile = profileRoot ? await withTimeout(prepareBrowserProfile(profileRoot, channel), 5_000, 'Prepare browser profile') : undefined
      signal.throwIfAborted()
      const options = { channel, headless: false, timeout: launchTimeoutMs, chromiumSandbox: true }
      let savedCookies: Awaited<ReturnType<BrowserContext['cookies']>> | undefined
      if (profile && this.unattended) {
        // Read the profile offline; the scheduled browser never loads its pages or workers.
        context = await playwright.chromium.launchPersistentContext(profile, {
          ...options, headless: true, offline: true, serviceWorkers: 'block',
          proxy: { server: 'http://127.0.0.1:1', bypass: '<-loopback>' },
        })
        signal.throwIfAborted()
        savedCookies = await withTimeout(context.cookies(), 5_000, 'Read saved website cookies')
        if (!await releaseBrowser(undefined, context)) throw new Error('Could not close the offline browser profile.')
        context = undefined
      }
      signal.throwIfAborted()
      // Chromium can show its first window before native hiding is ready.
      const headedOptions = process.platform === 'win32' ? { ...options, args: ['--window-position=-32000,-32000'] } : options
      if (profile && !this.unattended) context = await playwright.chromium.launchPersistentContext(profile, headedOptions)
      else server = await playwright.chromium.launchServer({ ...headedOptions, host: '127.0.0.1' })
      signal.throwIfAborted()
      let browser: Browser | null
      let pid: number | undefined
      if (context) {
        browser = context.browser()
        if (!browser) throw new Error('Persistent browser is unavailable.')
        const cdp = await withTimeout(browser.newBrowserCDPSession(), 5_000, 'Connect to dedicated browser')
        try {
          const { processInfo } = await withTimeout(cdp.send('SystemInfo.getProcessInfo'), 5_000, 'Resolve dedicated browser process')
          pid = processInfo.find(process => process.type === 'browser')?.id
        } finally { await settleWithTimeout(cdp.detach(), cleanupTimeoutMs, 'Detach dedicated browser connection') }
      } else if (server) {
        pid = server.process().pid
        browser = await playwright.chromium.connect(server.wsEndpoint(), { timeout: 5_000 })
        context = await withTimeout(browser.newContext(this.unattended ? { serviceWorkers: 'block' } : {}), 5_000, 'Create isolated browser context')
        if (savedCookies?.length) await withTimeout(context.addCookies(savedCookies), 5_000, 'Restore saved website cookies')
      } else throw new Error('Dedicated browser server is unavailable.')
      if (this.unattended) await withTimeout(context.route('**/*', async route => {
        if (ordinaryPage(route.request().url())) await route.continue()
        else await route.abort('blockedbyclient')
      }), 5_000, 'Install browser navigation guard')
      if (!pid) throw new Error('Dedicated browser process is unavailable.')
      window = this.createWindow(pid)
      await withTimeout(this.pageAssets.observe(context), 5_000, 'Observe browser media')
      const applied = await withTimeout(window.setVisible(this.mode === 'visible'), 15_000, 'Set browser window visibility')
      signal.throwIfAborted()
      if (!browser.isConnected()) throw new Error('Dedicated browser disconnected before it was ready.')
      this.accessGuard.observe(context)
      context.on('response', response => this.recordNavigationResponse(response))
      if (this.unattended) context.on('requestfailed', request => this.recordTransientNavigationFailure(request))
      this.server = server
      this.window = window
      this.browser = browser
      this.context = context
      this.visibilityApplied = applied
      const openedContext = context
      const onPageClosed = () => {
        if (this.context !== openedContext || openedContext.pages().length) return
        this.lost = true
        void this.closeResources().catch(() => undefined)
      }
      // Persistent contexts may already have a startup tab before the first page event.
      for (const page of openedContext.pages()) page.once('close', onPageClosed)
      openedContext.on('page', page => {
        page.once('close', onPageClosed)
        if (this.mode !== 'background') return
        // New popup windows use the same process; do not recreate their pages.
        void window!.setVisible(false).then(ok => { this.visibilityApplied = ok }).catch(() => { this.visibilityApplied = false })
        page.once('domcontentloaded', () => {
          if (this.mode === 'background') void window!.setVisible(false).catch(() => undefined)
        })
      })
      openedContext.once('close', () => {
        if (this.context !== openedContext) return
        this.lost = true
        void this.closeResources().catch(() => undefined)
      })
      return context
    } catch (error) {
      if (!await releaseBrowser(server, context, window)) {
        this.retireAfterFailedCleanup()
        throw new BrowserLaunchError('浏览器启动失败，且无法确认本次启动的进程已关闭。请检查浏览器进程后再试。', { cause: error })
      }
      signal.throwIfAborted()
      log.warn('Dedicated browser did not become ready', { channel })
    }
  }

  async setMode(mode: BrowserMode, signal?: AbortSignal): Promise<boolean> {
    if (this.changing) throw new Error('Browser mode is already changing.')
    this.changing = this.changeMode(mode, signal)
    try { return await this.changing }
    finally { this.changing = undefined }
  }

  async focusHandoffPage(page: Page, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (this.mode !== 'visible' || page.context() !== this.context || page.isClosed()) return
    // Select the login tab first. Native activation is best-effort and must not block manual completion.
    await settleWithTimeout(page.bringToFront(), 3_000, 'Activate browser handoff tab')
    signal.throwIfAborted()
    const raised = !page.isClosed() && this.window?.raiseForHandoff?.()
    if (raised) await settleWithTimeout(raised, 4_000, 'Raise native browser window')
    signal.throwIfAborted()
  }

  private async changeMode(mode: BrowserMode, signal?: AbortSignal): Promise<boolean> {
    signal = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    signal?.throwIfAborted()
    if (this.disposed) throw new Error('Browser session is closed.')
    await this.getContext(signal)
    signal.throwIfAborted()
    if (mode === this.mode && this.hasAppliedVisibility) return false
    this.mode = mode
    this.visibilityApplied = false
    const window = this.window!
    const applied = await withTimeout(window.setVisible(mode === 'visible'), 15_000, 'Set browser window visibility')
    signal.throwIfAborted()
    this.visibilityApplied = applied && !window.unavailable
    if (mode === 'visible' && !this.visibilityApplied) throw new Error('Browser window could not be shown.')
    return true
  }

  async close(): Promise<void> {
    await this.closeResources()
    this.mode = 'background'
    this.visibilityApplied = false
    this.lost = false
  }

  private closeResources(): Promise<void> {
    const server = this.server
    const context = this.context
    const window = this.window
    this.server = undefined
    this.window = undefined
    this.browser = undefined
    this.context = undefined
    this.closingResources = this.closingResources.catch(() => undefined).then(async () => {
      if (!await releaseBrowser(server, context, window)) this.retireAfterFailedCleanup()
      else if (context) this.releaseProfile()
    })
    return this.closingResources
  }

  private retireAfterFailedCleanup(): void {
    this.cleanupFailed = true
    this.disposed = true
    this.lifetime.abort()
    log.warn('Dedicated browser could not be confirmed closed')
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.lifetime.abort()
    if (this.opening) await settleWithTimeout(this.opening, cleanupTimeoutMs, 'Wait for browser startup cancellation')
    await this.close()
  }
}

/** Only the built-in preset gets mode switching; explicit host MCP configurations keep their transport. */
export async function createHostMcpRuntime(
  servers: readonly McpServerConfig[], workspaceDir: string, builtinBrowser: boolean,
  fetches?: McpFetches,
  waitForHuman?: BrowserHandoff,
  owner?: SharedBrowserOwner,
  browserArtifactTaskId?: string,
  browserProfileScopeDir?: string,
  scheduledExecution?: ScheduledToolExecution,
  publicReadConversationKey?: string,
  embeddedWorkspace?: BrowserWorkspaceAgent,
): Promise<McpRuntime> {
  if (!builtinBrowser) return createMcpRuntime(servers, workspaceDir, fetches)
  const browserServers = servers.filter(server => server.name === 'playwright')
  const other = await createMcpRuntime(servers.filter(server => server.name !== 'playwright'), workspaceDir, fetches)
  let runtime = other
  try {
    const createBrowser = async (handoff?: BrowserHandoff, accessGuard?: BrowserAccessGuard) => embeddedWorkspace
      ? createEmbeddedBrowserRuntime(embeddedWorkspace, handoff, browserArtifactTaskId ? { path: workspaceDir, taskId: browserArtifactTaskId } : undefined,
        undefined, scheduledExecution)
      : createBuiltinBrowserRuntime(browserServers.length ? browserServers : [createPlaywrightMcpServer()],
      workspaceDir, handoff, browserArtifactTaskId, browserProfileScopeDir, scheduledExecution, accessGuard,
      owner && (() => { void owner.close().catch(() => undefined) }))
    const browser = owner ? await owner.acquire(JSON.stringify([workspaceDir, browserArtifactTaskId, browserProfileScopeDir]), createBrowser, waitForHuman)
      : await createBrowser(waitForHuman)
    runtime = { ...browser, tools: [...browser.tools, ...other.tools], permissions: new Map([...browser.permissions, ...other.permissions]),
      dispose: async () => { try { await other.dispose() } finally { await browser.dispose() } } }
  } catch (error) {
    // Only the optional built-in browser degrades. Configured MCP servers still fail normally.
    log.warn('Built-in browser tools unavailable for this session', { errorType: error instanceof TimeoutError ? 'timeout' : 'initialization' })
    runtime = { ...other, browserUnavailable: true }
  }
  if (!publicReadConversationKey || scheduledExecution) return runtime
  // Public reads are bound to the agent session, independently of the interactive profile lease.
  const lifetime = new AbortController()
  const tool = createPublicBrowserReadTool(publicReadConversationKey, lifetime.signal)
  return { ...runtime, publicBrowserRead: true, tools: [...runtime.tools, tool],
    permissions: new Map([...runtime.permissions, [tool.name, 'auto-approve']]),
    dispose: async () => { lifetime.abort(); await runtime.dispose() } }
}

async function createBuiltinBrowserRuntime(
  servers: readonly McpServerConfig[], workspaceDir: string, waitForHuman?: BrowserHandoff,
  browserArtifactTaskId?: string, browserProfileScopeDir?: string, scheduledExecution?: ScheduledToolExecution,
  accessGuard?: BrowserAccessGuard, onProfileYield?: () => void,
): Promise<McpRuntime> {
  const browser = new BrowserModeSession(undefined, browserProfileScopeDir, !!scheduledExecution, accessGuard, onProfileYield)
  const { createConnection } = await import('@playwright/mcp')
  const server = await createConnection({ browser: { isolated: false }, imageResponses: 'omit',
    snapshot: { mode: 'full' }, codegen: 'none', webmcp: false,
    timeouts: { navigation: 20_000, action: 5_000 },
  }, () => browser.getContext() as ReturnType<NonNullable<Parameters<typeof createConnection>[1]>>)
  const client = new Client({ name: 'sep-client', version: '0.1.0' }, { capabilities: { roots: {} } })
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(workspaceDir).href }] }))
  const [transport, serverTransport] = InMemoryTransport.createLinkedPair()
  let runtime: McpRuntime | undefined
  let closing: Promise<void> | undefined
  const lifetime = new AbortController()
  const dispose = (): Promise<void> => closing ??= (async () => {
    lifetime.abort()
    try { await runtime?.dispose() }
    finally {
      await Promise.all([settleWithTimeout(server.close(), cleanupTimeoutMs, 'Close browser MCP server'), browser.dispose()])
    }
  })()
  try {
    await withTimeout(server.connect(serverTransport), cleanupTimeoutMs, 'Connect browser MCP server')
    runtime = await createMcpRuntime(servers, workspaceDir, undefined, new Map([['playwright', { client, transport }]]))
    const active = runtime
    let tail = Promise.resolve()
    let lastNavigation: { url: string; page: Page; at: number } | undefined
    type SnapshotGrant = { page: Page; origin: string }
    let snapshotGrant: SnapshotGrant | undefined
    let approvalEpoch = 0
    let detachSnapshotGrant: (() => void) | undefined
    const snapshotClaims = new Map<string, SnapshotGrant>()
    const currentSnapshotGrant = () => {
      const grant = snapshotGrant
      if (!grant || lifetime.signal.aborted) return undefined
      if (pageOrigin(grant.page) !== grant.origin || browser.singleBackgroundPage(grant.page.url()) !== grant.page) {
        browserSnapshotApproval.reset()
        return undefined
      }
      return grant
    }
    const browserSnapshotApproval: NonNullable<McpRuntime['browserSnapshotApproval']> = {
      claim(id, input) {
        const grant = currentSnapshotGrant()
        if (!grant || !inlineSnapshotSchema.safeParse(input).success || snapshotClaims.has(id) || snapshotClaims.size >= 64) return false
        snapshotClaims.set(id, grant)
        return true
      },
      reset() {
        approvalEpoch++
        snapshotGrant = undefined
        detachSnapshotGrant?.()
        detachSnapshotGrant = undefined
      },
    }
    const rateLimited = (toolName: string, limit: BrowserRateLimit): McpToolResult => ({
      content: [{ type: 'text', text: `${limit.origin} 提示访问频繁，已停止本轮对该站点的自动访问。请勿重试该站点；仍可使用其他独立来源。` }],
      details: { serverName: 'playwright', toolName, isError: true, browserRateLimit: limit },
    })
    const serial = <T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> => {
      const result = tail.then(() => { signal?.throwIfAborted(); return run() })
      tail = result.then(() => undefined, () => undefined)
      return result
    }
    let poisoned = false
    const browserFailure = (toolName: string, text: string, closed = false, uncertain = false, failure?: BrowserToolFailure): McpToolResult => ({ content: [{ type: 'text', text }],
      details: { serverName: 'playwright', toolName, isError: true, ...(closed ? { browserSessionClosed: true } : {}),
        ...(uncertain ? { executionUncertain: true } : {}), ...(failure ? { browserFailure: failure } : {}) } })
    const runBrowserTool = (toolName: string, signal: AbortSignal | undefined, timeoutMs: number, run: (operationSignal: AbortSignal) => Promise<McpToolResult>) => serial(signal, async () => {
      if (poisoned || lifetime.signal.aborted) return browserFailure(toolName, '浏览器会话已关闭，请勿重复提交此前的操作。', true)
      if (browser.unavailable && toolName !== 'browser_close') return browserFailure(toolName, 'Browser session is closed. Do not reopen or retry automatically.', true)
      const deadline = new AbortController()
      const operationSignal = AbortSignal.any([deadline.signal, lifetime.signal, ...(signal ? [signal] : [])])
      const timer = setTimeout(() => deadline.abort(new TimeoutError('Browser operation', timeoutMs)), timeoutMs)
      const endOperation = browser.beginOperation()
      let onAbort: (() => void) | undefined
      try {
        return await Promise.race([run(operationSignal), new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(operationSignal.reason)
          if (operationSignal.aborted) onAbort()
          else operationSignal.addEventListener('abort', onAbort, { once: true })
        })])
      } catch (error) {
        if (error instanceof BrowserLaunchError && !operationSignal.aborted) return browserFailure(toolName, error.message, browser.unavailable, false, 'browser-launch-failed')
        if (!operationSignal.aborted && !(error instanceof TimeoutError)) throw error
        poisoned = true
        deadline.abort(error)
        await browser.dispose()
        if (toolName !== 'browser_set_mode') signal?.throwIfAborted()
        const timedOut = !signal?.aborted && !lifetime.signal.aborted && error instanceof TimeoutError
        return browserFailure(toolName, '浏览器操作超时或已取消，会话已关闭，操作结果可能未能确认，请勿自动重试。', true, true,
          timedOut ? 'browser-session-timeout' : undefined)
      } finally {
        endOperation()
        clearTimeout(timer)
        if (onAbort) operationSignal.removeEventListener('abort', onAbort)
      }
    }).then(result => {
      if (!browser.takeProfileFallbackNotice()) return result
      return { ...result, content: [...result.content, { type: 'text' as const,
        text: '账号浏览器资料正被其他会话使用，本次已切换到独立临时浏览器上下文，没有加载或保存账号的登录态。需要登录时，请在当前会话请求浏览器人工接管。' }] }
    })
    const navigate = active.tools.find(tool => tool.name === BROWSER_NAVIGATE_TOOL)
    const linkClaims = new Map<string, { page: Page; source: string; target: string; href: string }>()
    const browserRoutineAccess: NonNullable<McpRuntime['browserRoutineAccess']> = {
      canReadCurrentPage: () => !lifetime.signal.aborted && browser.canReadCurrentPage(),
      claimLink: (id, input, signal) => serial(signal, async () => {
        const parsed = simpleClick.safeParse(input)
        const page = browser.routinePage()
        if (!navigate || !page || !parsed.success || linkClaims.size >= 64 || linkClaims.has(id)) return false
        const source = page.url(), { target } = parsed.data
        const href = await withTimeout(ordinaryLinkDestination(page, target), 1_000, 'Resolve browser link').catch(() => undefined)
        if (!href || lifetime.signal.aborted || signal?.aborted || browser.routinePage() !== page || page.url() !== source) return false
        linkClaims.set(id, { page, source, target, href })
        return true
      }),
      reset: () => linkClaims.clear(),
    }
    const listTabs = active.tools.find(tool => tool.name === 'mcp__playwright__browser_tabs')
    const inputVersions = new WeakMap<Page, number>()
    const currentPage = async (id: string, signal: AbortSignal) => {
      const context = await browser.getContext(signal)
      const tabs = await listTabs?.execute(id, { action: 'list' }, signal)
      const matches = tabs?.content.flatMap(item => [...item.text.matchAll(/^- (\d+): \(current\) (.*)$/gm)])
      if (tabs?.details.isError || matches?.length !== 1) throw new Error('No unique active page.')
      const page = context.pages()[Number(matches[0][1])]
      if (!page || !/^https?:\/\//i.test(page.url()) || !matches[0][2].endsWith(`](${page.url()})`)) throw new Error('Active page changed.')
      return page
    }
    const inspectCurrentLimit = async (id: string, signal: AbortSignal, page?: Page) => {
      signal.throwIfAborted()
      const pages = browser.openedPages()
      const selected = page ?? (pages.length <= 1 ? pages[0] : await currentPage(id, signal).catch(() => undefined))
      const limit = await withTimeout(browser.inspectRateLimit(selected), 5_000, 'Inspect browser access limit')
      signal.throwIfAborted()
      return limit
    }
    const modeTool: McpRuntime['tools'][number] = {
      name: BROWSER_MODE_TOOL, label: '切换浏览器显示',
      description: 'Navigate to the target site first. Use visible with purpose handoff (default) for login, QR scan or CAPTCHA. Shows the same tab and pauses until a clear completion signal or the user clicks the fallback, for up to 3 minutes. The host uses a known site login signal when available; otherwise it looks for a new sign-out control on the same site. For sites without a known signal, if the expected result is known, pass completion with the exact destination URL (no query or fragment) and exact visible success text absent before handoff. Never guess either value or include account details, tokens or form values. Denial, timeout or cancellation closes the browser. Use purpose observe only when the user asks to watch automation. Read a fresh snapshot only if the handed-off page remains available. Handoff never grants business authorization.',
      promptSnippet: 'Switch between background browsing, human handoff and watching automated actions.',
      parameters: Type.Unsafe<Record<string, unknown>>({ type: 'object', properties: { mode: { type: 'string', enum: ['background', 'visible'] }, purpose: { type: 'string', enum: ['handoff', 'observe'] },
        completion: { type: 'object', properties: { url: { type: 'string', maxLength: 2048 }, text: { type: 'string', minLength: 3, maxLength: 100 } }, required: ['url', 'text'], additionalProperties: false },
      }, required: ['mode'], additionalProperties: false }),
      executionMode: 'sequential',
      execute: async (_id, input, signal): Promise<McpToolResult> => runBrowserTool('browser_set_mode', signal, handoffTimeoutMs, async operationSignal => {
        const parsed = modeSchema.safeParse(input)
        const result = (text: string, isError = false, closed = false): McpToolResult => ({ content: [{ type: 'text', text }],
          details: { serverName: 'playwright', toolName: 'browser_set_mode', isError, ...(closed ? { browserSessionClosed: true as const } : {}) } })
        if (!parsed.success) return result('Invalid browser mode: choose background or visible.', true)
        if (scheduledExecution) return result('定时任务不支持切换浏览器窗口或请求人工接管。', true)
        const handoff = parsed.data.mode === 'visible' && parsed.data.purpose !== 'observe'
        if (parsed.data.completion && !handoff) return result('Completion can only be used for a visible handoff.', true)
        if (handoff && !waitForHuman) return result('Manual browser handoff is unavailable in this host.', true)
        let page: Page | undefined
        let detection: Awaited<ReturnType<typeof prepareHandoffDetection>> | undefined
        const completionMessage = () => detection?.evidence === 'site-login' ? 'Login was confirmed.'
          : detection?.evidence === 'page-marker' ? 'The page showed the expected completion marker. Login status was not independently verified.'
            : 'Login status could not be confirmed.'
        try {
          lastNavigation = undefined
          if (parsed.data.mode === 'visible') browserSnapshotApproval.reset()
          const epoch = approvalEpoch
          if (handoff && !browser.hasNavigatedPage()) return result('No target website is open. Navigate to the intended login page before requesting handoff; do not show a blank window.', true)
          page = handoff ? await currentPage(_id, operationSignal).catch(() => undefined) : undefined
          if (handoff && !page) return result('Select the target website tab before requesting login; the current tab is blank or unavailable.', true)
          const blocked = page && await inspectCurrentLimit(_id, operationSignal, page)
          if (blocked) return rateLimited('browser_set_mode', blocked)
          detection = page && await prepareHandoffDetection(page, parsed.data.completion)
          const switchMode = (mode: BrowserMode) => browser.setMode(mode, operationSignal)
          await switchMode(parsed.data.mode)
          if (page && detection) {
            const closed = new AbortController()
            const onClose = () => closed.abort()
            const handoffSignal = AbortSignal.any([operationSignal, closed.signal])
            let onAbort: (() => void) | undefined
            page.once('close', onClose)
            if (page.isClosed()) onClose()
            let origin: string | undefined
            try {
              const cancelled = new Promise<never>((_resolve, reject) => {
                onAbort = () => reject(new Error('Manual handoff cancelled.'))
                handoffSignal.addEventListener('abort', onAbort, { once: true })
              })
              handoffSignal.throwIfAborted()
              await Promise.race([browser.focusHandoffPage(page, handoffSignal), cancelled])
              handoffSignal.throwIfAborted()
              const completed = await Promise.race([waitForHuman!({ signal: handoffSignal, waitForCompletion: detection.waitForCompletion }), cancelled])
              handoffSignal.throwIfAborted()
              if (!completed) {
                detection.dispose()
                await browser.dispose()
                return result(`The handoff was denied or expired. ${completionMessage()} Browser session closed. Do not reopen or retry automatically.`, true, true)
              }
              origin = pageOrigin(page)
            } finally {
              detection.dispose()
              if (onAbort) handoffSignal.removeEventListener('abort', onAbort)
              page.removeListener('close', onClose)
            }
            if (page.isClosed()) throw new Error('Handed-off page closed.')
            await switchMode('background')
            const limited = await inspectCurrentLimit(_id, operationSignal, page)
            if (page.isClosed() || browser.unavailable) throw new Error('Handed-off page closed.')
            if (limited) return rateLimited('browser_set_mode', limited)
            if (epoch === approvalEpoch && origin && pageOrigin(page) === origin && browser.singleBackgroundPage(page.url()) === page) {
              const grantedPage = page
              snapshotGrant = { page: grantedPage, origin }
              const revoke = () => browserSnapshotApproval.reset()
              const onNavigation = () => { if (pageOrigin(grantedPage) !== origin) revoke() }
              grantedPage.on('framenavigated', onNavigation)
              grantedPage.once('close', revoke)
              detachSnapshotGrant = () => { grantedPage.off('framenavigated', onNavigation); grantedPage.off('close', revoke) }
            }
          }
          if (parsed.data.mode === 'visible' && !handoff) return result('Browser window remains visible for the user to watch automated actions. Read a fresh snapshot. Use a manual handoff before the user edits the page; use background when observation ends. Window visibility does not authorize business submissions.')
          const nextStep = detection?.evidence === 'site-login' ? 'Login was confirmed. Read a fresh snapshot before continuing.'
            : 'Read a fresh snapshot and verify login if needed.'
          return result(`${browser.backgroundHidden ? 'Background browser ready.' : 'Native hiding unavailable; browser window visibility could not be confirmed.'} The same pages are retained without reload. ${nextStep} Human completion does not authorize business submissions. Do not replay any submission.`)
        } catch (error) {
          if (error instanceof BrowserLaunchError || error instanceof TimeoutError) throw error
          detection?.dispose()
          const pageClosed = handoff && !operationSignal.aborted && !!page && (page.isClosed() || browser.unavailable)
          await browser.dispose().catch(() => undefined)
          if (pageClosed) return result(`${completionMessage()} The handed-off browser page was closed and cannot be used to continue. Do not reopen or retry automatically.`, !detection?.evidence, true)
          const completion = handoff ? ` ${completionMessage()}` : ''
          return result(`Browser handoff or mode switch did not complete; browser session closed.${completion} Do not replay any business submission.`, true, true)
        } finally { detection?.dispose() }
      }),
    }
    const tools = active.tools.map(tool => ({ ...tool, execute: (...args: Parameters<typeof tool.execute>) => tool.name.startsWith('mcp__playwright__')
      ? runBrowserTool(tool.name.slice('mcp__playwright__'.length), args[2], operationTimeoutMs, async signal => {
      const name = tool.name.slice('mcp__playwright__'.length)
      const link = tool.name === BROWSER_CLICK_TOOL ? linkClaims.get(args[0]) : undefined
      if (link) linkClaims.delete(args[0])
      const claim = tool.name === BROWSER_SNAPSHOT_TOOL ? snapshotClaims.get(args[0]) : undefined
      if (claim) snapshotClaims.delete(args[0])
      const snapshotScopeChanged = (): McpToolResult => ({ content: [{ type: 'text', text: 'The handed-off page changed. No snapshot is returned. Recheck the target and request fresh approval if needed.' }],
        details: { serverName: 'playwright', toolName: name, isError: true } })
      if (lifetime.signal.aborted) return {
        content: [{ type: 'text' as const, text: 'Browser session is closed.' }],
        details: { serverName: 'playwright', toolName: name, isError: true, browserSessionClosed: true as const },
      }
      if (scheduledExecution?.isActive && !await scheduledExecution.isActive(signal)) return {
        content: [{ type: 'text' as const, text: '本次定时任务已停止，未执行浏览器操作。' }],
        details: { serverName: 'playwright', toolName: name, isError: true },
      }
      const url = name === 'browser_navigate' && typeof args[1].url === 'string' ? args[1].url : undefined
      const targetUrl = url ?? link?.href
      const pageOperation = name !== 'browser_close' && name !== 'browser_tabs'
      const blocked = targetUrl ? browser.limitForUrl(targetUrl) : pageOperation ? await inspectCurrentLimit(args[0], signal, claim?.page) : undefined
      if (blocked) return rateLimited(name, blocked)
      signal.throwIfAborted()
      if (claim && (claim !== currentSnapshotGrant() || !inlineSnapshotSchema.safeParse(args[1]).success)) return snapshotScopeChanged()
      if (url && lastNavigation?.url === url && performance.now() - lastNavigation.at < 10_000
        && lastNavigation.page === browser.singleBackgroundPage(url)) {
        return { content: [{ type: 'text' as const, text: 'The same URL was just opened. No new network request was sent. Reuse the previous navigation result; read the current page only if its state may have changed.' }],
          details: { serverName: 'playwright', toolName: name, isError: false } }
      }
      if (name !== 'browser_snapshot') lastNavigation = undefined
      // A stale claim cannot become a genuine click. Recheck the exact link under the same browser lock.
      if (link && (!navigate || simpleClick.safeParse(args[1]).data?.target !== link.target || browser.routinePage() !== link.page ||
        link.page.url() !== link.source || await ordinaryLinkDestination(link.page, link.target) !== link.href || link.page.url() !== link.source)) {
        return { content: [{ type: 'text' as const, text: 'The ordinary link changed. No click was performed. Read the current page and locate the link again.' }],
          details: { serverName: 'playwright', toolName: name, isError: true } }
      }
      signal.throwIfAborted()
      // Start in the host so typed startup failures are not flattened into MCP text.
      if (name !== 'browser_close') await browser.getContext(signal)
      const input = args[1]
      const updateInput = name === 'browser_fill_form' || name === 'browser_select_option' || name === 'browser_type' && input.submit !== true
      const maySubmit = name === 'browser_click' || name === 'browser_press_key' || name === 'browser_handle_dialog' ||
        name === 'browser_type' && input.submit === true
      const pageBefore = scheduledExecution && (maySubmit || updateInput) ? await currentPage(args[0], signal).catch(() => undefined) : undefined
      const previousLimits = targetUrl ? browser.rateLimitSnapshot() : undefined
      const invoke = () => link && navigate ? navigate.execute(args[0], { url: link.href }, signal) : tool.execute(args[0], input, signal)
      let result: McpToolResult
      if (scheduledExecution && maySubmit && !link) {
        const identity = [pageBefore?.url(), pageBefore && inputVersions.get(pageBefore) || 0,
          Object.entries(input).filter(([key]) => key !== 'element').sort(([left], [right]) => left.localeCompare(right))]
        let raw: McpToolResult | undefined
        const outcome = await scheduledExecution.submit(tool.name, { identity }, signal, async () => {
          raw = await invoke()
          return { text: raw.content.map(item => item.text).join('\n'), isError: raw.details.isError,
            ...(raw.details.executionUncertain ? { executionUncertain: true } : {}) }
        })
        result = raw && !outcome.executionUncertain ? raw : { content: [{ type: 'text', text: outcome.text }], details: {
          serverName: 'playwright', toolName: name, isError: outcome.isError,
          ...(outcome.executionUncertain ? { executionUncertain: true as const } : {}),
        } }
      } else if (targetUrl && URL.canParse(targetUrl) && /^https?:\/\//i.test(targetUrl)) {
        const destination = new URL(targetUrl)
        let attempt = await browser.watchNavigation(destination, signal, invoke)
        if (scheduledExecution && url && destination.protocol === 'https:' && isRoutineBrowserCall(tool.name, input) &&
            attempt.canRetry && attempt.result.details.isError && !attempt.result.details.executionUncertain &&
            !attempt.blocked && !attempt.httpStatus && !browser.unavailable && !browser.limitForUrl(url)) {
          await delay(350, undefined, { signal })
          const stillActive = !scheduledExecution.isActive || await scheduledExecution.isActive(signal)
          signal.throwIfAborted()
          if (stillActive && !browser.unavailable && !browser.limitForUrl(url)) attempt = await browser.watchNavigation(destination, signal, invoke)
        }
        result = attempt.result
        if (!result.details.executionUncertain && attempt.blocked) return rateLimited(name, attempt.blocked)
        if (!result.details.executionUncertain && attempt.httpStatus && attempt.httpStatus !== 429) {
          result = { content: [{ type: 'text', text: `资料页面不可用（HTTP ${attempt.httpStatus}）。可在授权范围内改用其他来源。` }],
            details: { ...result.details, isError: true, browserHttpStatus: attempt.httpStatus } }
        }
      } else result = await invoke()
      if (link) result.details.toolName = name
      if (pageBefore && updateInput && !result.details.isError) inputVersions.set(pageBefore, (inputVersions.get(pageBefore) ?? 0) + 1)
      // A cancelled upstream action may still run. Close this isolated browser before another call.
      if (result.details.executionUncertain) {
        poisoned = true
        await browser.dispose()
      }
      else if (tool.name === 'mcp__playwright__browser_close' && !result.details.isError) await browser.close()
      if (browser.unavailable) result.details.browserSessionClosed = true
      if (pageOperation && !result.details.browserSessionClosed) {
        // A failed cross-site navigation can leave the previous site's document in place.
        const targetLimit = targetUrl ? browser.limitForUrl(targetUrl) : undefined
        if (targetLimit) return rateLimited(name, targetLimit)
        const currentLimit = await inspectCurrentLimit(args[0], signal, claim?.page)
        if (currentLimit && previousLimits?.get(currentLimit.origin) !== currentLimit) return rateLimited(name, currentLimit)
      }
      if (claim && !result.details.browserSessionClosed && currentSnapshotGrant() !== claim) return snapshotScopeChanged()
      if (name === 'browser_close' || name === 'browser_tabs') browserSnapshotApproval.reset()
      const page = url && !result.details.isError ? browser.singleBackgroundPage(url) : undefined
      if (url && page) lastNavigation = { url, page, at: performance.now() }
      if (!result.details.isError && tool.name !== 'mcp__playwright__browser_close' && !browser.backgroundHidden) {
        result.content.push({ type: 'text', text: 'Browser visibility is not confirmed hidden. Do not claim the window is hidden; use browser_set_mode when visibility matters.' })
      }
      return result
    }).then(result => scheduledExecution && isRoutineBrowserCall(tool.name, args[1])
      ? { ...result, details: { ...result.details, scheduledReadOnly: true as const } } : result) : tool.execute(...args) }))
    const pageTools = listTabs ? createBrowserPageTools({
      currentPage: signal => withTimeout(currentPage('current-tab', signal), 35_000, 'Resolve active browser page'),
      assets: browser.pageAssets,
      store: browserArtifactTaskId ? new BrowserAssetStore(workspaceDir, browserArtifactTaskId) : undefined,
      lifetime: lifetime.signal, serial, runBrowserTool: (name, signal, run) => runBrowserTool(name, signal, operationTimeoutMs, run),
      checkAccess: async (toolName, signal) => {
        lastNavigation = undefined
        const limited = await inspectCurrentLimit('current-tab', signal)
        return limited ? rateLimited(toolName, limited) : undefined
      },
    }) : []
    return { builtinBrowser: true, beginBrowserLease: () => { browser.beginLease(); lastNavigation = undefined },
      browserRoutineAccess, browserSnapshotApproval, tools: [...tools, modeTool, ...pageTools], permissions: new Map([...active.permissions,
      [BROWSER_MODE_TOOL, 'confirm-each' as const],
      ...pageTools.map(tool => [tool.name, tool.name === BROWSER_SAVE_ASSETS ? 'confirm-each' : 'auto-approve'] as const)]), dispose }
  } catch (error) { await dispose(); throw error }
}
