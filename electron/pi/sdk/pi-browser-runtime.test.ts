import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import type { Browser, BrowserContext, BrowserServer, Page, Response } from 'playwright-core'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BROWSER_MODE_TOOL, BrowserModeSession, createHostMcpRuntime } from './pi-browser-runtime'
import { prepareHandoffDetection } from './pi-browser-handoff'
import { createPlaywrightMcpServer } from './pi-playwright-mcp'
import type { McpRuntime } from './pi-mcp-client'
import { ToolApprovals } from '../../runtime/run-approvals'
import { SharedBrowserOwner } from './pi-browser-owner'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAwMDAxAADAA0dAQNV85kQAAAAAElFTkSuQmCC', 'base64')

async function fixture(redirects: Record<string, string> = {}) {
  let posts = 0
  let mediaRequests = 0
  const visits = new Map<string, number>()
  let handoffState = 'waiting'
  let hold: { started: () => void; finish: () => void } | undefined
  const server = createServer((request, response) => {
    if (request.url) visits.set(request.url, (visits.get(request.url) ?? 0) + 1)
    if (hold && request.method === 'GET') {
      const current = hold
      hold = undefined
      current.started()
      current.finish = () => response.end('<title>Resumed</title>')
      return
    }
    if (request.method === 'POST') posts++
    const redirect = request.url && redirects[request.url]
    if (redirect) { response.writeHead(302, { location: redirect }); response.end(); return }
    if (request.url === '/unavailable') {
      response.writeHead(503, { 'content-type': 'text/html' })
      response.end('<p>Unavailable</p>')
      return
    }
    if (request.url === '/rate-limit-text' || request.url === '/rate-limit-http') {
      const message = request.url === '/rate-limit-text'
      response.writeHead(message ? 200 : 429, { 'content-type': 'text/html; charset=utf-8' })
      response.end(message ? '<main>由于访问频繁，无法搜索</main>' : '<main>Unavailable</main>')
      return
    }
    if (request.url === '/handoff-state') {
      response.end(handoffState)
      return
    }
    if (request.url === '/worker.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' })
      response.end(`self.addEventListener('fetch', event => {
        if (new URL(event.request.url).pathname === '/worker-test') event.respondWith(fetch('/worker-probe'));
      });`)
      return
    }
    if (request.url === '/handoff' || request.url === '/handoff-configured') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(`<title>Handoff fixture</title><input type="password"><section></section><script>
        setInterval(async () => {
          const state = await (await fetch('/handoff-state')).text();
          if (state.startsWith('configured-')) {
            history.replaceState(null, '', state === 'configured-wrong-path' ? '/other' : '/verified');
            document.querySelector('input').hidden = true;
            document.querySelector('section').textContent = state === 'configured-url-only' ? '' : 'Verification complete';
            return;
          }
          const section = document.querySelector('section');
          section.innerHTML = state === 'waiting' ? '' : '<button>Sign out</button>';
          document.querySelector('input').hidden = state === 'complete' || state === 'complete-throttled';
          if (state === 'complete-throttled') {
            section.insertAdjacentHTML('beforeend', '<p><span>抱歉由于访问频繁导致无法搜索，</span> <span>请稍后再试！</span></p>');
          }
        }, 50);
      </script>`)
      return
    }
    if (request.url === '/media.png') {
      mediaRequests++
      response.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length })
      response.end(png)
      return
    }
    if (request.url === '/collection') {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end(`<title>Collection fixture</title><section id="panel" style="height:100px;overflow:auto">
        <article style="height:80px"><span>First</span><a href="/item?id=not-exposed">link</a><img src="/media.png"></article>
        <article style="display:none"><span>Hidden</span></article><article style="height:100px"><span>Second</span></article>
        </section>`)
      return
    }
    if (request.url === '/other') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end('<p>本文说明如何处理“抱歉由于访问频繁导致无法搜索，请稍后再试！”这类提示。</p><p hidden>抱歉由于访问频繁导致无法搜索，请稍后再试！</p>')
      return
    }
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<title>Browser modes</title><label>Name<input id="name"></label><label>Password<input id="password" type="password"></label><form method="POST"><button>Submit</button></form><p>Public query content</p>')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  // Windows can allocate a Chromium-blocked ephemeral port in the 6665-6669 range.
  while ([6000, 6665, 6666, 6667, 6668, 6669, 6697, 10080].includes((server.address() as { port: number }).port)) {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  }
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return { url: `http://127.0.0.1:${address.port}`, posts: () => posts, mediaRequests: () => mediaRequests,
    visits: (path: string) => visits.get(path) ?? 0,
    setHandoffState: (state: string) => { handoffState = state },
    holdNextGet() {
      let started!: () => void
      const pending = new Promise<void>(resolve => { started = resolve })
      const current = { started, finish: () => undefined as void }
      hold = current
      return { pending, release: () => current.finish() }
    },
    close: async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}

describe('background browser and manual window', () => {
  it('degrades built-in tool discovery failures without hiding configured MCP errors', async t => {
    t.mock.method(Client.prototype, 'listTools', async () => { throw new Error('test discovery failure') })
    const preset = createPlaywrightMcpServer()
    const runtime = await createHostMcpRuntime([preset], tmpdir(), true)
    try {
      assert.equal(runtime.browserUnavailable, true)
      assert.deepEqual(runtime.tools, [])
      assert.equal(runtime.builtinBrowser, undefined)
    } finally { await runtime.dispose() }
    // An invalid explicitly configured server still fails normally.
    await assert.rejects(createHostMcpRuntime([{ ...preset, name: '' }], tmpdir(), false))
  })

  it('activates only the handoff tab and makes a one-shot native raise without changing the visible mode', async t => {
    const require = createRequire(import.meta.url)
    const { chromium } = createRequire(require.resolve('@playwright/mcp/package.json'))('playwright-core') as typeof import('playwright-core')
    const context = Object.assign(new EventEmitter(), { pages: () => [] }) as unknown as BrowserContext
    t.mock.method(chromium, 'launchServer', async () => ({ process: () => ({ pid: 100 }), wsEndpoint: () => 'ws://127.0.0.1',
      close: async () => undefined }) as unknown as BrowserServer)
    t.mock.method(chromium, 'connect', async () => ({ newContext: async () => context, isConnected: () => true }) as unknown as Browser)
    const actions: string[] = []
    const page = { context: () => context, isClosed: () => false, bringToFront: async () => { actions.push('tab') } } as unknown as Page
    const session = new BrowserModeSession(() => ({
      setVisible: async visible => { actions.push(visible ? 'show' : 'hide'); return true },
      raiseForHandoff: async () => { actions.push('raise'); return false },
      dispose: async () => undefined,
    }))
    t.after(() => session.dispose())
    const controller = new AbortController()
    await session.getContext()
    await session.focusHandoffPage(page, controller.signal)
    await session.setMode('visible')
    assert.equal(await session.setMode('visible'), false, 'the page can already be visible from observation')
    await session.focusHandoffPage(page, controller.signal)
    controller.abort()
    await assert.rejects(session.focusHandoffPage(page, controller.signal), { name: 'AbortError' })
    await session.setMode('background')
    assert.deepEqual(actions, ['hide', 'show', 'tab', 'raise', 'hide'])
  })

  it('tries the other supported browser and bounds graceful shutdown before killing its dedicated process', async t => {
    const require = createRequire(import.meta.url)
    const { chromium } = createRequire(require.resolve('@playwright/mcp/package.json'))('playwright-core') as typeof import('playwright-core')
    const channels: Array<string | undefined> = []
    const context = Object.assign(new EventEmitter(), { pages: () => [] }) as unknown as BrowserContext
    let killCalls = 0
    let closing!: () => void
    const startedClosing = new Promise<void>(resolve => { closing = resolve })
    const server = {
      process: () => ({ pid: 100 }), wsEndpoint: () => 'ws://127.0.0.1',
      close: () => { closing(); return new Promise<void>(() => undefined) },
      kill: async () => { killCalls++ },
    } as unknown as BrowserServer
    t.mock.method(chromium, 'launchServer', async (options: { channel?: string }) => {
      channels.push(options.channel)
      if (channels.length === 1) throw new Error('test primary missing')
      return server
    })
    t.mock.method(chromium, 'connect', async () => ({ newContext: async () => context, isConnected: () => true }) as unknown as Browser)
    const session = new BrowserModeSession(() => ({ setVisible: async () => true, dispose: async () => undefined }))
    try {
      assert.equal(await session.getContext(), context)
      assert.deepEqual(channels, process.platform === 'win32' ? ['msedge', 'chrome'] : ['chrome', 'msedge'])
    } finally {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      const disposing = session.dispose()
      await startedClosing
      t.mock.timers.tick(3_000)
      await disposing
      t.mock.timers.reset()
    }
    assert.equal(killCalls, 1)
    assert.equal(session.unavailable, true)
  })

  for (const outcome of ['fallback', 'both-fail', 'cleanup-fails', 'cancelled'] as const) it(`handles browser readiness failure: ${outcome}`, async t => {
    const require = createRequire(import.meta.url)
    const { chromium } = createRequire(require.resolve('@playwright/mcp/package.json'))('playwright-core') as typeof import('playwright-core')
    const context = Object.assign(new EventEmitter(), { pages: () => [] }) as unknown as BrowserContext
    const events: string[] = []
    const controller = new AbortController()
    let launched = 0
    t.mock.method(chromium, 'launchServer', async () => {
      const id = ++launched
      events.push(`launch:${id}`)
      return { process: () => ({ pid: id }), wsEndpoint: () => `ws://127.0.0.1/${id}`,
        close: async () => { events.push(`close:${id}`); if (outcome === 'cleanup-fails') throw new Error('close failed') },
        kill: async () => { events.push(`kill:${id}`); throw new Error('kill failed') },
      } as unknown as BrowserServer
    })
    t.mock.method(chromium, 'connect', async (endpoint: string) => {
      events.push(`connect:${endpoint.at(-1)}`)
      if (outcome === 'cancelled') controller.abort()
      if (endpoint.endsWith('/1') || outcome === 'both-fail') throw new Error('control connection failed')
      return { newContext: async () => context, isConnected: () => true } as unknown as Browser
    })
    const session = new BrowserModeSession(() => ({ setVisible: async () => true, dispose: async () => undefined }))
    t.after(() => session.dispose())
    const opening = session.getContext(controller.signal)
    if (outcome === 'fallback') assert.equal(await opening, context)
    else if (outcome === 'cancelled') await assert.rejects(opening, { name: 'AbortError' })
    else await assert.rejects(opening, /浏览器.*(?:启动|关闭)/)
    assert.deepEqual(events, ['launch:1', 'connect:1', 'close:1', ...(outcome === 'fallback' ? ['launch:2', 'connect:2']
      : outcome === 'both-fail' ? ['launch:2', 'connect:2', 'close:2'] : outcome === 'cleanup-fails' ? ['kill:1'] : [])])
    if (outcome === 'cleanup-fails') assert.equal(session.unavailable, true)
  })

  it('reports a failed launch without invoking the MCP browser action', async t => {
    const require = createRequire(import.meta.url)
    const { chromium } = createRequire(require.resolve('@playwright/mcp/package.json'))('playwright-core') as typeof import('playwright-core')
    const launch = t.mock.method(chromium, 'launchServer', async () => { throw new Error('channel unavailable') })
    const runtime = await createHostMcpRuntime([], tmpdir(), true)
    t.after(() => runtime.dispose())
    const call = t.mock.method(Client.prototype, 'callTool', async () => { throw new Error('must not run') })
    for (const [name, input] of [['browser_navigate', { url: 'https://example.test/' }], ['browser_set_mode', { mode: 'background' }]] as const) {
      const result = await runtime.tools.find(tool => tool.name.endsWith(`__${name}`))!.execute(name, input, undefined)
      assert.equal(result.details.browserFailure, 'browser-launch-failed')
      assert.equal(result.details.executionUncertain, undefined)
    }
    assert.equal(call.mock.callCount(), 0)
    assert.ok(launch.mock.callCount() >= 2)
    for (const attempt of launch.mock.calls) assert.equal(attempt.arguments[0]?.chromiumSandbox, true)
  })

  it('keeps MCP timeouts uncertain and does not label a subsequent closed-session result as another timeout', async t => {
    const runtime = await createHostMcpRuntime([], tmpdir(), true)
    t.after(() => runtime.dispose())
    t.mock.method(BrowserModeSession.prototype, 'getContext', async () => ({} as BrowserContext))
    const call = t.mock.method(Client.prototype, 'callTool', async () => { throw new McpError(ErrorCode.RequestTimeout, 'test deadline') })
    const navigate = runtime.tools.find(tool => tool.name.endsWith('__browser_navigate'))!
    const result = await navigate.execute('timeout', { url: 'https://example.test/' }, undefined)
    assert.equal(result.details.browserFailure, 'browser-session-timeout')
    assert.equal(result.details.executionUncertain, true)
    assert.equal(result.details.browserSessionClosed, true)
    const closed = await navigate.execute('closed', { url: 'https://other.test/' }, undefined)
    assert.equal(closed.details.browserFailure, undefined)
    assert.equal(call.mock.callCount(), 1)
  })

  it('retains rate limits until both the next turn and Retry-After, including across browser recreation', async t => {
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const owner = new SharedBrowserOwner()
    t.after(() => owner.dispose())
    const origin = 'https://limited.test'
    let record = true
    const factory: Parameters<SharedBrowserOwner['acquire']>[1] = async (_handoff, guard) => {
      const context = new EventEmitter()
      guard.observe(context as unknown as BrowserContext)
      if (record) {
        record = false
        const frame = { page: () => ({ mainFrame: () => frame }) }
        context.emit('response', { status: () => 429, url: () => origin, headers: () => ({ 'retry-after': '900' }),
          request: () => ({ frame: () => frame, resourceType: () => 'document' }) } as unknown as Response)
      }
      return { tools: [{ name: 'test', label: 'Test', description: '', promptSnippet: '', executionMode: 'sequential',
        parameters: {} as McpRuntime['tools'][number]['parameters'], execute: async () => ({ content: [], details: { serverName: 'test',
          toolName: 'test', isError: false, browserRateLimit: guard.limitForUrl(origin) } }) }], permissions: new Map(),
      beginBrowserLease: () => guard.beginLease(), dispose: async () => undefined }
    }
    const first = await owner.acquire('w', factory)
    const limited = async (lease: McpRuntime) => (await lease.tools[0].execute('test', {}, undefined)).details.browserRateLimit?.trigger
    assert.equal(await limited(first), 'http-429')
    now += 600_000
    await owner.close()
    const next = await owner.acquire('w', factory)
    assert.equal(await limited(next), 'http-429')
    now += 300_000
    assert.equal(await limited(next), 'http-429')
    owner.beginTurn()
    assert.equal(await limited(next), undefined)
  })

  for (const reason of ['timeout', 'cancellation'] as const) it(`closes a stalled browser on ${reason} and does not run queued actions`, async t => {
    const runtime = await createHostMcpRuntime([createPlaywrightMcpServer()], tmpdir(), true)
    let start!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    let callCount = 0
    t.mock.method(BrowserModeSession.prototype, 'getContext', () => {
      callCount++
      start()
      return new Promise<BrowserContext>(() => undefined)
    })
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const controller = new AbortController()
    try {
      const navigate = runtime.tools.find(tool => tool.name === 'mcp__playwright__browser_navigate')!
      const first = navigate.execute('first', { url: 'https://example.com/' }, controller.signal)
      const second = navigate.execute('second', { url: 'https://example.org/' }, undefined)
      await started
      if (reason === 'timeout') {
        t.mock.timers.tick(90_000)
        const result = await first
        assert.equal(result.details.browserFailure, 'browser-session-timeout')
        assert.equal(result.details.executionUncertain, true)
        assert.equal(result.details.browserSessionClosed, true)
      } else {
        controller.abort()
        await assert.rejects(first, { name: 'AbortError' })
      }
      assert.equal((await second).details.browserSessionClosed, true)
      assert.equal(callCount, 1)
    } finally {
      t.mock.timers.reset()
      await runtime.dispose()
    }
  })

  it('submits a form using the regular scheduled browser tools and does not submit the same click twice', { timeout: 40_000 }, async t => {
    const origin = 'https://scheduled-form.test'
    let posts = 0
    const installed = new WeakSet<object>()
    const getContext = BrowserModeSession.prototype.getContext
    t.mock.method(BrowserModeSession.prototype, 'getContext', async function (this: BrowserModeSession) {
      const context = await getContext.call(this)
      if (!installed.has(context)) {
        installed.add(context)
        await context.route(`${origin}/**`, async route => {
          if (new URL(route.request().url()).pathname === '/unavailable') return route.abort()
          if (route.request().method() === 'POST') {
            posts++
            assert.equal(route.request().postData(), 'name=Alice')
            return route.fulfill({ contentType: 'text/plain', body: 'Saved' })
          }
          return route.fulfill({ contentType: 'text/html', body: `<form method="POST" onsubmit="event.preventDefault(); fetch(location.href, {method:'POST',body:new URLSearchParams(new FormData(this))}).then(r=>r.text()).then(text=>document.querySelector('output').textContent=text)">
            <label>Name <input name="name"></label><button>Send</button></form><output></output>` })
        })
      }
      return context
    })
    const seen = new Set<string>()
    let asks = 0
    const runtime = await createHostMcpRuntime([createPlaywrightMcpServer()], tmpdir(), true, undefined, async () => { asks++; return false },
      undefined, undefined, undefined, { issue: async () => undefined, submit: async (tool, operation, _signal, invoke) => {
        const key = JSON.stringify([tool, operation.identity])
        if (seen.has(key)) return { text: 'Duplicate', isError: false }
        seen.add(key)
        return invoke()
      } })
    try {
      const call = (name: string, input: Record<string, unknown>) => runtime.tools.find(tool => tool.name === `mcp__playwright__${name}`)!.execute(name, input, undefined)
      const page = await call('browser_navigate', { url: `${origin}/intake` })
      assert.equal(page.details.isError, false, page.content[0].text)
      const snapshot = (await call('browser_snapshot', {})).content[0].text
      const name = /textbox "Name" \[ref=(e\d+)\]/.exec(snapshot)?.[1]
      const send = /button "Send" \[ref=(e\d+)\]/.exec(snapshot)?.[1]
      assert.ok(name && send, snapshot)
      assert.equal((await call('browser_fill_form', { fields: [{ name: 'Name', type: 'textbox', target: name, value: 'Alice' }] })).details.isError, false)
      const click = await call('browser_click', { target: send })
      assert.equal(click.details.isError, false, click.content[0].text)
      assert.equal(click.details.scheduledReadOnly, undefined)
      const saved = await call('browser_wait_for', { text: 'Saved' })
      assert.equal(saved.details.isError, false, saved.content[0].text)
      assert.match((await call('browser_click', { target: send })).content[0].text, /Duplicate/)
      assert.equal(posts, 1)
      assert.equal(asks, 0)
      const failedRead = await call('browser_navigate', { url: `${origin}/unavailable` })
      assert.equal(failedRead.details.isError, true)
      assert.equal(failedRead.details.scheduledReadOnly, true)
      assert.equal(seen.size, 1)
    } finally { await runtime.dispose() }
  })

  it('recovers a transient scheduled navigation once without retrying permanent errors, redirects or throttling', { timeout: 60_000 }, async t => {
    const origin = 'https://scheduled-recovery.test'
    const limitedOrigin = 'https://scheduled-limited.test'
    const visits = new Map<string, number>()
    const installed = new WeakSet<object>()
    const getContext = BrowserModeSession.prototype.getContext
    t.mock.method(BrowserModeSession.prototype, 'getContext', async function (this: BrowserModeSession) {
      const context = await getContext.call(this)
      if (!installed.has(context)) {
        installed.add(context)
        await context.route(/^https:\/\/scheduled-(?:recovery|limited)\.test\//, async route => {
          const path = new URL(route.request().url()).pathname
          const count = (visits.get(path) ?? 0) + 1
          visits.set(path, count)
          if (path === '/recover' && count === 1 || path === '/always' || path === '/stop' || path === '/abort') return route.abort('connectionclosed')
          if (path === '/dns') return route.abort('namenotresolved')
          if (path === '/navigation-aborted') return route.abort('aborted')
          if (path === '/redirect') return route.fulfill({ status: 302, headers: { location: 'https://127.0.0.1/blocked-target' } })
          if (path === '/limited') return route.fulfill({ status: 429, contentType: 'text/html', body: '<p>Too Many Requests</p>' })
          return route.fulfill({ contentType: 'text/html', body: '<p>Public evidence</p>' })
        })
      }
      return context
    })
    let checkActive: () => boolean = () => true
    const runtime = await createHostMcpRuntime([createPlaywrightMcpServer()], tmpdir(), true, undefined, undefined,
      undefined, undefined, undefined, { isActive: async () => checkActive(), issue: async () => undefined,
        submit: async () => assert.fail('navigation is read-only') })
    const navigate = runtime.tools.find(tool => tool.name === 'mcp__playwright__browser_navigate')!
    const open = (path: string, signal?: AbortSignal) => navigate.execute(path, { url: `${origin}${path}` }, signal)
    try {
      const recovered = await open('/recover')
      assert.equal(recovered.details.isError, false, recovered.content[0]?.text)
      assert.equal(recovered.details.scheduledReadOnly, true)
      const snapshot = await runtime.tools.find(tool => tool.name === 'mcp__playwright__browser_snapshot')!.execute('snapshot', {}, undefined)
      assert.match(snapshot.content[0].text, /Public evidence/)
      assert.equal(visits.get('/recover'), 2)
      const failed = await open('/always')
      assert.equal(failed.details.isError, true)
      assert.match(failed.content[0].text, /ERR_CONNECTION_CLOSED/)
      assert.equal(visits.get('/always'), 2)
      assert.equal((await open('/dns')).details.isError, true)
      assert.equal(visits.get('/dns'), 1)
      assert.equal((await open('/redirect')).details.isError, true)
      assert.equal(visits.get('/redirect'), 1)
      const limited = await navigate.execute('limited', { url: `${limitedOrigin}/limited` }, undefined)
      assert.equal(limited.details.browserRateLimit?.trigger, 'http-429')
      assert.equal(visits.get('/limited'), 1)
      const aborted = await open('/navigation-aborted')
      assert.equal(aborted.details.browserRateLimit, undefined)
      assert.match(aborted.content[0].text, /ERR_ABORTED/)
      assert.equal(visits.get('/navigation-aborted'), 1)
      const fallback = await open('/fallback')
      assert.equal(fallback.details.isError, false, fallback.content[0]?.text)

      let checks = 0
      checkActive = () => ++checks === 1
      assert.equal((await open('/stop')).details.isError, true)
      assert.equal(checks, 2)
      assert.equal(visits.get('/stop'), 1)

      const controller = new AbortController()
      checks = 0
      checkActive = () => { if (++checks === 2) controller.abort(new Error('Cancelled before retry')); return true }
      await assert.rejects(open('/abort', controller.signal), /Cancelled before retry/)
      assert.equal(visits.get('/abort'), 1)
    } finally { await runtime.dispose() }
  })

  it('skips a duplicate navigation on the same background tab but allows reopening after leaving', { timeout: 40_000 }, async () => {
    const http = await fixture()
    let runtime: McpRuntime | undefined
    try {
      runtime = await createHostMcpRuntime([createPlaywrightMcpServer()], tmpdir(), true)
      const call = (name: string, input: Record<string, unknown>) => runtime!.tools.find(tool => tool.name === `mcp__playwright__${name}`)!.execute(name, input, undefined)
      const url = `${http.url}/original`
      assert.equal((await call('browser_navigate', { url })).details.isError, false)
      assert.match((await call('browser_snapshot', {})).content[0].text, /Public query content/)
      assert.match((await call('browser_navigate', { url })).content[0].text, /No new network request/)
      assert.equal(http.visits('/original'), 1)
      assert.equal((await call('browser_navigate', { url: `${http.url}/other` })).details.isError, false)
      assert.equal((await call('browser_navigate', { url })).details.isError, false)
      assert.equal(http.visits('/original'), 2)
    } finally { await runtime?.dispose(); await http.close() }
  })

  for (const path of ['/rate-limit-text', '/rate-limit-http']) {
    it(`stops only the limited site and allows independent evidence after ${path}`, { timeout: 40_000 }, async () => {
      const http = await fixture()
      const independent = await fixture({ '/restricted-redirect': `${http.url}/redirect-landing` })
      let runtime: McpRuntime | undefined
      try {
        runtime = await createHostMcpRuntime([createPlaywrightMcpServer()], tmpdir(), true)
        const call = (name: string, input: Record<string, unknown>) => runtime!.tools.find(tool => tool.name === `mcp__playwright__${name}`)!.execute(name, input, undefined)
        const limited = call('browser_navigate', { url: http.url + path })
        const scroll = call('browser_scroll', { container: 'body' })
        const retry = call('browser_navigate', { url: `${http.url}/retry` })
        const fallback = call('browser_navigate', { url: `${independent.url}/source` })
        for (const result of await Promise.all([limited, scroll, retry])) {
          assert.equal(result.details.isError, true)
          assert.deepEqual(result.details.browserRateLimit, { origin: http.url, trigger: path.endsWith('http') ? 'http-429' : 'page-message' })
        }
        assert.equal((await fallback).details.isError, false)
        assert.equal(independent.visits('/source'), 1)
        assert.match((await call('browser_snapshot', {})).content[0].text, /Public query content/)
        const redirected = await call('browser_navigate', { url: `${independent.url}/restricted-redirect` })
        assert.equal(redirected.details.isError, true)
        assert.equal(redirected.details.browserRateLimit?.origin, http.url, redirected.content[0]?.text)
        assert.equal(independent.visits('/restricted-redirect'), 1)
        assert.equal(http.visits('/redirect-landing'), 0)
        const unavailable = await call('browser_navigate', { url: `${independent.url}/unavailable` })
        assert.equal(unavailable.details.isError, true)
        assert.equal(unavailable.details.browserHttpStatus, 503)
        assert.equal(unavailable.details.browserRateLimit, undefined)
        assert.equal(independent.visits('/unavailable'), 1)
        const recovered = await call('browser_navigate', { url: `${independent.url}/source` })
        assert.equal(recovered.details.isError, false, recovered.content[0]?.text)
        assert.equal(http.visits(path), 1)
        assert.equal(http.visits('/retry'), 0)
        assert.equal((await call('browser_close', {})).details.isError, false)
        assert.equal((await call('browser_navigate', { url: `${http.url}/retry` })).details.isError, true)
        assert.equal(http.visits('/retry'), 0)
        const reopened = await call('browser_navigate', { url: `${independent.url}/restricted-redirect` })
        assert.equal(reopened.details.browserRateLimit?.origin, http.url, reopened.content[0]?.text)
        assert.equal(http.visits('/redirect-landing'), 0)
      } finally { await runtime?.dispose(); await http.close(); await independent.close() }
    })
  }

  it('classifies an HTTP failure on an unrestricted redirect destination', { timeout: 40_000 }, async () => {
    const target = await fixture()
    const source = await fixture({ '/follow': `${target.url}/unavailable` })
    let runtime: McpRuntime | undefined
    try {
      runtime = await createHostMcpRuntime([createPlaywrightMcpServer()], tmpdir(), true)
      const navigate = runtime.tools.find(tool => tool.name === 'mcp__playwright__browser_navigate')!
      const failure = await navigate.execute('redirect', { url: `${source.url}/follow` }, undefined)
      assert.equal(failure.details.isError, true)
      assert.equal(failure.details.browserHttpStatus, 503)
      assert.equal(target.visits('/unavailable'), 1)
    } finally { await runtime?.dispose(); await source.close(); await target.close() }
  })

  it('persists website state by default across conversations and restarts without sharing tabs or other accounts', { timeout: 90_000 }, async t => {
    const require = createRequire(import.meta.url)
    const { chromium } = createRequire(require.resolve('@playwright/mcp/package.json'))('playwright-core') as typeof import('playwright-core')
    const launchProfile = t.mock.method(chromium, 'launchPersistentContext')
    const http = await fixture()
    const root = await mkdtemp(join(tmpdir(), 'sep-persistent-edge-'))
    const state = join(root, 'profiles', 'member')
    let yielded = false
    const first = new BrowserModeSession(undefined, state, false, undefined, () => { yielded = true })
    const parallel = new BrowserModeSession(undefined, state)
    const second = new BrowserModeSession(undefined, state)
    const reopened = new BrowserModeSession(undefined, state)
    const other = new BrowserModeSession(undefined, join(root, 'profiles', 'other-member'))
    const unattended = new BrowserModeSession(undefined, state, true)
    try {
      const context = await first.getContext()
      const page = context.pages()[0] ?? await context.newPage()
      await page.goto(http.url)
      await page.evaluate('document.cookie = "fixture=persisted; Path=/; Max-Age=3600"')
      await page.evaluate('navigator.serviceWorker.register("/worker.js").then(() => navigator.serviceWorker.ready).then(() => undefined)')
      await page.evaluate('localStorage.setItem("fixture", "saved"); sessionStorage.setItem("fixture", "only-in-first-tab")')
      const finish = first.beginOperation()
      try {
        await assert.rejects(unattended.getContext(), /正在使用浏览器/)
        const isolated = await parallel.getContext()
        assert.equal(parallel.takeProfileFallbackNotice(), true)
        assert.equal(parallel.takeProfileFallbackNotice(), false)
        assert.ok(isolated.pages().every(tab => tab.url() === 'about:blank'))
        assert.deepEqual(await isolated.cookies(http.url), [])
        const isolatedPage = isolated.pages()[0] ?? await isolated.newPage()
        await isolatedPage.goto(http.url)
        await isolatedPage.evaluate('document.cookie = "fixture=parallel; Path=/; Max-Age=3600"')
        assert.equal((await context.cookies(http.url)).find(cookie => cookie.name === 'fixture')?.value, 'persisted')
        await parallel.dispose()
        assert.equal(page.isClosed(), false)
        assert.equal(yielded, false)
      } finally { finish() }
      const next = await second.getContext()
      assert.equal(second.takeProfileFallbackNotice(), true)
      assert.ok(next.pages().every(tab => tab.url() === 'about:blank'))
      assert.deepEqual(await next.cookies(http.url), [])
      assert.equal(first.unavailable, false)
      assert.equal(yielded, false)
      assert.equal(page.isClosed(), false)
      const nextPage = next.pages()[0] ?? await next.newPage()
      await nextPage.goto(http.url)
      assert.deepEqual(await nextPage.evaluate('[localStorage.getItem("fixture"), sessionStorage.getItem("fixture")]'), [null, null])
      await nextPage.evaluate('document.cookie = "fixture=second; Path=/; Max-Age=3600"')
      assert.equal((await context.cookies(http.url)).find(cookie => cookie.name === 'fixture')?.value, 'persisted')
      await second.dispose()
      await first.dispose()
      assert.equal(first.unavailable, true)
      assert.equal(page.isClosed(), true)
      const restoredContext = await reopened.getContext()
      assert.equal((await restoredContext.cookies(http.url)).find(cookie => cookie.name === 'fixture')?.value, 'persisted')
      const restoredPage = restoredContext.pages()[0] ?? await restoredContext.newPage()
      await restoredPage.goto(http.url)
      assert.deepEqual(await restoredPage.evaluate('[localStorage.getItem("fixture"), sessionStorage.getItem("fixture")]'), ['saved', null])
      await reopened.dispose()
      assert.deepEqual(await (await other.getContext()).cookies(http.url), [])
      const scheduled = await unattended.getContext()
      assert.ok(launchProfile.mock.callCount() >= 2)
      for (const attempt of launchProfile.mock.calls) assert.equal(attempt.arguments[1]?.chromiumSandbox, true)
      assert.equal((await scheduled.cookies(http.url)).find(cookie => cookie.name === 'fixture')?.value, 'persisted')
      await assert.rejects(second.getContext(), /session is closed/)
      const desktop = new BrowserModeSession(undefined, state)
      try {
        const isolated = await desktop.getContext()
        assert.equal(desktop.takeProfileFallbackNotice(), true)
        assert.ok(isolated.pages().every(tab => tab.url() === 'about:blank'))
        assert.deepEqual(await isolated.cookies(http.url), [])
        const isolatedPage = isolated.pages()[0] ?? await isolated.newPage()
        await isolatedPage.goto(http.url)
        await isolatedPage.evaluate('document.cookie = "fixture=desktop; Path=/; Max-Age=3600"')
        assert.equal((await scheduled.cookies(http.url)).find(cookie => cookie.name === 'fixture')?.value, 'persisted')
      }
      finally { await desktop.dispose() }
      const scheduledPage = scheduled.pages()[0] ?? await scheduled.newPage()
      // Admit only the fixture page to inspect the temporary context at the saved origin.
      await scheduledPage.route(`${http.url}/worker-test`, async route => {
        const cookie = await route.request().headerValue('cookie')
        await route.fulfill({ contentType: 'text/html', body: cookie === 'fixture=persisted' ? '<p>Signed in</p>' : '<p>Sign in required</p>' })
      })
      await scheduledPage.goto(`${http.url}/worker-test`)
      assert.equal(await scheduledPage.locator('p').textContent(), 'Signed in')
      assert.equal(await scheduledPage.evaluate('navigator.serviceWorker.getRegistrations().then(items => items.length)'), 0)
      assert.equal(await scheduledPage.evaluate('localStorage.getItem("fixture")'), null)
      assert.equal(http.visits('/worker-probe'), 0)
      await assert.rejects(scheduledPage.goto(http.url), /ERR_BLOCKED_BY_CLIENT/)
      await unattended.dispose()
      const restored = new BrowserModeSession(undefined, state)
      try { assert.equal((await (await restored.getContext()).cookies(http.url)).find(cookie => cookie.name === 'fixture')?.value, 'persisted') }
      finally { await restored.dispose() }
    } finally {
      await first.dispose(); await parallel.dispose(); await second.dispose(); await reopened.dispose(); await other.dispose(); await unattended.dispose()
      await http.close(); await rm(root, { recursive: true, force: true })
    }
  })

  it('extracts visible fields, scrolls the active tab, and saves only live page media handles', { timeout: 60_000 }, async () => {
    const http = await fixture()
    const root = await mkdtemp(join(tmpdir(), 'sep-page-tools-'))
    let runtime: McpRuntime | undefined
    try {
      await mkdir(join(root, '成果', 'task'), { recursive: true })
      runtime = await createHostMcpRuntime([createPlaywrightMcpServer()], root, true, undefined, undefined, undefined, 'task', join(root, 'profiles', 'member'))
      const call = async (name: string, input: Record<string, unknown>) => await runtime!.tools.find(tool => tool.name === `mcp__playwright__${name}`)!.execute('test', input, undefined)
      assert.equal((await call('browser_navigate', { url: http.url + '/collection' })).details.isError, false)
      const extract = { container: '#panel', item: 'article', fields: [
        { key: 'text', kind: 'text', selector: 'span' }, { key: 'url', kind: 'link', selector: 'a' },
        { key: 'ref', kind: 'media', selector: 'img' },
      ] }
      const first = await call('browser_extract', extract)
      assert.equal(first.details.isError, false, first.details.isError ? JSON.stringify({ first, tabs: await call('browser_tabs', { action: 'list' }) }) : undefined)
      const data = JSON.parse(first.content[0].text)
      assert.equal(data.rows.length, 2)
      assert.equal(data.rows[0].text, 'First')
      assert.equal(data.rows[0].url, http.url + '/item')
      assert.ok(data.rows[0].ref, first.content[0].text)
      assert.deepEqual(data.rows[1], { text: 'Second', url: null, ref: null })
      const start = JSON.parse((await call('browser_extract', { ...extract, limit: 1 })).content[0].text)
      assert.equal(start.nextOffset, 1)
      const more = JSON.parse((await call('browser_extract', { ...extract, limit: 1, offset: start.nextOffset })).content[0].text)
      assert.deepEqual(more, { rows: [data.rows[1]], truncated: false, nextOffset: null })
      const scroll = await call('browser_scroll', { container: '#panel' })
      assert.deepEqual(JSON.parse(scroll.content[0].text), { moved: true, atStart: false, atEnd: true })
      assert.equal((await call('browser_save_assets', { folder: '../bad', refs: [data.rows[0].ref] })).details.isError, true)
      assert.equal((await call('browser_save_assets', { folder: '主图', refs: [http.url + '/media.png'] })).details.isError, true)
      const firstSave = await call('browser_save_assets', { folder: '主图', refs: [data.rows[0].ref] })
      const { results: [saved] } = JSON.parse(firstSave.content[0].text)
      assert.equal(saved.status, 'saved', firstSave.content[0].text)
      assert.deepEqual(await readFile(join(root, saved.path)), png)
      const duplicate = await call('browser_save_assets', { folder: '主图', refs: [data.rows[0].ref] })
      assert.deepEqual(JSON.parse(duplicate.content[0].text).results, [{ ...saved, status: 'already_saved' }])
      assert.equal(http.mediaRequests(), 1, 'saving must not refetch a media URL')
      await call('browser_navigate', { url: http.url + '/collection?new-document' })
      const stale = await call('browser_save_assets', { folder: '主图', refs: [data.rows[0].ref] })
      assert.deepEqual(JSON.parse(stale.content[0].text).results, [{ ref: data.rows[0].ref, status: 'stale_or_unknown_reference' }])
    } finally { await runtime?.dispose(); await http.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('preserves task cookies, site storage, session storage and tabs across real headed/background switches without resubmitting POST', { timeout: 60_000 }, async () => {
    const http = await fixture()
    const session = new BrowserModeSession()
    try {
      const context = await session.getContext()
      const page = await context.newPage()
      await page.goto(http.url)
      const cdp = await context.newCDPSession(page)
      assert.doesNotMatch((await cdp.send('Browser.getVersion')).userAgent, /Headless/)
      await cdp.detach()
      await page.evaluate(`(async () => {
        document.cookie = 'session=fixture; path=/'
        localStorage.setItem('login', 'local-fixture')
        sessionStorage.setItem('session-login', 'session-fixture')
        await new Promise((resolve, reject) => {
          const request = indexedDB.open('login-state', 1)
          request.onupgradeneeded = () => request.result.createObjectStore('auth')
          request.onerror = () => reject(request.error)
          request.onsuccess = () => {
            const transaction = request.result.transaction('auth', 'readwrite')
            transaction.objectStore('auth').put('indexed-fixture', 'login')
            transaction.oncomplete = () => { request.result.close(); resolve() }
          }
        })
      })()`)
      await page.locator('button').click()
      assert.equal(http.posts(), 1)
      assert.equal(await page.evaluate(() => sessionStorage.getItem('session-login')), 'session-fixture')
      const second = await context.newPage()
      await second.goto(http.url + '/second')
      await page.locator('#name').fill('unsaved input')
      await page.evaluate('window.fixtureHeap = { retained: true }')
      assert.equal(await session.setMode('visible'), true)
      assert.equal(context.browser()?.isConnected(), true)
      const visible = await session.getContext()
      assert.equal(visible, context, 'visibility must not replace the browser context')
      assert.equal(visible.pages()[0], page)
      assert.equal(await page.locator('#name').inputValue(), 'unsaved input')
      assert.equal(await page.evaluate('window.fixtureHeap.retained'), true)
      assert.deepEqual(visible.pages().map(tab => tab.url()), [http.url + '/', http.url + '/second'])
      const target = visible.pages()[0]
      const headedCdp = await visible.newCDPSession(target)
      assert.doesNotMatch((await headedCdp.send('Browser.getVersion')).userAgent, /Headless/)
      await headedCdp.detach()
      assert.equal((await visible.cookies()).find(cookie => cookie.name === 'session')?.value, 'fixture')
      assert.deepEqual(await target.evaluate(() => [localStorage.getItem('login'), sessionStorage.getItem('session-login')]), ['local-fixture', 'session-fixture'])
      assert.equal(await target.evaluate(`new Promise((resolve, reject) => {
        const request = indexedDB.open('login-state', 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const read = request.result.transaction('auth').objectStore('auth').get('login');
          read.onsuccess = () => { request.result.close(); resolve(read.result); };
          read.onerror = () => reject(read.error);
        };
      })`), 'indexed-fixture')
      await target.evaluate(() => sessionStorage.setItem('session-login', 'human-updated'))
      assert.equal(await target.evaluate(() => sessionStorage.getItem('session-login')), 'human-updated')
      assert.equal(await session.setMode('visible'), false)
      assert.equal(await session.setMode('background'), true)
      assert.equal(await (await session.getContext()).pages()[0].evaluate(() => sessionStorage.getItem('session-login')), 'human-updated')
      assert.equal(http.posts(), 1, 'mode switches must not resubmit the original form')
    } finally { await session.dispose(); await http.close() }
    await assert.rejects(session.getContext(), /closed/)
  })

  it('keeps the current browser usable when visibility is cancelled before starting', { timeout: 30_000 }, async () => {
    const session = new BrowserModeSession()
    try {
      const context = await session.getContext()
      const cancellation = new AbortController()
      cancellation.abort()
      await assert.rejects(session.setMode('visible', cancellation.signal))
      assert.equal(await session.getContext(), context)
    } finally { await session.dispose() }
  })

  for (const action of ['cancel', 'dispose'] as const) {
    it(`cleans a native visibility operation on ${action}`, { timeout: 30_000 }, async () => {
      const http = await fixture()
      let enter!: () => void
      let finish!: () => void
      let blocked = false
      const ready = new Promise<void>(resolve => { enter = resolve })
      const session = new BrowserModeSession(() => ({
        setVisible: async () => {
          if (blocked) { enter(); await new Promise<void>(resolve => { finish = resolve }) }
          return true
        }, dispose: async () => undefined,
      }))
      const cancellation = new AbortController()
      try {
        const context = await session.getContext()
        const page = await context.newPage()
        await page.goto(http.url)
        blocked = true
        const changing = session.setMode('visible', cancellation.signal)
        const rejected = assert.rejects(changing)
        await ready
        if (action === 'cancel') cancellation.abort()
        else {
          const disposing = session.dispose()
          finish()
          await disposing
        }
        if (action === 'cancel') finish()
        await rejected
        if (action === 'cancel') {
          assert.equal(await session.getContext(), context)
          assert.match(await page.title(), /Browser modes/)
        } else assert.equal(context.browser()?.isConnected(), false)
      } finally { await session.dispose(); await http.close() }
    })
  }

  it('advertises only allowlisted tools, changes mode through MCP, retains selected tab, and can reopen after browser_close', { timeout: 60_000 }, async t => {
    const http = await fixture()
    const focus = t.mock.method(BrowserModeSession.prototype, 'focusHandoffPage')
    const root = await mkdtemp(join(tmpdir(), 'sep-browser-mode-'))
    let runtime: McpRuntime | undefined
    try {
      const preset = createPlaywrightMcpServer()
      let complete!: (accepted: boolean) => void
      let requested!: () => void
      const handoff = new Promise<void>(resolve => { requested = resolve })
      runtime = await createHostMcpRuntime([preset], root, true, undefined, () => {
        assert.equal(focus.mock.callCount(), 1, 'activate the handoff page before asking the user to continue')
        assert.equal(focus.mock.calls[0].arguments[0].url(), http.url + '/second')
        requested()
        return new Promise<boolean>(resolve => { complete = resolve })
      })
      const call = (name: string, input: Record<string, unknown>) => runtime!.tools.find(tool => tool.name === 'mcp__playwright__' + name)!.execute('test', input, undefined)
      assert.equal(runtime.tools.length, preset.enabledTools!.length + 3)
      assert.equal(runtime.permissions.get(BROWSER_MODE_TOOL), 'confirm-each')
      assert.equal(runtime.tools.some(tool => /browser_(evaluate|run_code|file_upload)/.test(tool.name)), false)
      assert.equal((await call('browser_set_mode', { mode: 'unknown' })).details.isError, true)
      assert.equal((await call('browser_navigate', { url: http.url })).details.isError, false)
      const input = await call('browser_type', { target: '#password', text: 'synthetic-credential' })
      assert.equal(input.details.isError, false)
      assert.equal(JSON.stringify(input).includes('synthetic-credential'), false, 'do not echo generated fill code')
      await call('browser_tabs', { action: 'new', url: http.url + '/second' })
      await call('browser_tabs', { action: 'select', index: 1 })
      let settled = false
      const pending = call('browser_set_mode', { mode: 'visible' }).then(result => { settled = true; return result })
      await Promise.race([handoff, pending.then(result => { assert.fail(result.content[0]?.text) })])
      assert.equal(settled, false, 'human login must keep the task and browser alive')
      let snapshotSettled = false
      const queued = call('browser_snapshot', {}).then(result => { snapshotSettled = true; return result })
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(snapshotSettled, false, 'do not inspect or act while the user has control')
      complete(true)
      const visible = await pending
      assert.equal(visible.details.isError, false, JSON.stringify(visible))
      assert.equal((await queued).details.isError, false)
      assert.match((await call('browser_tabs', { action: 'list' })).content[0].text, /- 1: \(current\)/)
      assert.match((await call('browser_snapshot', {})).content[0].text, /Public query content/)
      assert.match((await call('browser_set_mode', { mode: 'visible', purpose: 'observe' })).content[0].text, /remains visible/)
      assert.equal(focus.mock.callCount(), 1, 'observation does not request handoff activation')
      assert.equal((await call('browser_snapshot', {})).details.isError, false, 'observation allows automated actions to continue')
      assert.equal((await call('browser_set_mode', { mode: 'background' })).details.isError, false)
      assert.equal((await call('browser_close', {})).details.isError, false)
      assert.equal((await call('browser_navigate', { url: http.url })).details.isError, false)
      assert.equal((await call('browser_navigate', { url: 'file:///C:/Windows/win.ini' })).details.isError, true)
      await runtime.dispose()
      await runtime.dispose()
    } finally { await runtime?.dispose(); await http.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('never adds mode switching to explicitly configured hosts or disabled/planner sessions', async () => {
    const runtime = await createHostMcpRuntime([], process.cwd(), false)
    try { assert.deepEqual(runtime.tools, []) }
    finally { await runtime.dispose() }
  })

  it('retains actual pages and selected tabs across rebuilt turns with the same account profile and fresh handoff callbacks', { timeout: 60_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-shared-browser-'))
    const http = await fixture()
    const owner = new SharedBrowserOwner()
    const profile = join(root, 'profiles', 'member')
    let firstApproval = 0
    let secondApproval = 0
    let first: McpRuntime | undefined
    let second: McpRuntime | undefined
    try {
      first = await createHostMcpRuntime([createPlaywrightMcpServer()], root, true, undefined, async () => { firstApproval++; return false }, owner, 'task', profile)
      const firstCall = (name: string, input: Record<string, unknown>) => first!.tools.find(tool => tool.name.endsWith('__' + name))!.execute('first', input, undefined)
      await firstCall('browser_navigate', { url: http.url })
      await firstCall('browser_tabs', { action: 'new', url: http.url + '/employee-shared' })
      await firstCall('browser_tabs', { action: 'select', index: 1 })
      await first.dispose()
      second = await createHostMcpRuntime([createPlaywrightMcpServer()], root, true, undefined, async () => { secondApproval++; return true }, owner, 'task', profile)
      const secondCall = (name: string, input: Record<string, unknown>) => second!.tools.find(tool => tool.name.endsWith('__' + name))!.execute('second', input, undefined)
      await assert.rejects(firstCall('browser_snapshot', {}), /lease/i)
      assert.match((await secondCall('browser_tabs', { action: 'list' })).content[0].text, /- 1: \(current\).*employee-shared/)
      assert.match((await secondCall('browser_snapshot', {})).content[0].text, /Public query content/)
      assert.equal((await secondCall('browser_set_mode', { mode: 'visible' })).details.isError, false)
      assert.equal(firstApproval, 0)
      assert.equal(secondApproval, 1)
      await owner.revoke()
      await assert.rejects(secondCall('browser_snapshot', {}), /lease/i)
    } finally { await first?.dispose(); await second?.dispose(); await owner.dispose(); await http.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('keeps the same page when native hiding is unavailable', { timeout: 30_000 }, async () => {
    const session = new BrowserModeSession(() => ({ setVisible: async visible => visible, dispose: async () => undefined }))
    try {
      const context = await session.getContext()
      const page = await context.newPage()
      assert.equal(session.backgroundHidden, false)
      await session.setMode('visible')
      await session.setMode('background')
      assert.equal(await session.getContext(), context)
      assert.equal(context.pages()[0], page)
      assert.equal(session.backgroundHidden, false)
    } finally { await session.dispose() }
  })

  it('invalidates the persistent startup tab immediately only when it is the last tab', { timeout: 30_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'sep-browser-startup-tab-'))
    const session = new BrowserModeSession(undefined, join(root, 'member'))
    t.after(async () => { await session.dispose(); await rm(root, { recursive: true, force: true }) })
    const context = await session.getContext()
    const initial = context.pages()[0]
    assert.ok(initial)
    const extra = await context.newPage()
    await extra.close()
    assert.equal(await session.getContext(), context)
    await initial.close()
    await assert.rejects(session.getContext(), /open tabs are no longer available/)
  })

  it('starts in the background after explicitly closing a visible browser', { timeout: 30_000 }, async t => {
    const session = new BrowserModeSession(() => ({ setVisible: async () => true, dispose: async () => undefined }))
    t.after(() => session.dispose())
    await session.setMode('visible')
    await session.close()
    await session.getContext()
    assert.equal(session.backgroundHidden, true)
  })

  it('reports loss after the user closes the final window rather than recreating a blank page', { timeout: 30_000 }, async () => {
    const session = new BrowserModeSession()
    try {
      const context = await session.getContext()
      const page = await context.newPage()
      await page.close()
      await assert.rejects(session.getContext(), /open tabs are no longer available/)
      assert.equal(session.unavailable, true)
      await session.close()
      assert.notEqual(await session.getContext(), context)
    } finally { await session.dispose() }
  })

  for (const action of ['deny', 'timeout', 'cancel', 'dispose'] as const) {
    it(`closes a pending manual handoff on ${action} without allowing more browser work`, { timeout: 30_000 }, async () => {
      const root = await mkdtemp(join(tmpdir(), 'sep-browser-handoff-'))
      const http = await fixture()
      const cancellation = new AbortController()
      let requested!: () => void
      const ready = new Promise<void>(resolve => { requested = resolve })
      let complete!: (accepted: boolean) => void
      let requestId = ''
      const approvals = new ToolApprovals({ timeoutMs: 20, onRequest: request => { requestId = request.requestId } })
      const runtime = await createHostMcpRuntime([createPlaywrightMcpServer()], root, true, undefined, () => {
        requested()
        if (action === 'timeout') return approvals.request({ taskId: 'task', runId: 'run', subscriptionId: 'sub', toolName: BROWSER_MODE_TOOL, input: {} })
        return new Promise<boolean>(resolve => { complete = resolve })
      })
      try {
        await runtime.tools.find(tool => tool.name.endsWith('__browser_navigate'))!.execute('navigate', { url: http.url }, undefined)
        const tool = runtime.tools.find(tool => tool.name === BROWSER_MODE_TOOL)!
        const pending = tool.execute('handoff', { mode: 'visible' }, cancellation.signal)
        await ready
        if (action === 'deny') complete(false)
        else if (action === 'cancel') cancellation.abort()
        else if (action === 'dispose') await runtime.dispose()
        assert.equal((await pending).details.isError, true)
        const snapshot = await runtime.tools.find(tool => tool.name.endsWith('__browser_snapshot'))!.execute('after', {}, undefined)
        assert.equal(snapshot.details.isError, true)
        if (action === 'timeout') assert.equal(approvals.respond({ requestId, approved: true }), false, 'expired completion cannot be accepted late')
        else complete(true)
      } finally { approvals.denyAll(); await runtime.dispose(); await http.close(); await rm(root, { recursive: true, force: true }) }
    })
  }

  it('automatically completes generic handoff after a new sign-out control appears without a login prompt', { timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-browser-auto-handoff-'))
    const http = await fixture()
    let requested!: () => void
    const ready = new Promise<void>(resolve => { requested = resolve })
    const outcomes: Array<[boolean, string]> = []
    const approvals = new ToolApprovals({ timeoutMs: 10_000, onRequest: requested,
      onResolved: (_request, approved, reason) => outcomes.push([approved, reason]) })
    const runtime = await createHostMcpRuntime([createPlaywrightMcpServer()], root, true, undefined, detection =>
      approvals.request({ taskId: 'task', runId: 'run', subscriptionId: 'sub', toolName: BROWSER_MODE_TOOL,
        input: { operation: 'manual-handoff', autoDetect: true } }, detection))
    try {
      const navigate = await runtime.tools.find(tool => tool.name.endsWith('__browser_navigate'))!.execute('navigate', { url: `${http.url}/handoff` }, undefined)
      assert.equal(navigate.details.isError, false, navigate.content[0]?.text)
      const pending = runtime.tools.find(tool => tool.name === BROWSER_MODE_TOOL)!.execute('handoff', { mode: 'visible' }, undefined)
      // Surface an early tool failure rather than waiting for a prompt that will not arrive.
      await Promise.race([ready, pending.then(result => { assert.fail(result.content[0]?.text) })])
      http.setHandoffState('blocked')
      await new Promise<void>(resolve => setTimeout(resolve, 1_100))
      assert.deepEqual(outcomes, [])
      http.setHandoffState('complete')
      assert.equal((await pending).details.isError, false)
      assert.deepEqual(outcomes, [[true, 'browser_handoff_detected']])
      const approval = runtime.browserSnapshotApproval!
      const snapshotTool = runtime.tools.find(tool => tool.name.endsWith('__browser_snapshot'))!
      assert.equal(approval.claim('save', { filename: 'page.md' }), false)
      assert.equal(approval.claim('after', {}), true)
      const snapshot = await snapshotTool.execute('after', {}, undefined)
      assert.match(snapshot.content[0]?.text ?? '', /Sign out/)
      assert.equal(approval.claim('queued', {}), true)
      const navigateAway = runtime.tools.find(tool => tool.name.endsWith('__browser_navigate'))!.execute('navigate-away', {
        url: `${http.url.replace('127.0.0.1', 'localhost')}/other`,
      }, undefined)
      const stale = snapshotTool.execute('queued', {}, undefined)
      assert.equal((await navigateAway).details.isError, false)
      assert.match((await stale).content[0]?.text ?? '', /handed-off page changed/)
      assert.equal(approval.claim('outside', {}), false)
    } finally { approvals.denyAll(); await runtime.dispose(); await http.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('requires both the configured destination and the new visible success marker', { timeout: 30_000 }, async () => {
    const http = await fixture()
    let requested!: () => void
    const ready = new Promise<void>(resolve => { requested = resolve })
    const outcomes: boolean[] = []
    const approvals = new ToolApprovals({ timeoutMs: 10_000, onRequest: requested,
      onResolved: (_request, approved) => outcomes.push(approved) })
    const runtime = await createHostMcpRuntime([createPlaywrightMcpServer()], '.', true, undefined, detection =>
      approvals.request({ taskId: 'task', runId: 'run', subscriptionId: 'sub', toolName: BROWSER_MODE_TOOL,
        input: { operation: 'manual-handoff', autoDetect: true } }, detection))
    try {
      const navigate = await runtime.tools.find(tool => tool.name.endsWith('__browser_navigate'))!.execute('navigate', { url: `${http.url}/handoff-configured` }, undefined)
      assert.equal(navigate.details.isError, false, navigate.content[0]?.text)
      const pending = runtime.tools.find(tool => tool.name === BROWSER_MODE_TOOL)!.execute('handoff', {
        mode: 'visible', completion: { url: `${http.url}/verified`, text: 'Verification complete' },
      }, undefined)
      await Promise.race([ready, pending.then(result => { assert.fail(result.content[0]?.text) })])
      for (const state of ['configured-wrong-path', 'configured-url-only']) {
        http.setHandoffState(state)
        await new Promise<void>(resolve => setTimeout(resolve, 1_100))
        assert.deepEqual(outcomes, [])
      }
      http.setHandoffState('configured-complete')
      const result = await pending
      assert.equal(result.details.isError, false)
      assert.doesNotMatch(result.content[0].text, /Login was confirmed/)
      assert.deepEqual(outcomes, [true])
    } finally { approvals.denyAll(); await runtime.dispose(); await http.close() }
  })

  it('uses only fresh Bilibili status responses from the handed-off main frame, without refetching', { timeout: 30_000 }, async () => {
    const session = new BrowserModeSession()
    const verification = new AbortController()
    let observer: Awaited<ReturnType<typeof prepareHandoffDetection>> | undefined
    let detection: Promise<void> | undefined
    try {
      const context = await session.getContext()
      let statusRequests = 0
      const statusUrl = 'https://api.bilibili.com/x/web-interface/nav'
      await context.route('**/*', route => {
        const url = new URL(route.request().url())
        if (url.pathname === '/x/web-interface/nav') {
          statusRequests++
          const state = url.searchParams.get('state')
          return route.fulfill({ json: { code: state === 'error' ? -101 : 0, data: { isLogin: state !== 'guest' } },
            headers: { 'access-control-allow-origin': '*', 'cache-control': 'no-store' } })
        }
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: url.pathname === '/login'
          ? '<input type="password">' : '<div class="header-avatar-wrap"><a class="header-entry-mini" href="//space.bilibili.com/1">Account</a></div><iframe src="/login"></iframe>' })
      })
      const page = await context.newPage()
      await page.goto('https://passport.bilibili.com/login')
      const requestStatus = (url: string) => page.evaluate(async url => { await (await fetch(url)).json() }, url)
      await requestStatus(statusUrl)
      observer = await prepareHandoffDetection(page, undefined)
      detection = observer.waitForCompletion(verification.signal)
      void detection.catch(() => undefined)
      await page.goto('https://www.bilibili.com/')
      await requestStatus(`${statusUrl}?state=guest`)
      await requestStatus(`${statusUrl}?state=error`)
      await requestStatus(statusUrl.replace('api.bilibili.com', 'api.bilibili.com.example.test'))
      await page.frames()[1].evaluate(async url => { await (await fetch(url)).json() }, statusUrl)
      const other = await context.newPage()
      await other.goto('https://www.bilibili.com/login')
      await other.evaluate(async url => { await (await fetch(url)).json() }, statusUrl)
      await other.close()
      assert.equal(observer.evidence, undefined)
      assert.equal(statusRequests, 6)
      await requestStatus(statusUrl)
      await detection
      await page.close()
      assert.equal(observer.evidence, 'site-login', 'closing the page cannot erase verified login')
      assert.equal(statusRequests, 7, 'only requests initiated by the test page were sent')
    } finally { observer?.dispose(); verification.abort(); await detection?.catch(() => undefined); await session.dispose() }
  })

  for (const timing of ['open', 'closed-before-response', 'closed-after-confirmation'] as const) {
    it(`settles the Bilibili handoff and approval when ${timing}`, { timeout: 30_000 }, async t => {
      const statusUrl = 'https://api.bilibili.com/x/web-interface/nav'
      const getContext = BrowserModeSession.prototype.getContext
      const setMode = BrowserModeSession.prototype.setMode
      const configured = new WeakSet<Awaited<ReturnType<typeof getContext>>>()
      let page: Awaited<ReturnType<typeof getContext>>['pages'] extends () => Array<infer P> ? P : never
      let requested!: (id: string) => void
      const ready = new Promise<string>(resolve => { requested = resolve })
      let statusRequested!: () => void
      const statusStarted = new Promise<void>(resolve => { statusRequested = resolve })
      let releaseStatus!: () => void
      const statusReleased = new Promise<void>(resolve => { releaseStatus = resolve })
      let statusSent!: () => void
      const statusFinished = new Promise<void>(resolve => { statusSent = resolve })
      let statusRequests = 0
      const outcomes: Array<[boolean, string]> = []
      const approvals = new ToolApprovals({ timeoutMs: 10_000, onRequest: request => requested(request.requestId),
        onResolved: (_request, approved, reason) => outcomes.push([approved, reason]) })
      t.mock.method(BrowserModeSession.prototype, 'getContext', async function (this: BrowserModeSession) {
        const context = await getContext.call(this)
        if (!configured.has(context)) {
          await context.route('**/*', async route => {
            if (route.request().url() !== statusUrl) return route.fulfill({ contentType: 'text/html', body: '<title>Bilibili fixture</title>' })
            statusRequests++
            try {
              statusRequested()
              await statusReleased
              await route.fulfill({ json: { code: 0, data: { isLogin: true } }, headers: { 'access-control-allow-origin': '*' } })
            } catch (error) {
              if (timing !== 'closed-before-response') throw error
            } finally { statusSent() }
          })
          configured.add(context)
        }
        return context
      })
      t.mock.method(BrowserModeSession.prototype, 'setMode', async function (this: BrowserModeSession, ...args: Parameters<typeof setMode>) {
        if (args[0] === 'visible') page = (await getContext.call(this)).pages()[0]
        if (args[0] === 'background' && timing === 'closed-after-confirmation') await page.close()
        return setMode.apply(this, args)
      })
      const runtime = await createHostMcpRuntime([createPlaywrightMcpServer()], tmpdir(), true, undefined, detection =>
        approvals.request({ taskId: 'task', runId: 'run', subscriptionId: 'sub', toolName: BROWSER_MODE_TOOL,
          input: { operation: 'manual-handoff', autoDetect: true } }, detection))
      try {
        const call = (name: string, input: Record<string, unknown>) => runtime.tools.find(tool => tool.name === `mcp__playwright__${name}`)!.execute(name, input, undefined)
        const navigate = await call('browser_navigate', { url: 'https://www.bilibili.com/' })
        assert.equal(navigate.details.isError, false, navigate.content[0]?.text)
        const pending = call('browser_set_mode', { mode: 'visible' })
        const requestId = await Promise.race([ready, pending.then(result => { assert.fail(result.content[0]?.text) })])
        await page!.evaluate(url => { void fetch(url).catch(() => undefined) }, statusUrl)
        await statusStarted
        if (timing === 'closed-before-response') await page!.close()
        releaseStatus()
        const result = await pending
        await statusFinished
        assert.equal(approvals.getPending(requestId), undefined)
        assert.equal(statusRequests, 1, 'the tool did not send any additional login status request')
        assert.equal(result.details.browserSessionClosed, timing === 'open' ? undefined : true)
        assert.equal(result.details.isError, timing === 'closed-before-response', result.content[0]?.text)
        if (timing === 'closed-before-response') {
          assert.match(result.content[0].text, /Login status could not be confirmed/)
          assert.deepEqual(outcomes, [[false, 'browser_handoff_cancelled']])
        } else {
          assert.match(result.content[0].text, /Login was confirmed/)
          assert.deepEqual(outcomes, [[true, 'browser_handoff_detected']])
        }
        if (timing !== 'open') {
          assert.match(result.content[0].text, /page was closed and cannot be used to continue/)
          assert.equal(runtime.browserSnapshotApproval!.claim('after-close', {}), false)
        }
      } finally { releaseStatus(); approvals.denyAll(); await runtime.dispose() }
    })
  }

  it('stops before any retry when the full search-limit message appears during login handoff', { timeout: 30_000 }, async () => {
    const http = await fixture()
    let runtime: McpRuntime | undefined
    try {
      runtime = await createHostMcpRuntime([createPlaywrightMcpServer()], tmpdir(), true, undefined, async detection => {
        assert.ok(detection)
        http.setHandoffState('complete-throttled')
        assert.ok(detection.waitForCompletion)
        await detection.waitForCompletion(detection.signal)
        return true
      })
      const call = (name: string, input: Record<string, unknown>) => runtime!.tools.find(tool => tool.name === `mcp__playwright__${name}`)!.execute(name, input, undefined)
      assert.equal((await call('browser_navigate', { url: `${http.url}/handoff` })).details.isError, false)
      const handoff = call('browser_set_mode', { mode: 'visible', purpose: 'handoff' })
      const retry = call('browser_navigate', { url: `${http.url}/retry` })
      for (const result of await Promise.all([handoff, retry])) {
        assert.equal(result.details.isError, true)
        assert.deepEqual(result.details.browserRateLimit, { origin: http.url, trigger: 'page-message' })
      }
      assert.equal(http.visits('/retry'), 0)
      assert.equal((await call('browser_close', {})).details.isError, false)
    } finally { await runtime?.dispose(); await http.close() }
  })
})
