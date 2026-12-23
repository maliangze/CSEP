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
  if (request.url === '/orders') return response.end(`<main></main><script>
    const area = document.querySelector('main')
    const show = page => {
      const start = (page - 1) * 20
      area.innerHTML = '<table><tr><th>编号</th></tr>' +
        Array.from({length:20},(_,i)=>'<tr style="height:52px"><td>'+(start+i+1)+'</td></tr>').join('') +
        '</table><div>第 '+(start+1)+'-'+(start+20)+' 条，共 220 条<div>' +
        Array.from({length:11},(_,i)=>'<button>'+(i+1)+'</button>').join('')+'</div></div>'
    }
    area.onclick = event => {
      if (event.target.localName !== 'button') return
      const page = Number(event.target.innerText)
      area.innerHTML = '<div>加载中...</div>'
      setTimeout(()=>show(page),140)
    }
    show(1)
    const cover = document.createElement('div')
    cover.style.cssText = 'position:fixed;inset:0;background:white'
    document.body.append(cover)
    addEventListener('scroll',()=>setTimeout(()=>cover.remove(),250),{once:true})
  </script>`)
  if (request.url === '/check-session') return response.end(`<main></main><a href="/download">下载文件</a>
    <button onclick="location.href='/download'">导出账单</button><button>立即付款</button><button>删除订单</button><script>
    document.querySelector('main').textContent = document.cookie.includes('fixture=ok') && localStorage.ready === 'yes'
      ? 'authenticated fixture' : 'anonymous fixture'
  </script>`)
  if (request.url === '/limited') return response.writeHead(429).end('Too many requests')
  if (request.url === '/next' || request.url === '/next?ref=canonical') return response.end('<title>Next page</title><h1>Second page</h1>')
  if (request.url === '/qr') return response.end('<main>扫码登录</main>')
  if (request.url === '/auth-error') return response.end('<main>登录异常，请返回后重试</main>')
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
          const ui = new BrowserWindow({ width: 1080, height: 760, show: false, skipTaskbar: true, webPreferences: {
            preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false,
          } })
          let allowingMinimize = false
          ui.on('show', () => host.refresh())
          ui.on('restore', () => host.refresh())
          ui.on('resize', () => host.refresh())
          ui.on('minimize', () => {
            if (allowingMinimize || ui.isDestroyed()) return
            console.warn('[test-harness] unexpected window minimize detected; restoring inactive')
            setImmediate(() => {
              if (!allowingMinimize && !ui.isDestroyed() && ui.isMinimized()) {
                ui.showInactive()
                host.refresh()
              }
            })
          })
          ui.showInactive()
          bridge.attach(ui, rendererDocument)
          let approvalCount = 0
          const approvals = new ToolApprovals({
            onRequest: request => { approvalCount++; bridge.approvalRequest(request) },
            onResolved: request => bridge.taskEvent({ type: 'approval_resolved', data: { requestId: request.requestId } }),
          })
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
            input: { operation: 'manual-handoff', embedded: true, autoDetect: !!detection?.waitForCompletion },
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
          const tableInputs = new Map()
          const prepare = (name, id, input, browser = runtime) => {
            const decision = browser.prepareBrowserCall(toolName(name), id, input, { vision: true, allowExtract: true, canDownload: true, tableInputs })
            if (decision?.kind === 'confirm') throw new Error('Unexpected browser approval request')
            return decision?.kind
          }
          globalThis.browserTest = {
            async collectOrders(base) {
              const background = host.scheduledAgent(owner, 'orders', [base])
              let submissions = 0
              const worker = createEmbeddedBrowserRuntime(background, undefined, undefined, undefined, {
                submit: async (_tool, _operation, _signal, invoke) => { submissions++; return invoke() },
              })
              const invoke = async (name, input) => {
                const id = String(++call)
                if (prepare(name, id, input, worker) !== 'allow') throw new Error('Unexpected tool denial: ' + name)
                return worker.tools.find(t => t.name === toolName(name)).execute(id, input)
              }
              try {
                await invoke('navigate', { url: base + '/orders' })
                const result = await invoke('collect_table', { expectedRows: 220, keyColumn: 1 })
                const data = JSON.parse(result.content[0].text)
                const rows = data.inputs && JSON.parse(tableInputs.get(data.inputs[0].path).toString()).rows
                return { data, rows, submissions, timing: result.details.browserTiming }
              } finally { await worker.dispose() }
            },
            async manualLogin(base) {
              const browser = host.scheduledAgent(owner, 'manual', [base], true)
              try {
                const signal = AbortSignal.timeout(20000)
                const op = await browser.beginOperation(signal)
                const page = browser.open()
                const target = base + '/manual'
                await page.navigate(target, signal, async () => webContents.fromId(page.id).loadURL(target))
                op.finish()
                return await browser.waitForLogin(signal)
              } finally { browser.release() }
            },
            tableRows(path) { return JSON.parse(tableInputs.get(path).toString()).rows },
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
            closeAllChatTabs() {
              const browser = host.agent(owner, 'chat')
              browser.finishHandoff()
              for (const tab of browser.state().tabs) browser.close(tab.id)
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
              const view = nativeView()
              if (!view) throw new Error('No nativeView before scheduled: ' + JSON.stringify(this.attachDiagnostics()))
              await view.webContents.executeJavaScript("document.cookie='fixture=ok'; localStorage.ready='yes'")
              const test = async (member, sources, run) => {
                const background = host.scheduledAgent(member, run, sources)
                const blocked = []
                const worker = createEmbeddedBrowserRuntime(background, undefined, undefined, undefined, {
                  submit: async (_tool, _operation, _signal, invoke) => invoke(),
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
                  if (run === 'shared') {
                    const controls = JSON.parse(result).controls
                    const target = label => controls.find(c => c.label === label).ref
                    const output = { plannedFilenames: ['bill.txt'], publish: async (filename, bytes) => {
                      if (filename !== 'bill.txt' || Buffer.from(bytes).toString() !== 'fixture download') throw new Error('Wrong download')
                      return { path: 'reports/bill.txt', registered: true }
                    } }
                    for (const label of ['立即付款','删除订单','下载文件','导出账单']) {
                      const blocked = ['立即付款','删除订单'].includes(label)
                      const name = toolName(blocked ? 'click' : 'download')
                      const input = { target: target(label), ...(blocked ? {} : { filename: 'bill.txt' }) }
                      const id = String(++call)
                      if (!blocked && worker.prepareBrowserCall(name, id+'bad', { ...input, filename: 'other.txt' }, { vision:false, output }).kind !== 'blocked') throw new Error('Unplanned file allowed')
                      if (worker.prepareBrowserCall(name, id, input, { vision:false, output }).kind !== 'allow') throw new Error('Scheduled approval unexpected')
                      const receipt = await worker.tools.find(t=>t.name===name).execute(id,input)
                      if (blocked ? !receipt.details.notExecuted : JSON.parse(receipt.content[0].text).path !== 'reports/bill.txt') throw new Error(label+receipt.content[0].text)
                    }
                  }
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
              } finally { ui.showInactive(); host.refresh() }
            },
            tabState: () => host.agent(owner, 'chat').state().tabs.find(t => t.id === host.agent(owner, 'chat').current()?.id),
            attachDiagnostics: () => ({
              presented: host.presented,
              activeViewport: service.activeViewport && { taskId: service.activeViewport.taskId, token: service.activeViewport.token },
              contentSize: ui.getContentSize(),
              visible: ui.isVisible(),
              minimized: ui.isMinimized(),
              children: ui.contentView.children.map(v => ({ hasWc: !!v.webContents, isUi: v.webContents === ui.webContents, bounds: v.getBounds() })),
              chatTab: host.agent(owner, 'chat').state(),
            }),
            async download(target, writable) {
              const name = toolName('download')
              const id = String(++call)
              const input = { target, filename: 'fixture.txt' }
              const output = { publish: async (filename, bytes) => {
                if (filename !== input.filename || !writable) throw new Error('Invalid publication')
                return { saved: Buffer.from(bytes).toString() }
              } }
              const admission = runtime.prepareBrowserCall(name, id, input, { vision: false, output: writable ? output : undefined })
              if (admission?.kind !== (writable ? 'allow' : 'blocked')) throw new Error('Unexpected download admission')
              return runtime.tools.find(tool => tool.name === name).execute(id, input)
            },
            failNextType: () => { failAfterType = true },
            async restoreView() {
              const view = nativeView()
              ui.contentView.removeChildView(view)
              host.refresh()
              if (nativeView() !== view) throw new Error('View failed to reattach')
              allowingMinimize = true
              try {
                await new Promise(resolve => { ui.once('minimize', resolve); ui.minimize() })
                await new Promise(resolve => { ui.once('restore', resolve); ui.restore() })
              } finally { allowingMinimize = false }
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
      import { BrowserHandoffs, BrowserWorkspacePanel, ScheduledLoginHost, useBrowserWorkspace } from './src/components/enterprise/BrowserWorkspace'
      import { FeedbackProvider } from './src/components/feedback/FeedbackProvider'
      import { WorkDetailPage } from './src/pages/enterprise/WorkDetailPage'
      import { ArrangeWorkPage } from './src/pages/enterprise/ArrangeWorkPage'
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
        window.showDraft = () => setWorkId('draft')
        const [request, setRequest] = useState(null)
        useEffect(() => window.electronAPI.onToolApprovalRequest(setRequest), [])
        useEffect(() => window.electronAPI.onPiEvent(event => {
          if (event.type === 'approval_resolved') setRequest(current => current?.requestId === event.data.requestId ? null : current)
        }), [])
        if (workId === 'login') return <LoginFixture />
        if (workId === 'draft') return <FeedbackProvider><main className="ent-shell ent-work-shell">
          <div className="ent-shell-main"><div className="ent-scroll ent-scroll-work"><div className="ent-work-hub">
            <main className="ent-work-main"><section className="ent-work-create">
              <ArrangeWorkPage mode="chat" workspace={{ ...workspace,
                myEmployees: [{ id: 'test', name: '测试助手', allowedModels: ['fixture'] }] }} />
            </section></main>
          </div></div></div>
        </main></FeedbackProvider>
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
      createRoot(document.getElementById('root')).render(<ScheduledLoginHost hidden={false}><Fixture /></ScheduledLoginHost>)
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
    'src/styles/browser-workspace.css', 'src/styles/work-detail.css', 'src/styles/arrange.css', 'src/styles/scheduled-tasks.css']) {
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
    const hostState = await electron.evaluate(() => globalThis.browserTest.attachDiagnostics())
    assert.equal(await attached(), expected, JSON.stringify({ host: hostState, renderer: await app.evaluate(() => ({
      visible: globalThis.document.visibilityState, inner: [window.innerWidth, window.innerHeight],
      viewportText: globalThis.document.querySelector('.ent-browser-viewport')?.textContent,
      viewport: globalThis.document.querySelector('.ent-browser-viewport')?.getBoundingClientRect(),
      modals: [...globalThis.document.querySelectorAll('[aria-modal=true],dialog[open]')].filter(d => d.checkVisibility()).map(d => d.className),
      corners: Array.from(globalThis.document.querySelectorAll('.ent-browser-viewport'), el => {
        const { left, top, right, bottom } = el.getBoundingClientRect()
        return [Math.ceil(left), Math.floor(right) - 1].flatMap(x => [Math.ceil(top), Math.floor(bottom) - 1]
          .map(y => globalThis.document.elementFromPoint(x, y)?.className))
      }),
    })) }))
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
  const manual = electron.evaluate((_, origin) => globalThis.browserTest.manualLogin(origin), base)
  await app.getByRole('button', { name: '取消执行' }).waitFor()
  await waitAttached(true)
  assert.equal(await app.getByRole('button', { name: /已完成登录/ }).count(), 0)
  await new Promise(resolve => setTimeout(resolve, 2600))
  assert.ok(await app.locator('.ent-run-login').isVisible(), 'do not resume while the password form remains visible')
  await electron.evaluate((_, url) => globalThis.browserTest.follow(url), base + '/auth-error')
  await new Promise(resolve => setTimeout(resolve, 2800))
  assert.ok(await app.locator('.ent-run-login').isVisible(), 'do not resume on a login error with HTTP 200')
  await waitAttached(true)
  await electron.evaluate((_, url) => globalThis.browserTest.follow(url), base + '/next')
  assert.equal(await manual, true)
  await app.locator('.ent-run-login').waitFor({ state: 'detached' })
  process.stdout.write('PASS: scheduled login waits through password form and login error, then resumes on business page\n')
  await app.evaluate(() => globalThis.window.showDraft())
  await app.getByText('开始一段对话').waitFor()
  const draftToggle = app.getByRole('button', { name: '浏览器工作区' })
  await draftToggle.click()
  const pane = app.locator('.ent-work-create > .ent-browser-workspace')
  await pane.waitFor()
  const draftBounds = await app.locator('.ent-work-create > .ent-arr').boundingBox()
  const paneBounds = await pane.boundingBox()
  assert.ok(paneBounds.x >= draftBounds.x + draftBounds.width - 1 && Math.abs(paneBounds.y - draftBounds.y) < 2,
    'new chat opens the browser to the right of the composer: ' + JSON.stringify({ draftBounds, paneBounds }))
  const draftAddress = app.locator('.ent-browser-address-bar input')
  assert.ok(await draftAddress.evaluate(input => input.getBoundingClientRect().bottom <= innerHeight))
  await pane.getByRole('button', { name: '展开浏览器' }).click()
  assert.ok(await app.locator('.ent-work-create > .ent-arr').isHidden())
  await pane.getByRole('button', { name: '恢复并排' }).click()
  await draftAddress.fill(base + '/next')
  await draftAddress.press('Enter')
  await waitAttached(true)
  await draftToggle.click()
  await waitAttached(false)
  await app.evaluate(() => globalThis.window.showLoginFixture(false))
  process.stdout.write('PASS: open and close a draft browser before first message\n')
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
        arrowOnly: !cue.ring && cue.canvas.getContext('2d').getImageData(73, 84, 1, 1).data[3] === 0,
        pixel: [...cue.canvas.getContext('2d').getImageData(54, 58, 1, 1).data],
        badgeAlpha: cue.canvas.getContext('2d').getImageData(106, 96, 1, 1).data[3] }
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
  await electron.evaluate(({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows()[0]
    win.setBounds(screen.getPrimaryDisplay().workArea)
  })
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
  await app.mouse.move(x - 120, y)
  await app.mouse.up()
  await app.waitForFunction(width => document.querySelector('.ent-browser-workspace')?.getBoundingClientRect().width >= width,
    initialWidth + 110, { timeout: 2000 })
  const draggedWidth = (await panel.boundingBox()).width
  assert.ok(draggedWidth >= initialWidth + 110, `drag widens the right pane (${initialWidth} -> ${draggedWidth}, x=${x})`)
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
  console.log('PASS: direct bill download, native download and opener restoration')
  const htmlTarget = controls.find(control => control.label === 'New page').ref
  const html = await electron.evaluate((_electron, target) => globalThis.browserTest.download(target, true), htmlTarget)
  assert.equal(html.details.notExecuted,true,'ordinary navigation is not a download')
  assert.equal(protectedView.details.isError, true)
  assert.equal(protectedView.browserImage, undefined)
  assert.match(protectedView.content[0].text, /未附图/)
  await electron.evaluate(() => globalThis.browserTest.restoreView())
  await waitAttached(true)
  await electron.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.hide(); w.showInactive() })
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
  assert.ok(cue.centered && cue.arrowOnly, JSON.stringify(cue))
  assert.deepEqual(cue.pixel, [0, 0, 0, 255])
  assert.equal(cue.badgeAlpha, 0)
  const pointerPixels = await electron.evaluate(async ({ webContents }) => {
    const contents = webContents.fromId(globalThis.browserTest.tabState().id)
    const [left, top] = await contents.executeJavaScript(`(() => {
      const rect = document.querySelectorAll('button')[2].getBoundingClientRect()
      return [(rect.x + rect.width / 2) / innerWidth, (rect.y + rect.height / 2) / innerHeight]
    })()`)
    const image = await contents.capturePage()
    const { width, height } = image.getSize()
    const pixels = image.toBitmap()
    let black = 0
    for (let y = 0; y < 32; y++) for (let x = 0; x < 36; x++) {
      const offset = ((Math.floor(top * height) + y) * width + Math.floor(left * width) + x) * 4
      if (pixels[offset] < 45 && pixels[offset + 1] < 45 && pixels[offset + 2] < 45) black++
    }
    return black
  })
  assert.ok(pointerPixels > 35, 'visible pointer near button, black pixels=' + pointerPixels)
  assert.equal((await tool('take_screenshot')).details.isError, false)
  assert.ok(await pointer(), 'capture restores the AI cursor')
  const afterClick = JSON.parse(nextReceipt.content[0].text).observed
  assert.match(afterClick.text, /Page 2/)
  assert.ok(afterClick.controls.some(control => control.label === '导出 CSV'))
  assert.equal((await page()).text, 'Page 2')
  const reveal = afterClick.controls.find(c => c.maskedContext?.includes('订单乙'))
  assert.equal(reveal.label, '查看完整信息')
  const revealed = await tool('click', { target: reveal.ref })
  console.log('Fixture detail with 350ms response', revealed.details.browserTiming)
  const details = JSON.parse(revealed.content[0].text).observed
  assert.match(details.detailText, /乙测试02 次数1/)
  assert.ok(details.controls.some(c => c.maskedContext?.includes('甲****01')))
  assert.ok(!details.controls.some(c => c.maskedContext?.includes('订单乙')))
  const oldTarget = details.controls.find(c => c.maskedContext?.includes('订单甲'))
  await electron.evaluate(({ webContents }) => webContents.fromId(globalThis.browserTest.tabState().id)
    .executeJavaScript('document.querySelector("b").textContent = "丙****03"'))
  const stale = await tool('click', { target: oldTarget.ref })
  assert.equal(stale.details.notExecuted, true, 'reused row rejected')
  assert.ok(JSON.parse(stale.content[0].text).observed.controls.some(c => c.maskedContext?.includes('丙****03')))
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
  console.log('Fixture filter with 350ms response', filtered.details.browserTiming)
  assert.equal(filtered.details.isError, false, filtered.content[0].text)
  assert.equal(filtered.details.browserTiming.reuses, 1)
  assert.deepEqual(JSON.parse(filtered.content[0].text).region.rows, [{ text: '筛选完成 14 条' }])
  assert.equal(JSON.parse(filtered.content[0].text).observed, undefined)
  await fixtureScript('document.querySelector("#dates").remove()')
  await fixtureScript(`(() => {
    const widget = document.createElement('section')
    widget.id = 'quick-search'
    widget.innerHTML = '<button>Search (Control+k)</button><div hidden><input type="search" placeholder="Search"><div id="search-result"></div></div>'
    widget.querySelector('button').onclick = () => setTimeout(() => {
      widget.querySelector('div').hidden = false
      widget.querySelector('#search-result').textContent = '搜索就绪'
    }, 120)
    widget.querySelector('input').oninput = () => {
      widget.querySelector('#search-result').textContent = 'No results found for locator'
      setTimeout(() => widget.querySelector('#search-result').textContent = 'Locators', 350)
    }
    document.body.prepend(widget)
  })()`)
  await tool('snapshot')
  const openSearch = await tool('click_sequence', { steps: [{ label: 'Search (Control+k)' }] })
  assert.equal(openSearch.details.isError, false, openSearch.content[0].text)
  const searchBox = JSON.parse(openSearch.content[0].text).observed.controls.find(c => c.inputType === 'search')
  assert.ok(searchBox, 'click includes the asynchronously opened search field')
  const matches = await tool('type', { target: searchBox.ref, text: 'locator' })
  assert.match(JSON.parse(matches.content[0].text).observed.text, /Locators/)
  await fixtureScript('document.querySelector("#quick-search").remove()')
  await fixtureScript(`(() => {
    const widget = document.createElement('section')
    widget.id = 'async-panel'
    widget.innerHTML = '<button role="tab">库存</button><button>华东</button><p></p><div role="dialog" hidden><button role="option">华东</button><input placeholder="品类"><div></div></div>'
    widget.querySelector('p').textContent = '长列表'.repeat(1300)
    widget.querySelector('[role=tab]').onclick = () => setTimeout(() => {
      widget.querySelector('[role=dialog]').hidden = false
    }, 180)
    widget.querySelector('[role=option]').onclick = () => setTimeout(() => {
      widget.querySelector('div div').textContent = '分区已就绪'
    }, 160)
    widget.querySelector('input').oninput = () => setTimeout(() => {
      widget.querySelector('div div').textContent = '可用库存 36 件'
    }, 230)
    document.body.prepend(widget)
  })()`)
  await tool('snapshot')
  const panelBatch = await tool('click_sequence', { steps: [
    { label: '库存', role: 'tab' }, { label: '华东', role: 'option', waitForText: '分区已就绪' }, { label: '品类', value: '打印机' },
  ], waitForText: '可用库存' })
  console.log('Fixture async panel with 570ms combined delays', panelBatch.details.browserTiming)
  assert.equal(panelBatch.details.isError, false, panelBatch.content[0].text)
  const panelResult = JSON.parse(panelBatch.content[0].text)
  assert.equal(panelResult.completedSteps, 3)
  assert.match(panelResult.observed.changedText, /可用库存 36 件/)
  assert.equal(panelResult.observed.controls[0].role, 'option')
  await fixtureScript('document.querySelector("#async-panel").remove()')
  await fixtureScript(`(() => {
    const box = document.createElement('section')
    box.id = 'signals'
    box.innerHTML = '<div style="cursor:pointer"><span>一组</span><span>二组</span></div><input readonly value="2026年"><input value="private-field"><button role="tab">更多选项</button>'
    box.querySelector('button').onclick = () => {
      const popup = document.createElement('div')
      popup.style.cssText = 'position:fixed;top:10px;left:20px;z-index:999;background:white;opacity:0;transition:opacity .14s'
      popup.innerHTML = '<section><h3>十一月</h3><span style="cursor:pointer">1</span></section><section><h3>十二月</h3><span style="cursor:pointer">1</span></section><button>确定</button><button style="width:36px;height:36px;margin-left:70px"></button>'
      box.append(popup)
      popup.getBoundingClientRect()
      popup.style.opacity = 1
    }
    document.body.prepend(box)
    for(let i=0;i<200;i++){
      const b=document.createElement('button')
      b.style.cssText='position:fixed;bottom:0;left:0'
      b.textContent='background'+i
      box.append(b)
    }
  })()`)
  const baseView = JSON.parse((await tool('snapshot')).content[0].text)
  assert.equal(baseView.controls.filter(c=>c.label==='一组'||c.label==='二组').length,2)
  assert.ok(baseView.controls.some(c=>c.value==='2026年'))
  assert.doesNotMatch(JSON.stringify(baseView),/private-field/)
  const openRef = baseView.controls.find(c=>c.label==='更多选项').ref
  const opened = JSON.parse((await tool('click_sequence',{steps:[{ref:openRef}]})).content[0].text)
  assert.deepEqual(opened.observed.controls.slice(0,2).map(c=>c.group),['十一月','十二月'])
  const collision = JSON.parse((await tool('click_sequence',{steps:[{label:'1'}]})).content[0].text)
  assert.equal(collision.reason,'ambiguous')
  assert.equal(collision.candidates.length,2)
  const batchConfirm = await tool('click_sequence',{steps:[{label:'确定'}]})
  assert.equal(batchConfirm.details.isError,false,batchConfirm.content[0].text)
  const iconRef = collision.observed.controls.find(c=>c.role==='button'&&!c.label).ref
  const markedView = await tool('visual_snapshot')
  assert.ok(JSON.parse(markedView.content[0].text).markedRefs?.includes(iconRef),markedView.content[0].text)
  await fixtureScript('document.querySelector("#signals").remove()')
  await fixtureScript(`(() => {
    const host = document.createElement('section')
    host.id = 'collection'
    host.innerHTML = '<input readonly value="2026-11-01-2026-12-02"><button>77</button><button>刷新列表</button><div></div>'
    document.body.prepend(host)
    const area = host.lastChild
    area.insertAdjacentHTML('beforebegin','<div>'+'<button>行操作</button>'.repeat(190)+'</div>')
    const show = page => {
      const start = (page-1)*20
      area.innerHTML = '<table><tr><th>编号</th><th>名称</th></tr>' +
        Array.from({length:20},(_,i)=>'<tr><td>'+(start+i+1)+'</td><td>测试文本</td></tr>').join('') +
        '</table><div>第 '+(start+1)+'-'+(start+20)+' 条，共 220 条<div>' +
        Array.from({length:11},(_,i)=>'<button>'+(i+1)+'</button>').join('')+'</div></div>'
    }
    host.onclick = event => {
      if (event.target.localName!=='button') return
      const page = Number(event.target.innerText) || 1
      area.innerHTML = '<div>加载中...</div>'
      setTimeout(()=>show(page),140)
    }
    show(1)
  })()`)
  const tableView = JSON.parse((await tool('snapshot')).content[0].text)
  assert.ok(tableView.controls.some(c=>c.value==='2026-11-01-2026-12-02'))
  const unrelated = await tool('click_sequence',{steps:[{label:'77'}]})
  assert.equal(JSON.parse(unrelated.content[0].text).reason,'disallowed_in_batch')
  const toSecond = await tool('click_sequence',{steps:[{label:'2',waitForText:'第 21-40 条'}]})
  assert.equal(toSecond.details.isError,false,toSecond.content[0].text)
  const refresh = JSON.parse(toSecond.content[0].text).observed.controls.find(c=>c.label==='刷新列表')
  const refreshed = await tool('click',{target:refresh.ref})
  assert.match(JSON.parse(refreshed.content[0].text).observed.text,/第 1-20 条/)
  await fixtureScript(`document.querySelector('#collection table + div button:nth-child(2)').title = '发送订单'`)
  await tool('snapshot')
  const blockedPage = await tool('collect_table',{table:'#collection table',expectedRows:220,keyColumn:1})
  assert.equal(blockedPage.details.notExecuted,true,blockedPage.content[0].text)
  assert.equal(blockedPage.details.browserTiming.collection.stage,'prepare')
  assert.match(blockedPage.content[0].text,/可能触发业务操作/)
  await fixtureScript(`document.querySelector('#collection table + div button:nth-child(2)').removeAttribute('title')`)
  await tool('snapshot')
  const allRows = await tool('collect_table',{table:'#collection table',expectedRows:220,maxPages:11,keyColumn:1})
  assert.equal(allRows.details.isError,false,allRows.content[0].text)
  const collected = JSON.parse(allRows.content[0].text)
  assert.equal(collected.pages,11)
  assert.equal(collected.rowCount,220)
  assert.doesNotMatch(allRows.content[0].text,/测试文本/)
  const records = await electron.evaluate((_,path)=>globalThis.browserTest.tableRows(path),collected.inputs[0].path)
  assert.deepEqual(records.map(row=>row[0]),Array.from({length:220},(_,i)=>String(i+1)))
  await fixtureScript('document.querySelector("#collection").remove()')
  await fixtureScript(`(() => {
    const host = document.createElement('section')
    host.id = 'split-report'
    host.innerHTML = '<div class="el-table"><div><table><thead><tr><th>编号</th></tr></thead></table></div>' +
      '<div><table><tbody><tr aria-hidden="true" class="ant-table-measure-row"><td></td></tr><tr><td>1</td></tr></tbody></table></div></div>' +
      '<nav class="pagination"><span>1-1 of 3</span><button aria-label="Next page">›</button><button>»</button></nav>'
    document.body.prepend(host)
    const next=host.querySelector('button')
    let page=1
    next.onclick=()=>{
      page++
      host.querySelector('tr:last-child td').textContent=page
      host.querySelector('span').textContent=page+'-'+page+' of 3'
      if(page===3) next.style.opacity='0.5'
    }
  })()`)
  await tool('snapshot')
  const split = await tool('collect_table',{table:'#split-report table',pager:'#split-report nav',expectedRows:3,keyColumn:1})
  assert.equal(split.details.isError,false,split.content[0].text)
  assert.equal(JSON.parse(split.content[0].text).pages,3)
  await fixtureScript(`document.querySelector('#split-report').innerHTML='<div role="grid"><div role="row"><div role="columnheader">编号</div></div><div role="row"><div role="gridcell">001</div></div></div>'`)
  await tool('snapshot')
  const aria = await tool('collect_table',{table:'#split-report [role=grid]',expectedRows:1})
  assert.equal(aria.details.isError,false,aria.content[0].text)
  await fixtureScript('document.querySelector("#split-report").remove()')
  await fixtureScript(`(() => {
    const host = document.createElement('div')
    host.id = 'late-panel'
    host.innerHTML = '<span style="cursor:pointer">仓库</span>'
    host.firstChild.addEventListener('click',()=>setTimeout(()=>{
      const option = document.createElement('div')
      option.style.cursor = 'pointer'
      option.textContent = '一号仓'
      host.append(option)
    },130))
    document.body.prepend(host)
  })()`)
  const warehouse = JSON.parse((await tool('snapshot')).content[0].text).controls.find(c=>c.label==='仓库')
  const warehouseView = JSON.parse((await tool('click',{target:warehouse.ref})).content[0].text)
  assert.equal(warehouseView.observed.controls[0].label,'一号仓')
  await fixtureScript('document.querySelector("#late-panel").remove()')
  await fixtureScript(`(() => {
    const host = document.createElement('section')
    host.id = 'delegated'
    host.innerHTML = '<button aria-haspopup="dialog">选择区间</button>' +
      '<div role="menuitem" style="cursor:pointer"><span>渠道明细</span></div>' +
      '<div class="card" style="cursor:pointer"><svg width="10" height="10"></svg><span>订单卡</span><span>状态</span></div>' +
      '<canvas style="cursor:pointer"></canvas><table>' +
      ('<tr style="cursor:pointer">' + '<td>重复列</td>'.repeat(10) + '</tr>').repeat(50) +
      '</table><button>列表末尾</button>'
    host.firstChild.onclick = () => {
      const picker = document.createElement('div')
      picker.style.cssText = 'position:fixed;top:0;left:0;background:white;z-index:500'
      picker.innerHTML = [11,12].map(month => '<section><div class="heading"><span>2026年 </span><span>'+month+'月</span></div>' +
        '<table><tr>'+[...'日一二三四五六'].map(day=>'<th>'+day+'</th>').join('')+'</tr>'+
        Array.from({length:6},(_,w)=>'<tr>'+Array.from({length:7},(_,d)=>{
          const day = (w*7+d)%31+1
          const attr = day===1 ? ' title="2026-'+month+'-01"' : ''
          return '<td style="cursor:pointer"'+attr+'><div>'+day+'</div></td>'
        }).join('')+'</tr>').join('')+'</table></section>').join('') +
        '<input placeholder="请选择时间"><button>确认区间</button><button aria-disabled="true">失效操作</button>'
      host.append(picker)
    }
    document.body.prepend(host)
  })()`)
  const delegated = JSON.parse((await tool('snapshot')).content[0].text).controls
  assert.ok(delegated.some(c=>c.role==='menuitem' && c.label==='渠道明细'))
  assert.ok(delegated.some(c=>c.label==='列表末尾'))
  assert.equal(delegated.filter(c=>c.label==='重复列'||c.label==='订单卡'||c.role==='canvas').length,0)
  const rangePanel = JSON.parse((await tool('click',{target:delegated.find(c=>c.label==='选择区间').ref})).content[0].text).observed
  assert.equal(rangePanel.controls.filter(c=>c.role==='td').length,84)
  assert.ok(rangePanel.controls.some(c=>c.label==='2026-11-01' && c.role==='td'))
  assert.ok(rangePanel.controls.some(c=>c.label==='请选择时间'))
  assert.ok(rangePanel.controls.some(c=>c.label==='确认区间'))
  assert.ok(!rangePanel.controls.some(c=>c.label==='失效操作'))
  const thirtieth = rangePanel.controls.filter(c=>c.label==='30')
  assert.deepEqual(thirtieth.map(c=>c.group).sort(),['2026年 11月','2026年 12月'])
  const november = thirtieth.find(c=>c.group==='2026年 11月')
  await fixtureScript('document.querySelector("#delegated .heading").textContent="2027-01"')
  assert.equal((await tool('click',{target:november.ref})).details.notExecuted,true)
  const updatedMonths = JSON.parse((await tool('snapshot')).content[0].text)
  assert.ok(updatedMonths.controls.some(c=>c.label==='30' && c.group==='2027-01'))
  await fixtureScript('document.querySelector("#delegated").remove()')
  await fixtureScript(`(() => {
    const box = document.createElement('div')
    box.id = 'range-case'
    box.innerHTML = '<input readonly aria-label="日期区间"><input aria-label="验证码" value="2026-11-01 ~ 2026-11-05">' +
      '<input aria-label="非法日期" value="2026-11-31 至 2026-12-25">' +
      '<div style="position:fixed;z-index:100;top:0;right:0">' + '<button style="position:absolute;right:0">侧栏</button>'.repeat(90) + '</div>'
    const field = box.querySelector('input')
    field.onclick = () => {
      const pop = document.createElement('div')
      pop.style.cssText = 'position:fixed;top:0;left:0;background:white;z-index:1050'
      pop.innerHTML = '<div><span>11月</span><span>12月</span></div><div style="display:flex">' +
        [11,12].map(()=>'<table><tr>'+[...'一二三四五六日'].map(day=>'<th>'+day+'</th>').join('')+'</tr>'+
          Array.from({length:6},(_,w)=>'<tr>'+Array.from({length:7},(_,d)=>{
            const day=w*7+d+1
            return '<td style="cursor:pointer">'+(day<=30?day:'-')+'</td>'
          }).join('')+'</tr>').join('')+'</table>').join('')+'</div>' +
        '<button style="position:absolute;top:2000px">确认范围</button>'
      let start
      pop.querySelector('table').onclick = e => {
        if(!start) start=e.target.textContent
        else {
          field.value='2026-11-0'+start+' 00:00:00 ~ 2026-11-0'+e.target.textContent+' 23:59:59'
          pop.remove()
        }
      }
      box.append(pop)
    }
    document.body.prepend(box)
  })()`)
  const readRange = async () => JSON.parse((await tool('snapshot')).content[0].text).controls
  const fields = await readRange()
  assert.ok(fields.filter(c=>['验证码','非法日期'].includes(c.label)).every(c=>!c.value))
  const clickRange = async c=>JSON.parse((await tool('click',{target:c.ref})).content[0].text).observed.controls
  const months = await clickRange(fields.find(c=>c.label==='日期区间'))
  assert.ok(months.some(c=>c.label==='确认范围'))
  assert.deepEqual(months.filter(c=>c.label==='1').map(c=>c.group),['11月','12月'])
  const afterStart = await clickRange(months.find(c=>c.group==='11月'&&c.label==='1'))
  const afterEnd = await clickRange(afterStart.find(c=>c.group==='11月'&&c.label==='5'))
  assert.equal(afterEnd.find(c=>c.label==='日期区间')?.value,'2026-11-01 00:00:00 ~ 2026-11-05 23:59:59')
  await fixtureScript('document.querySelector("#range-case").remove()')
  await fixtureScript(`(() => {
    const host=document.createElement('section')
    host.id='month-pair'
    host.innerHTML='<input readonly placeholder="日期区间"><div class="picker-panel"><header><input readonly value="2026年">11月<input readonly value="2026年">12月</header><div>快捷选择</div><div class="tables-wrap"></div></div>'
    const wrap=host.querySelector('.tables-wrap')
    wrap.innerHTML=[11,12].map(m=>'<table><tr>'+[...'一二三四五六日'].map(d=>'<th>'+d+'</th>').join('')+'</tr>'+
      Array.from({length:6},(_,w)=>'<tr>'+Array.from({length:7},(_,d)=>{
        const day=new Date(2026,m-1,1+w*7+d-(m===11?6:1)).getDate()
        return '<td><div role="date-cell" style="cursor:pointer">'+day+'</div></td>'
      }).join('')+'</tr>').join('')+'</table>').join('')
    let start
    wrap.onclick=e=>{
      if (!start) { start=e.target.innerText; wrap.innerHTML=wrap.innerHTML }
      else {
        host.firstChild.value='2026-12-0'+start+' ~ 2026-12-0'+e.target.innerText
        wrap.parentElement.remove()
      }
    }
    document.body.prepend(host)
  })()`)
  const paired = await readRange()
  assert.equal(paired.filter(c=>c.label==='2026-12-01').length,1)
  for (const header of ['2026 年 11 月 2026 年 12 月','2026-11 2026-12','2026/11 2026/12']) {
    await fixtureScript('document.querySelector("#month-pair header").textContent='+JSON.stringify(header))
    const dates = (await readRange()).filter(c=>c.label.startsWith('2026-12-'))
    assert.deepEqual(dates.map(c=>c.label).sort(),Array.from({length:31},(_,i)=>'2026-12-'+String(i+1).padStart(2,'0')))
  }
  const selectedRange = await tool('click_sequence',{steps:[{label:'2026-12-01'},{label:'2026-12-05'}]})
  assert.equal(selectedRange.details.isError,false,selectedRange.content[0].text)
  assert.equal(JSON.parse(selectedRange.content[0].text).observed.controls[0].value,'2026-12-01 ~ 2026-12-05')
  await fixtureScript('document.querySelector("#month-pair").remove()')
  await tool('snapshot')
  const queries = ['p', '#report'].map(container => ({ container, fields: [{ key: 'data', kind: 'text' }] }))
  const batch = await tool('extract_batch', { queries })
  assert.deepEqual(JSON.parse(batch.content[0].text).results.map(r => r.rows[0].data), ['Page 2', '已打开'])
  await fixtureScript(`document.body.insertAdjacentHTML('afterbegin','<section id="checks"><button>提交</button><button>确认导出</button><button>删除订单</button><button>删除记录</button><button>立即支付</button><button>下载支付明细</button></section>')`)
  const checkView = JSON.parse((await tool('snapshot')).content[0].text)
  for (const label of ['立即支付','删除订单','删除记录']) {
    const single = await tool('click',{target:checkView.controls.find(c=>c.label===label).ref})
    assert.equal(single.details.notExecuted,true)
    const blocked = await tool('click_sequence',{steps:[{label}]})
    assert.equal(blocked.details.notExecuted,true)
  }
  const allowedBatch = await tool('click_sequence',{steps:[{label:'提交'},{label:'确认导出'},{label:'下载支付明细'}]})
  assert.equal(allowedBatch.details.isError,false,allowedBatch.content[0].text)
  assert.equal(JSON.parse(allowedBatch.content[0].text).completedSteps,2)
  await fixtureScript('document.querySelector("#checks").remove()')
  await fixtureScript(`(() => {
    const host=document.createElement('section')
    host.id='status-filter'
    host.innerHTML=['待付款','已付款','未付款','待支付','已支付','已删除','微信支付','货到付款','WeChat Pay'].map(s=>'<button role="option">'+s+'</button>').join('')+
      '<div role="dialog">请勿删除表头字段<button>确认</button></div><button role="option">确认支付</button>'+
      '<a href="javascript:void(0)">下载报表</a><div role="menuitem">导出 Excel</div>'
    for (const el of host.querySelectorAll('a,[role=menuitem]')) el.onclick=()=>window.open('/download','_blank')
    document.body.prepend(host)
  })()`)
  const statusView = await readRange()
  const pay = statusView.find(c=>c.label==='确认支付')
  assert.equal((await tool('click',{target:pay.ref})).details.notExecuted,true)
  for (const labels of [['待付款','已付款','未付款','待支付','已支付','已删除'],['微信支付','货到付款','WeChat Pay','确认']]) {
    const chosen = await tool('click_sequence',{steps:labels.map(label=>({label}))})
    assert.equal(chosen.details.isError,false,chosen.content[0].text)
  }
  for (const label of ['下载报表','导出 Excel']) {
    const currentControls = await readRange()
    const redirect = JSON.parse((await tool('click_sequence',{steps:[{label:'待付款'},{label}]})).content[0].text)
    assert.equal(redirect.completedSteps,1)
    assert.equal(redirect.completed,false)
    const ref = redirect.downloadTarget
    assert.equal(ref,currentControls.find(c=>c.label===label).ref)
    const file = await electron.evaluate((_electron,target)=>globalThis.browserTest.download(target,true),ref)
    assert.equal(JSON.parse(file.content[0].text).saved,'fixture download',file.content[0].text)
  }
  await fixtureScript('document.querySelector("#status-filter").remove()')
  await tool('snapshot')
  assert.equal((await readdir(join(fixture, 'downloads'))).length, 2)
  await electron.evaluate(({ webContents }) => webContents.fromId(globalThis.browserTest.tabState().id)
    .executeJavaScript("document.querySelectorAll('input').forEach(el => el.hidden = false)"))
  assert.equal(JSON.parse((await tool('scroll', { container: 'body' })).content[0].text).found, true)
  const selectedOption = await tool('select_option', { target: controls.find(c => c.label === 'City').ref, values: ['B'] })
  assert.equal(selectedOption.details.isError, false, selectedOption.content[0].text)
  const filledForm = await tool('fill_form', { fields: [{ target: name, type: 'textbox', name: 'Name', value: 'Test' }] })
  assert.equal(filledForm.details.isError, false, filledForm.content[0].text)
  assert.equal((await pointer())?.target, 'Name')
  await delay(1200)
  assert.equal((await pointer())?.target, 'Name', 'pointer stays during model thinking')
  await panel.getByText('AI 正在分析下一步').waitFor({ timeout: 3000 })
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
  const loginPrompt = panel.getByRole('region', { name: '浏览器人工接管' })
  await loginPrompt.waitFor({ timeout: 5000 })
  assert.equal(await panel.getByRole('button', { name: '已完成，继续' }).count(), 0)
  assert.equal(await loginPrompt.getByRole('button', { name: '取消' }).count(), 1)
  await delay(2600)
  assert.ok(await loginPrompt.isVisible(), 'must wait for password and code controls to disappear')
  await fixtureScript(`document.querySelectorAll('input').forEach(el => el.hidden = true)
    document.body.insertAdjacentHTML('afterbegin','<div id="qr">请使用手机扫一扫</div>')`)
  await delay(2600)
  assert.ok(await loginPrompt.isVisible(), 'must wait for QR verification to disappear')
  await fixtureScript(`document.querySelector('#qr').remove()
    document.body.insertAdjacentHTML('beforeend','<footer>请使用微信扫一扫</footer><div id="promo">请使用手机扫一扫下载APP</div><p id="help">系统支持验证码登录与账号密码登录两种方式。</p>')`)
  await loginPrompt.waitFor({ state: 'hidden', timeout: 7500 })
  assert.equal((await handoff).details.isError, false)
  assert.equal((await page()).text, 'Confirmed Background', 'handoff preserves the live DOM')
  // Test manual fallback when a logged-in page keeps a visible password input (e.g. account settings).
  await fixtureScript("document.querySelector('input[type=password]').hidden = false")
  const fallbackHandoff = tool('set_mode', { mode: 'visible' })
  await loginPrompt.waitFor({ timeout: 5000 })
  const manualContinue = loginPrompt.getByRole('button', { name: '手动继续' })
  assert.equal(await manualContinue.count(), 0, 'manual fallback stays hidden initially')
  await manualContinue.waitFor({ timeout: 9000 })
  await manualContinue.click()
  await loginPrompt.waitFor({ state: 'hidden', timeout: 5000 })
  assert.equal((await fallbackHandoff).details.isError, false)
  // Test switching to a newly opened tab during login handoff (e.g. OAuth / SSO new tab).
  const newTabHandoff = tool('set_mode', { mode: 'visible' })
  await loginPrompt.waitFor({ timeout: 5000 })
  await panel.getByRole('button', { name: '新建标签页' }).click()
  const handoffAddress = panel.locator('.ent-browser-address-bar input')
  await handoffAddress.fill(base + '/next')
  await handoffAddress.press('Enter')
  await loginPrompt.waitFor({ state: 'hidden', timeout: 7500 })
  const newTabResult = await newTabHandoff
  assert.equal(newTabResult.details.isError, false)
  assert.match(newTabResult.content[0].text, /用户已切换标签页/)
  await panel.getByRole('button', { name: '关闭标签页 Next page' }).click()
  await panel.getByRole('button', { name: 'Browser fixture', exact: true }).waitFor()
  await waitAttached(true)
  await fixtureScript("document.querySelector('input[type=password]').hidden = true")
  process.stdout.write('PASS: promo QR ignored, manual fallback confirmed, and new-tab login auto-resumed\n')
  const orders = await electron.evaluate((_, origin) => globalThis.browserTest.collectOrders(origin), base)
  assert.equal(orders.data.pages, 11, JSON.stringify(orders.data))
  assert.deepEqual(orders.rows.flat(), Array.from({length:220}, (_, i) => String(i + 1)))
  assert.equal(orders.submissions, 0, 'verified pagination is not a business submission')
  assert.equal(orders.timing.steps, 10)
  assert.equal(orders.timing.collection.lostReceipts, 0)
  process.stdout.write('PASS: scheduled hidden window collected 220 unique orders on 11 pages\n')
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
  // Test empty-tab handoff: closing all tabs before handoff waits cleanly until the user opens a business page.
  await electron.evaluate(() => globalThis.browserTest.closeAllChatTabs())
  const emptyTabHandoff = tool('set_mode', { mode: 'visible' })
  await loginPrompt.waitFor({ timeout: 5000 })
  await delay(1500)
  assert.ok(await loginPrompt.isVisible(), 'empty-tab handoff waits instead of aborting immediately')
  await handoffAddress.fill(base + '/next')
  await handoffAddress.press('Enter')
  await loginPrompt.waitFor({ state: 'hidden', timeout: 7500 })
  assert.equal((await emptyTabHandoff).details.isError, false)
  process.stdout.write('PASS: empty-tab handoff waits and resumes when user opens target site\n')
  await electron.evaluate(() => globalThis.browserTest.clear())
  await panel.getByRole('button', { name: 'Next page', exact: true }).waitFor({ state: 'hidden' })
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
