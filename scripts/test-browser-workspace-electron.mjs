import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import { _electron } from 'playwright-core'

const scratch = await realpath(tmpdir())
const fixture = await realpath(await mkdtemp(join(scratch, 'csep-browser-workspace-')))
assert.equal(dirname(fixture), scratch)
const server = createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8')
  if (request.url === '/app') return response.end('<!doctype html><div id="root"></div>')
  if (request.url === '/check-session') return response.end(`<main></main><script>
    document.querySelector('main').textContent = document.cookie.includes('fixture=ok') && localStorage.ready === 'yes'
      ? 'authenticated fixture' : 'anonymous fixture'
  </script>`)
  if (request.url === '/limited') return response.writeHead(429).end('Too many requests')
  if (request.url === '/next' || request.url === '/next?ref=canonical') return response.end('<title>Next page</title><h1>Second page</h1>')
  if (request.url === '/qr') return response.end('<main>扫码登录</main>')
  if (request.url === '/cross-site') return response.writeHead(302, { Location: 'https://example.org/elsewhere' }).end()
  if (request.url === '/canonical') return response.writeHead(302, { Location: '/next?ref=canonical' }).end()
  if (request.url === '/data') return response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"sample":42}')
  if (request.url === '/download') {
    response.setHeader('Content-Type', 'text/plain; charset=utf-8')
    response.setHeader('Content-Disposition', 'attachment; filename="fixture.txt"')
    return response.end('fixture download')
  }
  response.end(`<title>Browser fixture</title><h1>First page</h1>
    <input aria-label="Name"><input aria-label="Password" type="password" value="fixture-private-value">
    <input aria-label="Code" autocomplete="one-time-code"><input aria-label="Upload" type="file">
    <input aria-label="Card" autocomplete="cc-number">
    <button onclick="document.querySelector('p').textContent = 'Confirmed ' + document.querySelector('input').value">Confirm</button>
    <p>Ready</p><a target="_blank" href="/next">New page</a>
    <button onclick="document.querySelector('p').textContent='wrong'">Next</button>
    <button onclick="document.querySelector('p').textContent='Page 2'">Next</button>
    <select aria-label="City"><option>A</option><option>B</option></select>
    <canvas width="80" height="40"></canvas><a href="/download">Download</a>
    <span class="tab-item" onclick="document.querySelector('#active').hidden=false">报名记录</span><div role="menuitem">活动中</div>
    <span id="active" role="tab" hidden onclick="document.querySelector('#report').textContent='已打开'">报名详情</span><strong id="report"></strong>
    <span onclick="const link = document.createElement('a'); link.download = 'orders.csv';
      link.href = window.URL.createObjectURL(new Blob(['order,amount'], {type:'text/csv'})); link.click()">导出 CSV</span>
    <div>订单甲 <b>甲****01</b><button title="查看完整信息" onclick="this.previousElementSibling.textContent='wrong'">查看</button></div>
    <div>订单乙 <b>乙****02</b><i class="icon-eye" style="display:inline-block;width:24px;height:24px"></i></div>
    <div><span id="period">2026-11-01 至 2026-11-30</span> <button onclick="window.open('/download', '_blank')">下载账单</button></div>
    <div>2026-12-19 至 2026-12-19 <button onclick="window.open('/next', '_blank')">下载账单</button></div>
    <script>
      let views = 0
      document.querySelector('.icon-eye').addEventListener('click', function () {
        views++
        setTimeout(() => { this.previousElementSibling.textContent = '乙测试02 次数' + views }, 350)
      })
    </script>
    <script>const chart = document.querySelector('canvas').getContext('2d')
      chart.fillStyle = '#00cc00'
      chart.fillRect(0, 0, 80, 40)</script>`)
})
const source = (contents, loader = 'ts') => ({ resolveDir: process.cwd(), contents, loader })
const main = join(fixture, 'main.cjs')
let electron
try {
  await mkdir(join(fixture, 'profile'))
  await mkdir(join(fixture, 'downloads'))
  await mkdir(join(fixture, 'outputs', '成果', 'chat'), { recursive: true })
  await Promise.all([
    build({
      stdin: source(`
        import { app, BrowserWindow, webContents } from 'electron'
        import { join } from 'node:path'
        import { z } from 'zod'
        import { BrowserWorkspace } from './electron/bootstrap/browser-workspace'
        import { prepareScheduledWebsite } from './electron/runtime/scheduled-website-login'
        import { RendererBridge } from './electron/bootstrap/renderer-bridge'
        import { createRendererDocument } from './electron/common/renderer-document'
        import { registerRoutes, route } from './electron/controller/router'
        import { browserWorkspaceRoutes, browserWorkspaceListeners } from './electron/controller/routes/browser-workspace'
        import { systemListeners } from './electron/controller/routes/system'
        import { BrowserWorkspaceService } from './electron/service/browser-workspace-service'
        import { ToolApprovals } from './electron/runtime/run-approvals'
        import { INVOKE_CHANNELS, SEND_CHANNELS } from './electron/controller/channels'
        import { createEmbeddedBrowserRuntime } from './electron/pi/sdk/pi-browser-workspace'
        import { openWorkspaceMcp } from './electron/pi/sdk/pi-workspace-mcp'
        import { SharedBrowserOwner } from './electron/pi/sdk/pi-browser-owner'
        import { conversationQueueInputSchema } from './src/shared/conversation-queue'
        import { attachmentImportTargetSchema } from './src/shared/attachment-contracts'
        const owner = { memberId: 'a', enterpriseId: 'company' }
        const fixtureOrigin = process.env.CSEP_BROWSER_TEST_URL
        const rendererDocument = createRendererDocument('file:///test/renderer/index.html', fixtureOrigin + '/app')
        const bridge = new RendererBridge()
        const host = new BrowserWorkspace(() => bridge.currentWindow(), id => bridge.browserWorkspaceChanged(id), fixtureOrigin)
        const service = new BrowserWorkspaceService(host, () => owner, {
          get: async id => ({ id, ownerId: owner.memberId, ownerEnterpriseId: owner.enterpriseId,
            workType: { state: 'resolved', kind: id === 'flow' ? 'flow' : 'conversation' } })
        }, () => 0, async id => id === 'fixture')
        app.setPath('userData', join(__dirname, 'profile'))
        app.setPath('downloads', join(__dirname, 'downloads'))
        app.whenReady().then(async () => {
          const ui = new BrowserWindow({ width: 1080, height: 760, webPreferences: {
            preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false,
          } })
          ui.on('restore', () => host.refresh())
          bridge.attach(ui, rendererDocument)
          let approvalCount = 0
          const approvals = new ToolApprovals({ onRequest: request => { approvalCount++; bridge.approvalRequest(request) } })
          const backend = { peekTaskRuntime: () => ({ pendingApproval: id => approvals.getPending(id), respondToApproval: response => approvals.respond(response) }) }
          const approve = systemListeners.find(listener => listener.channel === SEND_CHANNELS.TOOL_APPROVAL_RESPONSE)
          const chatId = z.enum(['chat', 'other'])
          const fixtureRoutes = [
            route(INVOKE_CHANNELS.CONVERSATION_QUEUE, conversationQueueInputSchema, () =>
              ({ success: true, queue: { paused: false, items: [], failed: null } })),
            route(INVOKE_CHANNELS.ATTACHMENT_BEGIN, z.object({ target: attachmentImportTargetSchema }), (_ctx, { target }) =>
              ({ success: true, data: { schemaVersion: 1, sessionId: 'fixture', owner, target, status: 'open',
                createdAt: 1, expiresAt: Date.now() + 60_000, attachments: [], revision: 0 } })),
            route(INVOKE_CHANNELS.TASK_LIST_RUNS, chatId, () => ({ success: true, runs: [] })),
            route(INVOKE_CHANNELS.MEDIA_GET_TASK, z.union([chatId, z.object({ taskId: chatId })]), () =>
              ({ success: true, data: { capabilities: null, assets: [], selectedReferenceIds: [], jobs: [], archived: false } })),
            route(INVOKE_CHANNELS.VIDEO_GET_TASK, chatId, () =>
              ({ success: true, data: { mock: true, jobs: [], runtime: {
                protocolVersion: 3, executionMode: 'mock', executionAvailable: false, defaultProfileId: null, tools: [], profiles: [],
              } } })),
          ]
          registerRoutes({ window: () => ui, rendererDocument, browserWorkspace: service, backend },
            { routes: [...browserWorkspaceRoutes, ...fixtureRoutes], listeners: [...browserWorkspaceListeners, approve] })
          const browserOwner = new SharedBrowserOwner()
          let failAfterType = false
          const runtime = await browserOwner.acquire('chat', async () => createEmbeddedBrowserRuntime(host.agent(owner, 'chat'), detection => approvals.request({
            taskId: 'chat', runId: 'test', subscriptionId: 'test', toolName: 'mcp__playwright__browser_set_mode',
            input: { operation: 'manual-handoff', embedded: true },
          }, detection), { path: join(__dirname, 'outputs'), taskId: 'chat' }, async (page, signal) => {
            const mcp = await openWorkspaceMcp(page, signal)
            return { ...mcp, async call(action, input) {
              const result = await mcp.call(action, input)
              if (action === 'type' && failAfterType) {
                failAfterType = false
                throw new Error('Lost input acknowledgement')
              }
              return result
            } }
          }))
          const other = createEmbeddedBrowserRuntime(host.agent(owner, 'other'))
          let call = 0
          const nativeView = () => ui.contentView.children.find(view => view.webContents && view.webContents !== ui.webContents
            && view.getBounds().x + view.getBounds().width > 0)
          const toolName = name => 'mcp__playwright__browser_' + name
          const prepare = (name, id, input, browser = runtime) => {
            const decision = browser.prepareBrowserCall(toolName(name), id, input, { vision: true, allowExtract: true })
            if (decision?.kind === 'confirm') throw new Error('Unexpected browser approval request')
            return decision?.kind
          }
          globalThis.browserTest = {
            beginTurn() { this.finishTurn = host.beginConversationTurn(owner, 'chat') },
            async openAgentTab() {
              const browser = host.agent(owner, 'chat')
              const operation = await browser.beginOperation(new AbortController().signal)
              try {
                const tab = browser.open()
                if (!browser.state().reveal) browser.reveal(false)
                await webContents.fromId(tab.id).loadURL(fixtureOrigin)
              } finally { operation.finish() }
            },
            closeAgentTab() {
              const browser = host.agent(owner, 'chat')
              browser.close(browser.current().id)
            },
            completeTurn(handoff = false) {
              const browser = host.agent(owner, 'chat')
              if (handoff) browser.reveal(true)
              this.finishTurn()
              return browser.state()
            },
            async confirmWebsite() {
              const browser = host.agent(owner, 'chat')
              const result = await prepareScheduledWebsite(browser, [], async () => ({ approved: browser.state().handoff, reason: 'user_response' }), new AbortController().signal)
              if (result) return result
              const op = await browser.beginOperation(new AbortController().signal)
              try {
                const page = browser.current()
                return { tab: browser.state().tabs.find(t => t.id === page.id), auth: await page.inspect({ action: 'authentication' }),
                  status: page.status, error: browser.navigationError(page.url) }
              } finally { op.finish() }
            },
            async scheduled(base) {
              const chat = host.agent(owner, 'chat')
              await nativeView().webContents.executeJavaScript("document.cookie='fixture=ok'; localStorage.ready='yes'")
              const test = async (member, sources, run) => {
                const background = host.scheduledAgent(member, run, sources)
                const blocked = []
                const worker = createEmbeddedBrowserRuntime(background, undefined, undefined, undefined, {
                  recordBlocked: async (_, reason) => blocked.push(reason)
                })
                try {
                  const navigate = async url => {
                    const id = String(++call)
                    const input = { url }
                    if (prepare('navigate', id, input, worker) !== 'allow') throw new Error('navigation denied')
                    return (await worker.tools.find(t => t.name === toolName('navigate')).execute(id, input)).content[0].text
                  }
                  const result = await navigate(base + '/check-session')
                  background.reveal(true)
                  if (host.backgroundWindow?.isVisible() !== false || background.state().handoff ||
                    worker.tools.some(t => t.name === toolName('set_mode')) ||
                    chat.current()?.id === background.current()?.id) throw new Error('scheduled view isolation')
                  if (sources.length && !background.navigationError('https://other.example/')) throw new Error('origin not restricted')
                  await navigate(base + '/qr')
                  return { result, blocked }
                } finally { await worker.dispose() }
              }
              ui.hide()
              try {
                const shared = await test(owner, [base], 'shared')
                const anonymous = await test(owner, [], 'anonymous')
                const separate = await test({ ...owner, memberId: 'b' }, [base], 'separate')
                return { shared, anonymous, separate, released: !host.backgroundWindow }
              } finally { ui.show(); host.refresh() }
            },
            tabState: () => host.agent(owner, 'chat').state().tabs.find(t => t.id === host.agent(owner, 'chat').current()?.id),
            async download(target, approved) {
              const name = toolName('download')
              const id = String(++call)
              const input = { target, filename: 'fixture.txt' }
              const output = { publish: async (filename, bytes) => {
                if (filename !== input.filename || !approved) throw new Error('Invalid publication')
                return { saved: Buffer.from(bytes).toString() }
              } }
              const admission = runtime.prepareBrowserCall(name, id, input, { vision: false, output })
              if (admission?.kind !== 'confirm') throw new Error('Download approval missing')
              admission.settle(approved)
              return runtime.tools.find(tool => tool.name === name).execute(id, input)
            },
            failNextType: () => { failAfterType = true },
            async restoreView() {
              const view = nativeView()
              ui.contentView.removeChildView(view)
              host.refresh()
              if (nativeView() !== view) throw new Error('View failed to reattach')
              await new Promise(resolve => { ui.once('minimize', resolve); ui.minimize() })
              await new Promise(resolve => { ui.once('restore', resolve); ui.restore() })
            },
            async visual() {
              const contents = nativeView().webContents
              await contents.executeJavaScript("document.querySelectorAll('input:not(:first-of-type)').forEach(el => el.hidden = true)")
              const result = await this.run('extract', { container: 'canvas', fields: [{ key: 'text', kind: 'text' }] })
              if (!result.browserImage) throw new Error(result.content[0].text)
              const points = await contents.executeJavaScript(\`['input', 'canvas'].map(selector => {
                const r = document.querySelector(selector).getBoundingClientRect()
                return [(r.x + r.width / 2) / innerWidth, (r.y + r.height / 2) / innerHeight]
              })\`)
              await contents.executeJavaScript("document.querySelectorAll('input').forEach(el => el.hidden = false)")
              const image = require('electron').nativeImage.createFromBuffer(Buffer.from(result.browserImage.data, 'base64'))
              const { width, height } = image.getSize()
              const pixels = image.toBitmap()
              let greens = 0
              for (let i = 0; i < pixels.length; i += 4) {
                if (pixels[i] < 25 && pixels[i + 1] > 180 && pixels[i + 2] < 25) greens++
              }
              if (greens < 1000) throw new Error(JSON.stringify({ points, width, height, greens }))
              return points.map(([x, y]) => {
                const offset = (Math.floor(y * height) * width + Math.floor(x * width)) * 4
                return Array.from(pixels.subarray(offset, offset + 3))
              })
            },
            approvalCount: () => approvalCount,
            run: (name, input = {}, authorize = true, taskId = 'chat') => {
              const browser = taskId === 'other' ? other : runtime
              const id = String(++call)
              if (authorize) prepare(name, id, input, browser)
              return browser.tools.find(tool => tool.name === toolName(name)).execute(id, input)
            },
            claim: (name, input) => prepare(name, String(call + 1), input),
            attached: () => !!nativeView(),
            visibleTitle: () => nativeView()?.webContents.getTitle(),
            mountedCount: () => ui.contentView.children.filter(view => view.webContents && view.webContents !== ui.webContents).length,
            nativeWidth: () => nativeView()?.getBounds().width,
            pageZoom: () => nativeView()?.webContents.getZoomFactor(),
            idleStamp: () => [...host.workspaces.values()].find(work => work.taskId === 'chat')?.idle?._idleStart,
            input: kind => {
              const contents = nativeView().webContents
              ui.focus()
              contents.focus()
              contents.sendInputEvent(kind === 'mouse'
                ? { type: 'mouseDown', x: 5, y: 5, button: 'left', clickCount: 1 }
                : { type: 'keyDown', keyCode: 'Escape' })
            },
            follow: url => nativeView()?.webContents.executeJavaScript('location.href = ' + JSON.stringify(url)),
            security: () => {
              const contents = nativeView()?.webContents
              const { sandbox, contextIsolation, nodeIntegration, webSecurity, preload } = contents?.getLastWebPreferences() ?? {}
              return { sandbox, contextIsolation, nodeIntegration, webSecurity, preload: !!preload,
                webRTC: contents?.getWebRTCIPHandlingPolicy() }
            },
            isolated: () => host.agent({ ...owner, memberId: 'b' }, 'chat').state(),
            clear: () => host.clear(),
          }
          ui.loadURL(rendererDocument.url)
          ui.on('close', () => host.clear())
        })
      `), bundle: true, platform: 'node', format: 'cjs', external: ['electron', '@playwright/mcp'], outfile: main,
      define: { 'import.meta.url': JSON.stringify(import.meta.url) },
    }),
    build({ entryPoints: ['electron/preload.ts'], bundle: true, platform: 'node', format: 'cjs',
      external: ['electron'], outfile: join(fixture, 'preload.cjs') }),
  ])
  const renderer = await build({
    stdin: source(`
      import { createRoot } from 'react-dom/client'
      import { useEffect, useState } from 'react'
      import { BrowserHandoffs, BrowserWorkspacePanel, useBrowserWorkspace } from './src/components/enterprise/BrowserWorkspace'
      import { FeedbackProvider } from './src/components/feedback/FeedbackProvider'
      import { WorkDetailPage } from './src/pages/enterprise/WorkDetailPage'
      const work = {
        id: 'chat', title: '测试对话', goal: '读取测试网页', kind: 'conversation',
        workType: { state: 'resolved', kind: 'conversation' }, status: 'completed', progress: 100,
        currentEmployeeId: 'test', currentEmployeeName: '测试助手', isActive: false,
        createdAt: 1, startedAt: 1, completedAt: 2, updatedAt: 2,
        steps: [], deliverables: [], timeline: [], messages: [], activities: [], participants: [],
        sharedContext: { goal: '读取测试网页', confirmedInputs: [], previousResults: [], userNotes: [] },
      }
      const workspace = { works: [work, { ...work, id: 'other', title: '新对话' }], employees: [], myEmployees: [], busy: false, canGoBack: false, attachmentScopeKey: 'fixture' }
      function LoginFixture() {
        const taskId = 'schedule-login-fixture'
        const browser = useBrowserWorkspace(taskId)
        return <div className="ent-sch-main-pane ent-sch-detail-pane" style={{ height: '100vh' }}>
          {browser.open ? <div className="ent-sch-detail ent-sch-login">
            <BrowserWorkspacePanel taskId={taskId} browser={browser} fullWidth obscured={false}
              onClosed={() => browser.command({ action: 'releaseLogin' })} />
          </div> : <button onClick={() => {
            browser.toggle()
            void browser.command({ action: 'openLogin', url: location.origin + '/next' })
          }}>准备网站登录</button>}
        </div>
      }
      function Fixture() {
        const [workId, setWorkId] = useState(work.id)
        window.showLoginFixture = show => setWorkId(show ? 'login' : 'chat')
        const [request, setRequest] = useState(null)
        useEffect(() => window.electronAPI.onToolApprovalRequest(setRequest), [])
        if (workId === 'login') return <LoginFixture />
        return <BrowserHandoffs.Provider value={{ requests: request ? [request] : [], resolve: (requestId, approved) => {
          window.electronAPI.sendToolApprovalResponse({ requestId, approved })
          setRequest(null)
        } }}><FeedbackProvider><main className="ent-shell ent-work-shell"><div className="ent-shell-main">
          <header className="ent-top">元机AI</header>
          <div className="ent-scroll ent-scroll-work"><div className="ent-work-hub">
            <aside className="ent-work-list" aria-label="工作列表">
              {workspace.works.map(item => <button key={item.id} onClick={() => setWorkId(item.id)}>{item.title}</button>)}
            </aside>
            <div className="ent-work-main"><WorkDetailPage workspace={workspace} workId={workId} /></div>
          </div></div>
        </div></main></FeedbackProvider></BrowserHandoffs.Provider>
      }
      createRoot(document.getElementById('root')).render(<Fixture />)
    `, 'tsx'),
    bundle: true, platform: 'browser', write: false, format: 'iife', jsx: 'automatic',
    loader: { '.css': 'empty', '.ico': 'dataurl', '.png': 'dataurl', '.svg': 'dataurl' },
    // CAD, PDF and speech workers are outside this fixture.
    logOverride: { 'empty-import-meta': 'silent' },
    plugins: [{
      name: 'stub-unused-worker-assets',
      setup(builder) {
        builder.onResolve({ filter: /(?:capture-worklet\.js|pdf\.worker\.min\.mjs)\?url$/ }, args =>
          ({ path: args.path, namespace: 'fixture-worker' }))
        builder.onLoad({ filter: /.*/, namespace: 'fixture-worker' }, () =>
          ({ contents: 'export default "data:text/javascript,"' }))
      },
    }],
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const base = `http://127.0.0.1:${server.address().port}`
  const env = { ...process.env, CSEP_BROWSER_TEST_URL: base }
  delete env.ELECTRON_RUN_AS_NODE
  electron = await _electron.launch({ args: [main], env, chromiumSandbox: true })
  const app = await electron.firstWindow()
  app.setDefaultTimeout(10_000)
  app.on('pageerror', error => process.stderr.write(`${error.stack ?? error.message}\n`))
  await app.waitForURL(`${base}/app`)
  for (const css of ['src/index.css', 'src/styles/enterprise.css', 'src/styles/work-hub.css',
    'src/styles/browser-workspace.css', 'src/styles/work-detail.css', 'src/styles/scheduled-tasks.css']) {
    await app.addStyleTag({ path: css })
  }
  await app.addScriptTag({ content: renderer.outputFiles[0].text })
  const tool = (name, input, authorize = true, taskId = 'chat') => electron.evaluate(
    (_electron, args) => globalThis.browserTest.run(...args), [name, input, authorize, taskId],
  )
  const attached = () => electron.evaluate(() => globalThis.browserTest.attached())
  const waitAttached = async expected => {
    for (let i = 0; i < 100; i++) {
      if (await attached() === expected) return
      await delay(50)
    }
    console.log('Attachment state', await electron.evaluate(() => globalThis.browserTest.tabState()))
    assert.equal(await attached(), expected, JSON.stringify(await app.evaluate(() => ({
      visible: globalThis.document.visibilityState, viewport: globalThis.document.querySelector('.ent-browser-viewport')?.getBoundingClientRect(),
      modals: [...globalThis.document.querySelectorAll('[aria-modal=true],dialog[open]')].filter(d => d.checkVisibility()).map(d => d.className),
      corners: Array.from(globalThis.document.querySelectorAll('.ent-browser-viewport'), el => {
        const { left, top, right, bottom } = el.getBoundingClientRect()
        return [Math.ceil(left), Math.floor(right) - 1].flatMap(x => [Math.ceil(top), Math.floor(bottom) - 1]
          .map(y => globalThis.document.elementFromPoint(x, y)?.className))
      }),
    }))))
  }
  await app.evaluate(() => globalThis.window.showLoginFixture(true))
  for (const [width, height] of [[1080, 760], [680, 460]]) {
    await electron.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), [width, height])
    await app.getByRole('button', { name: '准备网站登录' }).click()
    await app.getByRole('button', { name: 'Next page', exact: true }).waitFor()
    await waitAttached(true)
    const viewport = await app.locator('.ent-sch-login .ent-browser-viewport').boundingBox()
    assert.ok(viewport?.height > 100, JSON.stringify(viewport))
    await app.getByRole('button', { name: '收起浏览器' }).click()
    await waitAttached(false)
    await app.waitForFunction(async () => {
      const response = await globalThis.window.electronAPI.browserWorkspaceCommand({ taskId: 'schedule-login-fixture', command: { action: 'state' } })
      return response.success && response.data.tabs.length === 0
    })
  }
  await app.evaluate(() => globalThis.window.showLoginFixture(false))
  await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1080, 760))
  process.stdout.write('PASS: login viewport and release at both sizes\n')
  const page = () => electron.evaluate(async ({ webContents }) => {
    const page = webContents.getAllWebContents().find(contents => contents.getTitle() === 'Browser fixture')
    if (!page) return null
    return page.executeJavaScript(`({ text: document.querySelector('p').textContent, preload: !!window.electronAPI, node: typeof require })`)
  })
  const panel = app.getByRole('complementary', { name: '浏览器工作区' })
  const pointer = () => electron.evaluate(async ({ webContents }) => {
    const contents = webContents.fromId(globalThis.browserTest.tabState().id)
    return contents.executeJavaScriptInIsolatedWorld(1001, [{ code: `(() => {
      const cue = globalThis.__csepPointer
      if (!cue?.node.isConnected) return null
      const matrix = new DOMMatrix(cue.canvas.style.transform)
      const x = matrix.e + 22, y = matrix.f + 22
      const target = document.elementFromPoint(x, y)
      const rect = target.getBoundingClientRect()
      return { target: target.getAttribute('aria-label') || target.innerText,
        centered: Math.abs(rect.left + rect.width / 2 - x) < 2 && Math.abs(rect.top + rect.height / 2 - y) < 2,
        click: cue.ring.getAnimations().length > 0 || matchMedia('(prefers-reduced-motion: reduce)').matches,
        pixel: [...cue.canvas.getContext('2d').getImageData(54, 58, 1, 1).data] }
    })()` }])
  })
  const toggle = app.getByRole('button', { name: '浏览器工作区' })
  const chat = app.locator('.ent-wk-detail-main')
  const composer = app.locator('.ent-ask-input')
  const detail = app.locator('.ent-wk-detail')
  const header = app.locator('.ent-wk-head')
  const workList = app.getByRole('complementary', { name: '工作列表' })
  await toggle.waitFor().catch(async error => {
    process.stderr.write(`${JSON.stringify(await app.locator('[role="dialog"], dialog[open]').allTextContents())}\n`)
    throw error
  })
  await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].maximize())
  await app.evaluate(() => globalThis.document.documentElement.setAttribute('data-window-expanded', ''))
  await composer.fill('保留这条聊天草稿')
  const closedLayout = { chat: await chat.boundingBox(), composer: await composer.boundingBox(),
    header: await header.boundingBox(), workList: await workList.boundingBox() }
  assert.deepEqual(closedLayout.chat, await detail.boundingBox(), 'a closed workspace consumes no chat space')
  for (const closeEarly of [false, true]) {
    await electron.evaluate(() => globalThis.browserTest.beginTurn())
    await electron.evaluate(() => globalThis.browserTest.openAgentTab())
    await panel.waitFor()
    await waitAttached(true)
    if (closeEarly) await electron.evaluate(() => globalThis.browserTest.closeAgentTab())
    const finished = await electron.evaluate(() => globalThis.browserTest.completeTurn())
    assert.equal(finished.tabs.length, 0)
    await panel.waitFor({ state: 'hidden' })
    await waitAttached(false)
  }
  await toggle.click()
  await panel.getByRole('textbox', { name: '网页地址' }).fill(base)
  await panel.getByRole('textbox', { name: '网页地址' }).press('Enter')
  await panel.getByRole('button', { name: 'Browser fixture', exact: true }).waitFor()
  assert.deepEqual(await page(), { text: 'Ready', preload: false, node: 'undefined' })
  await waitAttached(true)
  await electron.evaluate(() => globalThis.browserTest.beginTurn())
  await electron.evaluate(() => globalThis.browserTest.openAgentTab())
  const retained = await electron.evaluate(() => globalThis.browserTest.completeTurn())
  assert.equal(retained.tabs.length, 1, 'manual tab survives a completed browser turn')
  await waitAttached(true)
  process.stdout.write('PASS: completed turns close AI tabs and preserve manual tabs\n')
  assert.deepEqual(await electron.evaluate(() => globalThis.browserTest.security()), {
    sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, preload: false,
    webRTC: 'disable_non_proxied_udp',
  })
  const divider = app.getByRole('separator', { name: '调整浏览器宽度' })
  const initialWidth = (await panel.boundingBox()).width
  assert.ok((await chat.boundingBox()).width < closedLayout.chat.width, 'the browser uses a separate right column')
  assert.deepEqual(await header.boundingBox(), closedLayout.header)
  assert.deepEqual(await workList.boundingBox(), closedLayout.workList)
  const dividerBox = await divider.boundingBox()
  const x = dividerBox.x + dividerBox.width / 2
  const y = dividerBox.y + dividerBox.height / 2
  await app.mouse.move(x, y)
  await app.mouse.down()
  await app.mouse.move(x - 120, y, { steps: 12 })
  await app.mouse.up()
  const draggedWidth = (await panel.boundingBox()).width
  assert.ok(draggedWidth >= initialWidth + 110, 'drag widens the right pane')
  await divider.press('ArrowRight')
  const adjustedWidth = (await panel.boundingBox()).width
  assert.ok(Math.abs(draggedWidth - adjustedWidth - 20) < 2, 'arrow keys adjust the available split')
  const nativeWidth = () => electron.evaluate(() => globalThis.browserTest.nativeWidth())
  for (let i = 0; i < 20 && Math.abs((await nativeWidth()) - adjustedWidth) > 2; i++) await delay(50)
  assert.ok(Math.abs((await nativeWidth()) - adjustedWidth) <= 2, 'the live webpage tracks the pane width')
  await panel.getByRole('button', { name: '展开浏览器' }).click()
  await divider.waitFor({ state: 'hidden' })
  await chat.waitFor({ state: 'hidden' })
  assert.deepEqual(await panel.boundingBox(), await detail.boundingBox(), 'expansion fills the work detail only')
  assert.deepEqual(await workList.boundingBox(), closedLayout.workList)
  await panel.getByRole('button', { name: '恢复并排' }).click()
  await divider.waitFor()
  await chat.waitFor()
  assert.equal(await composer.inputValue(), '保留这条聊天草稿')
  assert.ok(Math.abs((await panel.boundingBox()).width - adjustedWidth) < 2, 'restoring split keeps the chosen width')

  await panel.getByRole('button', { name: '缩小网页' }).click()
  const zoomReset = panel.getByRole('button', { name: '网页缩放 90%，恢复 100%' })
  await zoomReset.waitFor()
  assert.ok(Math.abs((await electron.evaluate(() => globalThis.browserTest.pageZoom())) - 0.9) < 0.01)
  assert.ok(Math.abs((await panel.boundingBox()).width - adjustedWidth) < 2, 'page zoom leaves the chat split in place')
  const readStart = performance.now()
  assert.equal(await pointer(), null, 'manual browsing starts without a pointer')
  await electron.evaluate(() => globalThis.browserTest.beginTurn())
  const snapshot = await tool('snapshot')
  assert.ok(await pointer(), 'AI pointer appears with the first read before any clicks')
  console.log('Fixture snapshot ms', Math.round(performance.now() - readStart))
  assert.equal(snapshot.details.isError, false, snapshot.content[0].text)
  assert.doesNotMatch(snapshot.content[0].text, /fixture-private-value/)
  const { controls } = JSON.parse(snapshot.content[0].text)
  for (const label of ['Password', 'Code', 'Upload', 'Card']) {
    assert.equal(controls.some(control => control.label === label), false, 'sensitive fields are excluded')
  }
  const name = controls.find(control => control.label === 'Name').ref
  assert.ok(controls.some(c => c.label === '报名记录'))
  assert.ok(controls.some(c => c.label === '活动中'))
  const button = controls.find(control => control.label === 'Confirm').ref
  const waiting = tool('wait_for', { time: 10 })
  await panel.locator('.ent-browser-run-status').getByRole('status').filter({ hasText: 'AI 正在操作' }).waitFor()
  await panel.getByRole('button', { name: '暂停并接管' }).click()
  assert.equal((await waiting).details.isError, true, 'taking over aborts the active browser call')
  await panel.getByRole('button', { name: '继续 AI' }).waitFor()
  assert.equal(await pointer(), null, 'manual takeover hides the pointer')
  assert.equal((await tool('snapshot')).details.notExecuted, true, 'AI cannot continue while paused')
  assert.equal((await page()).text, 'Ready')
  await panel.getByRole('button', { name: '继续 AI' }).click()
  await panel.getByRole('button', { name: '暂停并接管' }).waitFor()
  assert.ok(await pointer(), 'resume restores the pointer before the next call')
  assert.equal((await tool('snapshot')).details.isError, false)
  const screenshot = await tool('take_screenshot')
  assert.equal(screenshot.details.isError, false, screenshot.content[0].text)
  assert.equal(screenshot.browserImage, undefined)
  const protectedView = await tool('visual_snapshot')
  const downloadTarget = controls.find(control => control.label === 'Download').ref
  const download = approved => electron.evaluate((_electron, args) => globalThis.browserTest.download(...args), [downloadTarget, approved])
  assert.equal((await download(false)).details.notExecuted, true)
  const downloaded = await download(true)
  assert.equal(JSON.parse(downloaded.content[0].text).saved, 'fixture download', downloaded.content[0].text)
  const bills = controls.filter(control => control.label === '下载账单')
  assert.equal(bills.length, 2)
  const bill = bills.find(c => c.downloadRowDates?.join(',') === '2026-11-01,2026-11-30').ref
  const billDownload = approved => electron.evaluate((_electron, args) => globalThis.browserTest.download(...args), [bill, approved])
  assert.equal((await billDownload(false)).details.notExecuted, true)
  const changePeriod = value => electron.evaluate(({ webContents }, date) =>
    webContents.fromId(globalThis.browserTest.tabState().id).executeJavaScript('document.querySelector("#period").textContent = ' + JSON.stringify(date)), value)
  await changePeriod('2026-12-19 至 2026-12-19')
  assert.equal((await billDownload(true)).details.notExecuted, true, 'stale bill period blocks a reused button')
  await changePeriod('2026-11-01 至 2026-11-30')
  const billResult = await billDownload(true)
  assert.equal(JSON.parse(billResult.content[0].text).saved, 'fixture download', billResult.content[0].text)
  assert.equal((await readdir(join(fixture, 'downloads'))).length, 0, 'no duplicate native download')
  assert.equal(JSON.parse((await tool('tabs', { action: 'list' })).content[0].text).length, 1)
  const nativeBill = await tool('click', { target: bill })
  assert.equal(nativeBill.details.isError, false, nativeBill.content[0].text)
  await panel.getByRole('status').filter({ hasText: 'fixture.txt' }).waitFor({ timeout: 5000 })
  const nativeFile = (await readdir(join(fixture, 'downloads'))).find(name => name.endsWith('-fixture.txt'))
  assert.equal(await readFile(join(fixture, 'downloads', nativeFile), 'utf8'), 'fixture download')
  assert.equal(JSON.parse((await tool('tabs', { action: 'list' })).content[0].text).length, 1)
  console.log('PASS: popup bill, approval, native download and opener restoration')
  const htmlTarget = controls.find(control => control.label === 'New page').ref
  const html = await electron.evaluate((_electron, target) => globalThis.browserTest.download(target, true), htmlTarget)
  assert.match(html.content[0].text, /未取得可保存的文件/)
  assert.equal(protectedView.details.isError, true)
  assert.equal(protectedView.browserImage, undefined)
  assert.match(protectedView.content[0].text, /未附图/)
  await electron.evaluate(() => globalThis.browserTest.restoreView())
  await waitAttached(true)
  assert.equal((await page()).text, 'Ready')
  const [mask] = await electron.evaluate(() => globalThis.browserTest.visual())
  assert.ok(mask.length === 3 && mask.every(value => Math.abs(value - 48) < 10), 'input masked: ' + mask)
  assert.equal((await tool('click', { target: button }, false)).details.notExecuted, true)
  assert.equal((await page()).text, 'Ready', 'a call without authorization does not interact with the page')
  const nextButtons = controls.filter(control => control.label === 'Next')
  assert.equal(nextButtons.length, 2)
  const second = nextButtons.sort((a, b) => Number(a.ref.slice(1)) - Number(b.ref.slice(1)))[1]
  const clickStart = performance.now()
  const nextReceipt = await tool('click', { target: second.ref })
  console.log('Fixture click with inline snapshot ms', Math.round(performance.now() - clickStart))
  assert.equal(nextReceipt.details.isError, false)
  const cue = await pointer()
  assert.equal(cue?.target, 'Next', JSON.stringify(cue))
  assert.ok(cue.centered && cue.click, JSON.stringify(cue))
  assert.deepEqual(cue.pixel, [24, 100, 220, 255])
  const pointerPixels = await electron.evaluate(async ({ webContents }) => {
    const contents = webContents.fromId(globalThis.browserTest.tabState().id)
    const [left, top] = await contents.executeJavaScript(`(() => {
      const rect = document.querySelectorAll('button')[2].getBoundingClientRect()
      return [(rect.x + rect.width / 2) / innerWidth, (rect.y + rect.height / 2) / innerHeight]
    })()`)
    const image = await contents.capturePage()
    const { width, height } = image.getSize()
    const pixels = image.toBitmap()
    let blue = 0
    for (let y = 0; y < 32; y++) for (let x = 0; x < 36; x++) {
      const offset = ((Math.floor(top * height) + y) * width + Math.floor(left * width) + x) * 4
      if (pixels[offset] > 180 && pixels[offset + 1] < 145 && pixels[offset + 2] < 75) blue++
    }
    return blue
  })
  assert.ok(pointerPixels > 35, 'visible pointer near button, blue pixels=' + pointerPixels)
  assert.equal((await tool('take_screenshot')).details.isError, false)
  assert.ok(await pointer(), 'capture restores the AI cursor')
  const afterClick = JSON.parse(nextReceipt.content[0].text).observed
  assert.match(afterClick.text, /Page 2/)
  assert.ok(afterClick.controls.some(control => control.label === '导出 CSV'))
  assert.equal((await page()).text, 'Page 2')
  const reveal = afterClick.controls.find(c => c.maskedContext?.includes('订单乙'))
  assert.equal(reveal.label, '查看完整信息')
  const revealed = await tool('click', { target: reveal.ref })
  const details = JSON.parse(revealed.content[0].text).observed
  assert.match(details.detailText, /乙测试02 次数1/)
  assert.ok(details.controls.some(c => c.maskedContext?.includes('甲****01')))
  assert.ok(!details.controls.some(c => c.maskedContext?.includes('订单乙')))
  const oldTarget = details.controls.find(c => c.maskedContext?.includes('订单甲'))
  await electron.evaluate(({ webContents }) => webContents.fromId(globalThis.browserTest.tabState().id)
    .executeJavaScript('document.querySelector("b").textContent = "丙****03"'))
  assert.equal((await tool('click', { target: oldTarget.ref })).details.notExecuted, true, 'reused row rejected')
  const exportButton = details.controls.find(c => c.label === '导出 CSV')
  const exported = await tool('click', { target: exportButton.ref })
  assert.equal(exported.details.isError, false, exported.content[0].text)
  await panel.getByRole('status').filter({ hasText: 'orders.csv' }).waitFor({ timeout: 5000 })
  const csv = (await readdir(join(fixture, 'downloads'))).find(name => name.endsWith('-orders.csv'))
  assert.equal(await readFile(join(fixture, 'downloads', csv), 'utf8'), 'order,amount')
  assert.equal((await tool('wait_for', { text: 'Page 2' })).details.isError, false)
  const extracted = await tool('extract', { container: 'body', item: 'p', fields: [{ key: 'page', kind: 'text' }] })
  assert.equal(extracted.details.browserTiming.reuses, 1)
  assert.deepEqual(JSON.parse(extracted.content[0].text).rows, [{ page: 'Page 2' }])
  const steps = [{ label: '报名记录' }, { label: '报名详情' }]
  const protectedSequence = await tool('click_sequence', { steps })
  assert.equal(protectedSequence.details.isError, true)
  assert.match(JSON.stringify(protectedSequence.content), /登录或验证/)
  await electron.evaluate(({ webContents }) => webContents.fromId(globalThis.browserTest.tabState().id)
    .executeJavaScript("document.querySelectorAll('input:not(:first-of-type)').forEach(el => el.hidden = true)"))
  const seq = await tool('click_sequence', { steps })
  assert.equal(seq.details.isError, false, JSON.stringify(seq.content))
  assert.equal(JSON.parse(seq.content[0].text).completedSteps, 2)
  const fixtureScript = code => electron.evaluate(({ webContents }, script) =>
    webContents.fromId(globalThis.browserTest.tabState().id).executeJavaScript(script), code)
  await fixtureScript(`(() => {
    const picker = document.createElement('section')
    picker.id = 'dates'
    picker.innerHTML = '<input readonly placeholder="开始日期-结束日期"><div class="calendar" hidden><button data-date="2026-01-01">1</button><button data-date="2026-02-01">1</button></div><input placeholder="请选择时间"><input placeholder="请选择时间">'
    document.body.append(picker)
    picker.firstChild.onclick = () => setTimeout(() => picker.querySelector('div').hidden = false, 300)
    picker.querySelector('button').onclick = () => picker.dataset.day = 'January'
  })()`)
  const dateControls = JSON.parse((await tool('snapshot')).content[0].text).controls
  const range = dateControls.find(c => c.label === '开始日期-结束日期')
  assert.equal(range.readOnly, true)
  const blocked = await tool('fill_form', { fields: [{ target: name, type: 'textbox', value: 'must not be written' },
    { target: range.ref, type: 'textbox', value: '2026-01-01' }] })
  assert.equal(blocked.details.notExecuted, true)
  assert.match(blocked.content[0].text, /只读/)
  assert.notEqual(await fixtureScript('document.querySelector("input").value'), 'must not be written')
  const dates = await tool('click_sequence', { steps: [{ label: range.label }, { label: '2026-01-01' },
    { label: '请选择时间', occurrence: 1, value: '2026-01-01' }, { label: '请选择时间', occurrence: 2, value: '2026-01-31' }] })
  assert.equal(dates.details.isError, false, dates.content[0].text)
  assert.equal(JSON.parse(dates.content[0].text).completedSteps, 4)
  assert.deepEqual(await fixtureScript('[document.querySelector("#dates").dataset.day, ...Array.from(document.querySelectorAll("#dates input"), el => el.value)]'),
    ['January', '', '2026-01-01', '2026-01-31'])
  await fixtureScript(`(() => {
    const filter = document.createElement('button')
    filter.textContent = '筛选'
    filter.onclick = () => setTimeout(() => document.querySelector('#dates').innerText = '筛选完成 14 条', 350)
    document.querySelector('#dates').append(filter)
  })()`)
  await tool('snapshot')
  const filtered = await tool('click_sequence', { steps: [{ label: '筛选' }], waitForText: '筛选完成', resultContainer: '#dates' })
  assert.equal(filtered.details.isError, false, filtered.content[0].text)
  assert.equal(filtered.details.browserTiming.reuses, 1)
  assert.deepEqual(JSON.parse(filtered.content[0].text).region.rows, [{ text: '筛选完成 14 条' }])
  assert.equal(JSON.parse(filtered.content[0].text).observed, undefined)
  await fixtureScript('document.querySelector("#dates").remove()')
  await tool('snapshot')
  const queries = ['p', '#report'].map(container => ({ container, fields: [{ key: 'data', kind: 'text' }] }))
  const batch = await tool('extract_batch', { queries })
  assert.deepEqual(JSON.parse(batch.content[0].text).results.map(r => r.rows[0].data), ['Page 2', '已打开'])
  const denied = await tool('click_sequence', { steps: [{ label: '导出 CSV' }, { label: '报名详情' }] })
  assert.equal(denied.details.notExecuted, true)
  assert.equal((await readdir(join(fixture, 'downloads'))).length, 2)
  await electron.evaluate(({ webContents }) => webContents.fromId(globalThis.browserTest.tabState().id)
    .executeJavaScript("document.querySelectorAll('input').forEach(el => el.hidden = false)"))
  assert.equal(JSON.parse((await tool('scroll', { container: 'body' })).content[0].text).found, true)
  assert.equal((await tool('select_option', { target: controls.find(c => c.label === 'City').ref, values: ['B'] })).details.isError, false)
  assert.equal((await tool('fill_form', { fields: [{ target: name, type: 'textbox', name: 'Name', value: 'Test' }] })).details.isError, false)
  assert.equal((await pointer())?.target, 'Name')
  await delay(1200)
  assert.equal((await pointer())?.target, 'Name', 'pointer stays during model thinking')
  await electron.evaluate(() => globalThis.browserTest.completeTurn())
  assert.equal(await pointer(), null, 'turn completion removes pointer on manual tab')
  await electron.evaluate(() => globalThis.browserTest.failNextType())
  const uncertain = await tool('type', { target: name, text: 'Yuanji' })
  assert.equal(uncertain.details.executionUncertain, true)
  assert.equal(uncertain.details.browserWorkspaceRetained, true)
  const recovered = JSON.parse(uncertain.content[0].text).observed.controls
  assert.ok(recovered.some(c => c.label === 'Confirm'))
  assert.equal(await panel.getByRole('button', { name: '已核对，继续 AI' }).count(), 0)
  assert.equal((await tool('click', { target: button })).details.notExecuted, true)
  assert.equal((await tool('click', { target: recovered.find(c => c.label === 'Confirm').ref })).details.isError, false)
  assert.equal((await page()).text, 'Confirmed Yuanji', 'AI input changes the page presented to the user')
  assert.equal(await electron.evaluate(() => globalThis.browserTest.approvalCount()), 0, 'browser tools never request modal approval')
  await zoomReset.click()
  await panel.getByRole('button', { name: '网页缩放 100%，恢复 100%' }).waitFor()
  const newPage = recovered.find(control => control.label === 'New page').ref
  assert.equal((await tool('click', { target: newPage })).details.isError, false)
  await panel.getByRole('button', { name: 'Next page', exact: true }).waitFor()
  assert.equal(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1,
    'popup links open as tabs in the same application window')
  await panel.getByRole('button', { name: '关闭标签页 Next page' }).click()
  await panel.getByRole('button', { name: 'Browser fixture', exact: true }).waitFor()

  await app.getByRole('button', { name: '查看产出结果' }).click()
  await app.getByRole('dialog').waitFor()
  await waitAttached(false)
  await app.keyboard.press('Escape')
  await app.locator('dialog.ent-wk-inspector[open]').waitFor({ state: 'detached', timeout: 5000 })
  await waitAttached(true)

  assert.equal(await electron.evaluate((_electron, target) => globalThis.browserTest.claim('click', { target }), button), 'allow')
  await panel.getByRole('button', { name: '新建标签页' }).click()
  assert.equal((await tool('click', { target: button }, false)).details.notExecuted, true, 'a changed tab invalidates a prepared call')
  const firstNavigation = await tool('navigate', { url: base + '/next' })
  assert.equal(firstNavigation.details.isError, false, firstNavigation.content[0].text)
  assert.deepEqual((await electron.evaluate(() => globalThis.browserTest.isolated())).tabs, [])
  await panel.getByRole('button', { name: '关闭标签页 Next page' }).click()
  assert.equal((await page()).text, 'Confirmed Yuanji')
  const unsupported = await app.evaluate(() => globalThis.window.electronAPI.browserWorkspaceCommand({ taskId: 'flow', command: { action: 'state' } }))
  assert.equal(unsupported.success, false)

  await panel.getByRole('button', { name: '收起浏览器' }).click()
  await panel.waitFor({ state: 'hidden' })
  await waitAttached(false)
  assert.deepEqual({ chat: await chat.boundingBox(), composer: await composer.boundingBox(),
    header: await header.boundingBox(), workList: await workList.boundingBox() }, closedLayout)
  assert.equal(await composer.inputValue(), '保留这条聊天草稿')
  await toggle.click()
  const address = panel.getByRole('textbox', { name: '网页地址' })
  await address.fill('http://127.0.0.1:1/rejected')
  await address.press('Enter')
  await panel.getByRole('alert').waitFor()
  assert.equal(await address.inputValue(), 'http://127.0.0.1:1/rejected', 'rejected navigation preserves the typed URL')
  assert.equal((await page()).text, 'Confirmed Yuanji')
  await address.press('Escape')
  await waitAttached(true)
  const idleStamp = () => electron.evaluate(() => globalThis.browserTest.idleStamp())
  let previousActivity = await idleStamp()
  for (const kind of ['key', 'mouse']) {
    await delay(1100)
    await electron.evaluate((_electron, kind) => globalThis.browserTest.input(kind), kind)
    for (let attempt = 0; attempt < 20 && await idleStamp() <= previousActivity; attempt++) await delay(25)
    assert.ok(await idleStamp() > previousActivity, kind + ' interaction renews the idle deadline')
    previousActivity = await idleStamp()
  }
  await electron.evaluate((_electron, url) => globalThis.browserTest.follow(url), 'http://127.0.0.1:1/rejected')
  await panel.getByRole('status').filter({ hasText: '导航已拦截' }).waitFor()
  assert.equal((await page()).text, 'Confirmed Yuanji', 'a blocked link leaves the existing page usable')
  await electron.evaluate((_electron, url) => globalThis.browserTest.follow(url), base + '/download')
  await panel.getByRole('status').filter({ hasText: '已保存到下载目录' }).waitFor()
  const file = (await readdir(join(fixture, 'downloads'))).find(name => name.endsWith('-fixture.txt'))
  assert.match(file, /-fixture\.txt$/)
  assert.equal(await readFile(join(fixture, 'downloads', file), 'utf8'), 'fixture download')
  const running = panel.locator('.ent-browser-run-status').getByText('AI 正在操作此网页')
  const closing = tool('wait_for', { time: 1 })
  await running.waitFor()
  await panel.getByRole('button', { name: '收起浏览器' }).click()
  await waitAttached(false)
  assert.equal((await closing).details.isError, false, 'collapsing does not abort the active call')
  const hidden = await tool('snapshot')
  assert.equal(hidden.details.isError, false, hidden.content[0].text)
  assert.match(hidden.content[0].text, /Confirmed Yuanji/)
  assert.equal(await panel.isVisible(), false, 'ordinary calls respect a collapsed panel')
  assert.equal(await electron.evaluate(() => globalThis.browserTest.mountedCount()), 0)
  await toggle.click()
  await waitAttached(true)
  const switching = tool('wait_for', { time: 1 })
  await running.waitFor()
  await workList.getByText('新对话').click()
  await waitAttached(false)
  const nextChat = await tool('navigate', { url: base + '/next' }, true, 'other')
  assert.equal(nextChat.details.isError, false, nextChat.content[0].text)
  await panel.getByRole('button', { name: 'Next page', exact: true }).waitFor()
  assert.equal((await switching).details.isError, false, 'switching conversations keeps the original operation alive')
  await composer.fill('新对话草稿')
  const background = await tool('snapshot')
  assert.equal(background.details.isError, false, background.content[0].text)
  const backgroundControls = JSON.parse(background.content[0].text).controls
  const ref = label => backgroundControls.find(control => control.label === label).ref
  const typed = await tool('type', { target: ref('Name'), text: 'Background' })
  assert.equal(typed.details.isError, false, typed.content[0].text)
  const clicked = await tool('click', { target: ref('Confirm') })
  assert.equal(await pointer(), null, 'background actions do not draw a cursor')
  assert.equal(clicked.details.isError, false, clicked.content[0].text)
  assert.equal((await page()).text, 'Confirmed Background')
  assert.equal(await composer.evaluate(input => input === input.ownerDocument.activeElement), true)
  assert.equal(await composer.inputValue(), '新对话草稿')
  assert.equal(await electron.evaluate(() => globalThis.browserTest.mountedCount()), 1)
  assert.equal(await electron.evaluate(() => globalThis.browserTest.visibleTitle()), 'Next page')
  await workList.getByText('测试对话').click()
  await header.getByText('测试对话').waitFor()
  if (!await panel.isVisible()) await toggle.click()
  await waitAttached(true)
  assert.equal((await page()).text, 'Confirmed Background')
  const concealed = await tool('set_mode', { mode: 'background' })
  assert.equal(JSON.parse(concealed.content[0].text).mode, 'background')
  await waitAttached(false)
  const handoff = tool('set_mode', { mode: 'visible' })
  await panel.waitFor()
  assert.ok(Math.abs((await panel.boundingBox()).width - adjustedWidth) < 2, 'the saved split survives hiding and reopening')
  await panel.getByRole('button', { name: '已完成，继续' }).click()
  assert.equal((await handoff).details.isError, false)
  assert.equal((await page()).text, 'Confirmed Background', 'handoff preserves the live DOM')
  const runs = await electron.evaluate((_, url) => globalThis.browserTest.scheduled(url), base)
  assert.match(runs.shared.result, /authenticated fixture/)
  assert.deepEqual(runs.shared.blocked, ['website-authentication-required'])
  assert.match(runs.anonymous.result, /anonymous fixture/)
  assert.match(runs.separate.result, /anonymous fixture/)
  assert.equal(runs.released, true)
  const redirect = await tool('navigate', { url: `${base}/cross-site` })
  assert.equal(redirect.details.isError, true)
  assert.match(redirect.content[0].text, /跨站跳转到 https:\/\/example\.org 已拦截/)
  assert.doesNotMatch(redirect.content[0].text, /elsewhere/)
  await tool('navigate', { url: base + '/next' })
  const data = await tool('navigate', { url: base + '/data' })
  assert.equal(data.details.isError, true, data.content[0].text)
  assert.equal(data.details.browserWorkspaceRetained, undefined, data.content[0].text)
  assert.match(data.content[0].text, /原始数据/)
  const restored = await electron.evaluate(() => globalThis.browserTest.tabState())
  assert.equal(restored.error, null)
  assert.equal(restored.title, 'Next page')
  const canonical = await tool('navigate', { url: base + '/canonical' })
  assert.equal(canonical.details.isError, false)
  const confirmation = await electron.evaluate(() => globalThis.browserTest.confirmWebsite())
  assert.deepEqual(confirmation, { verifiedWebsite: base + '/next?ref=canonical' }, JSON.stringify(confirmation))
  assert.equal(JSON.parse(canonical.content[0].text).source, 'untrusted-web-page')
  assert.ok(await idleStamp() > previousActivity, 'navigation renews the idle deadline')
  const limited = await tool('navigate', { url: `${base}/limited` })
  assert.equal(limited.details.browserRateLimit?.trigger, 'http-429')
  assert.equal((await tool('navigate', { url: `${base}/next` })).details.browserRateLimit?.trigger, 'http-429')
  await electron.evaluate(() => globalThis.browserTest.beginTurn())
  await electron.evaluate(() => globalThis.browserTest.openAgentTab())
  const beforeHandoff = await electron.evaluate(() => globalThis.browserTest.tabState())
  const held = await electron.evaluate(() => globalThis.browserTest.completeTurn(true))
  assert.ok(held.handoff && held.tabs.some(tab => tab.id === beforeHandoff.id), 'a handoff retains the active page')
  await electron.evaluate(() => globalThis.browserTest.clear())
  await panel.getByRole('button', { name: 'Browser fixture', exact: true }).waitFor({ state: 'hidden' })
  await waitAttached(false)
  process.stdout.write('PASS: browser tools, collapse, background input, conversation switching, pause, takeover, sensitive fields, sandbox, network guard, pane resizing, handoff and account isolation\n')
} finally {
  try { await electron?.close() } finally {
    if (server.listening) {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
    await rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
