import { lookup } from 'node:dns/promises'
import { createRequire } from 'node:module'
import { isIP } from 'node:net'
import type { BrowserServer, Page } from 'playwright-core'
import { parseRetryAfter } from '../../common/platform/api-diagnostic'
import { redactText } from '../../common/redact'
import { settleWithTimeout, waitWithSignal } from '../../common/with-timeout'
import { BrowserAccessGuard } from './pi-browser-access-guard'
import { classifyBrowserNavigation } from './pi-playwright-mcp'

export type PublicBrowserPageResult =
  | { status: 'ok'; title: string; text: string; finalUrl: string }
  | { status: 'blocked' | 'timeout' | 'error'; reason: string }
  | { status: 'rate-limited'; origin: string; retryAfterMs?: number }

export type PublicBrowserRedirectAdmission = (fromUrl: URL, toUrl: URL) => boolean

const require = createRequire(import.meta.url)
const accessGuard = new BrowserAccessGuard()
const launchTimeoutMs = 6_000
const navigationTimeoutMs = 15_000
const readTimeoutMs = 30_000
const cleanupTimeoutMs = 2_000
const credentialQuery = /^(?:token|access[-_]?token|refresh[-_]?token|id[-_]?token|auth(?:orization)?|api[-_]?key|secret|password|credential|session[-_]?id|signature|sig|x-amz-.+|x-goog-.+)$/i
const browserEngine = () => createRequire(require.resolve('@playwright/mcp/package.json'))('playwright-core') as typeof import('playwright-core')

function publicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number)
    return a !== 0 && a !== 10 && a !== 127 && a < 224 &&
      !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
      !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2) || b === 88 && c === 99)) &&
      !(a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) && !(a === 203 && b === 0 && c === 113)
  }
  if (isIP(address) !== 6 || !/^[23]/i.test(address) || address.includes('%')) return false
  const [first, second] = address.split(':').map(part => Number.parseInt(part || '0', 16))
  return first !== 0x2002 && !(first === 0x2001 && (second < 0x200 || second === 0xdb8)) && !(first === 0x3fff && second < 0x1000)
}

function browserHostname(url: URL): string {
  return url.hostname.replace(/\.$/, '')
}

async function resolvePublicAddress(target: URL): Promise<string | undefined> {
  const hostname = browserHostname(target)
  if (!/^(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z\d](?:[a-z\d-]*[a-z\d])?$/i.test(hostname)) return undefined
  const addresses = await lookup(`${hostname}.`, { all: true }).catch(() => [])
  if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) return undefined
  const { address, family } = addresses.find(item => item.family === 4) ?? addresses[0]
  return family === 6 ? `[${address}]` : address
}

function publicRequestUrl(url: string, method: string): URL | undefined {
  if (method !== 'GET' && method !== 'HEAD' || classifyBrowserNavigation({ url }) !== 'routine') return undefined
  const target = new URL(url)
  const fragment = new URLSearchParams(target.hash.slice(1).split('?').at(-1))
  for (const key of [...target.searchParams.keys(), ...fragment.keys()]) if (credentialQuery.test(key)) return undefined
  return target
}

async function launchReader(host: string, address: string, signal: AbortSignal): Promise<BrowserServer> {
  const channels = process.platform === 'win32' ? ['msedge', 'chrome'] : ['chrome', 'msedge']
  for (const channel of channels) {
    signal.throwIfAborted()
    try {
      return await browserEngine().chromium.launchServer({
        channel, headless: true, chromiumSandbox: true, host: '127.0.0.1', timeout: launchTimeoutMs,
        args: ['--no-proxy-server', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
          `--host-resolver-rules=MAP ${host} ${address}, MAP ${host}. ${address}, MAP * ~NOTFOUND`],
      })
    } catch { signal.throwIfAborted() }
  }
  throw new Error('No supported browser could be started.')
}

function knownLimit(url: string): PublicBrowserPageResult | undefined {
  const limit = accessGuard.limitForUrl(url)
  return limit && { status: 'rate-limited', origin: limit.origin }
}

async function readPage(page: Page, target: URL, signal: AbortSignal): Promise<PublicBrowserPageResult> {
  const response = await waitWithSignal(page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: navigationTimeoutMs }), signal)
  const cooldown = await waitWithSignal(accessGuard.inspect(page), signal)
  if (cooldown) {
    const retryAfterMs = response?.status() === 429 ? parseRetryAfter(response.headers()['retry-after'] ?? null) : undefined
    return { status: 'rate-limited', origin: cooldown.origin, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) }
  }
  if (!response?.ok()) return { status: 'error', reason: response ? `网页返回 HTTP ${response.status()}。` : '网页未返回内容。' }
  if (!/^(?:text\/(?:html|plain)|application\/xhtml\+xml)(?:\s*;|$)/i.test(response.headers()['content-type'] ?? '')) {
    return { status: 'blocked', reason: '批量读取仅支持网页文本。' }
  }
  await page.waitForLoadState('load', { timeout: 1_800 }).catch(() => undefined)
  signal.throwIfAborted()
  const finalUrl = publicRequestUrl(page.url(), 'GET')
  if (!finalUrl) return { status: 'blocked', reason: '网页地址超出了本次公开读取的范围。' }
  const text = await waitWithSignal(page.locator('body').evaluate(node =>
    (node as unknown as { innerText: string }).innerText.trim().slice(0, 6_000), undefined, { timeout: 2_000 }), signal)
  const title = await waitWithSignal(page.title(), signal)
  const finalLimit = await waitWithSignal(accessGuard.inspect(page), signal)
  if (finalLimit) return { status: 'rate-limited', origin: finalLimit.origin }
  if (page.url() !== finalUrl.href) return { status: 'error', reason: '读取期间网页发生跳转。' }
  if (!text) return { status: 'error', reason: '网页当前没有可读取的文本。' }
  finalUrl.hash = ''
  return { status: 'ok', title: redactText(title.slice(0, 300)), text: redactText(text), finalUrl: finalUrl.href }
}

type PublicBrowserReadAttempt = PublicBrowserPageResult | { status: 'redirect'; url: URL }

async function readPinnedPage(target: URL, signal: AbortSignal, allowRedirect?: PublicBrowserRedirectAdmission): Promise<PublicBrowserReadAttempt> {
  signal.throwIfAborted()
  const existingLimit = knownLimit(target.href)
  if (existingLimit) return existingLimit
  const host = browserHostname(target)
  const address = await waitWithSignal(resolvePublicAddress(target), signal)
  if (!address) return { status: 'blocked', reason: '无法确认该地址指向公开网络。' }
  let server: BrowserServer | undefined
  let interrupted: PublicBrowserReadAttempt | undefined
  try {
    server = await launchReader(host, address, signal)
    signal.throwIfAborted()
    const browser = await waitWithSignal(browserEngine().chromium.connect(server.wsEndpoint(), { timeout: 3_000 }), signal)
    const context = await waitWithSignal(browser.newContext({ serviceWorkers: 'block', acceptDownloads: false }), signal)
    accessGuard.observe(context)
    const page = await waitWithSignal(context.newPage(), signal)
    context.on('page', popup => { void popup.close().catch(() => undefined) })
    await waitWithSignal(context.routeWebSocket('**/*', socket => { void socket.close().catch(() => undefined) }), signal)
    await waitWithSignal(context.route('**/*', route => {
      const request = route.request()
      try {
        if (request.frame() !== page.mainFrame()) return route.abort('blockedbyclient')
      } catch { return route.abort('blockedbyclient') }
      const next = publicRequestUrl(request.url(), request.method())
      if (!next || browserHostname(next) !== host || accessGuard.limitForUrl(request.url())) return route.abort('blockedbyclient')
      return route.continue()
    }), signal)

    // Playwright routing only checks the first URL in a redirect chain. Validate redirected resources at the request stage too.
    const session = await waitWithSignal(context.newCDPSession(page), signal)
    const { frameTree } = await waitWithSignal(session.send('Page.getFrameTree'), signal)
    let destination = target
    session.on('Fetch.requestPaused', event => {
      const { request, requestId, frameId, resourceType } = event
      const isDocument = resourceType === 'Document'
      const topLevel = isDocument && frameId === frameTree.frame.id
      const next = publicRequestUrl(request.url, request.method)
      const limit = knownLimit(request.url)
      const allowed = (!isDocument || topLevel) && next && !interrupted && !limit && browserHostname(next) === host
      if (allowed) {
        if (topLevel) destination = next
        void session.send('Fetch.continueRequest', { requestId }).catch(() => undefined)
      } else {
        if (topLevel) {
          const permittedRedirect = next && browserHostname(next) !== host && (!allowRedirect || allowRedirect(destination, next))
          interrupted ??= limit ?? (permittedRedirect ? { status: 'redirect', url: next } :
            { status: 'blocked', reason: '网页跳转超出了本次公开读取的范围。' })
        }
        void session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => undefined)
      }
    })
    await waitWithSignal(session.send('Fetch.enable', { patterns: [{ requestStage: 'Request' }] }), signal)
    const result = await readPage(page, target, signal)
    return interrupted ?? result
  } catch (error) {
    signal.throwIfAborted()
    if (interrupted) return interrupted
    if (error instanceof Error && error.name === 'TimeoutError') return { status: 'timeout', reason: '读取网页超时。' }
    return { status: 'error', reason: server ? '无法读取该网页。' : '无法启动 Edge 或 Chrome 以读取网页。' }
  } finally {
    if (server) {
      const closed = await settleWithTimeout(server.close(), cleanupTimeoutMs, 'Close public browser reader')
      if (!closed.ok) await settleWithTimeout(server.kill(), cleanupTimeoutMs, 'Kill public browser reader')
    }
  }
}

export async function readPublicBrowserPage(url: string, callerSignal: AbortSignal,
  allowRedirect?: PublicBrowserRedirectAdmission): Promise<PublicBrowserPageResult> {
  callerSignal.throwIfAborted()
  let target = publicRequestUrl(url, 'GET')
  if (!target) return { status: 'blocked', reason: '该地址不属于可批量读取的公开网页。' }
  accessGuard.beginLease()
  const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(readTimeoutMs)])
  try {
    for (let redirect = 0; redirect <= 2; redirect++) {
      const result = await readPinnedPage(target, signal, allowRedirect)
      signal.throwIfAborted()
      if (result.status !== 'redirect') return result
      target = result.url
    }
    return { status: 'blocked', reason: '网页跨站跳转次数过多。' }
  } catch (error) {
    callerSignal.throwIfAborted()
    if (signal.aborted || error instanceof Error && error.name === 'TimeoutError') return { status: 'timeout', reason: '读取网页超时。' }
    return { status: 'error', reason: '无法读取该网页。' }
  }
}
