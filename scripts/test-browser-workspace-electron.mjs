import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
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
  if (request.url === '/limited') return response.writeHead(429).end('Too many requests')
  if (request.url === '/next') return response.end('<title>Next page</title><h1>Second page</h1>')
  if (request.url === '/cross-site') return response.writeHead(302, { Location: 'https://example.org/elsewhere' }).end()
  if (request.url === '/canonical') return response.writeHead(302, { Location: '/next?ref=canonical' }).end()
  if (request.url === '/download') {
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
    <select aria-label="City"><option>A</option><option>B</option></select>`)
})
const source = (contents, loader = 'ts') => ({ resolveDir: process.cwd(), contents, loader })
const main = join(fixture, 'main.cjs')
let electron
try {
  await mkdir(join(fixture, 'profile'))
  await mkdir(join(fixture, 'outputs', '成果', 'chat'), { recursive: true })
  await Promise.all([
    build({
      stdin: source(`
        import { app, BrowserWindow } from 'electron'
        import { join } from 'node:path'
        import { z } from 'zod'
        import { BrowserWorkspace } from './electron/bootstrap/browser-workspace'
        import { RendererBridge } from './electron/bootstrap/renderer-bridge'
        import { createRendererDocument } from './electron/common/renderer-document'
        import { registerRoutes, route } from './electron/controller/router'
        import { browserWorkspaceRoutes, browserWorkspaceListeners } from './electron/controller/routes/browser-workspace'
        import { systemListeners } from './electron/controller/routes/system'
        import { BrowserWorkspaceService } from './electron/service/browser-workspace-service'
        import { ToolApprovals } from './electron/runtime/run-approvals'
        import { INVOKE_CHANNELS, SEND_CHANNELS } from './electron/controller/channels'
        import { createEmbeddedBrowserRuntime } from './electron/pi/sdk/pi-browser-workspace'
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
        }, () => 0)
        app.setPath('userData', join(__dirname, 'profile'))
        app.whenReady().then(() => {
          const ui = new BrowserWindow({ width: 1080, height: 760, webPreferences: {
            preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false,
          } })
          bridge.attach(ui, rendererDocument)
          let approvalCount = 0
          const approvals = new ToolApprovals({ onRequest: request => { approvalCount++; bridge.approvalRequest(request) } })
          const backend = { peekTaskRuntime: () => ({ pendingApproval: id => approvals.getPending(id), respondToApproval: response => approvals.respond(response) }) }
          const approve = systemListeners.find(listener => listener.channel === SEND_CHANNELS.TOOL_APPROVAL_RESPONSE)
          const fixtureRoutes = [
            route(INVOKE_CHANNELS.CONVERSATION_QUEUE, conversationQueueInputSchema, () =>
              ({ success: true, queue: { paused: false, items: [], failed: null } })),
            route(INVOKE_CHANNELS.ATTACHMENT_BEGIN, z.object({ target: attachmentImportTargetSchema }), (_ctx, { target }) =>
              ({ success: true, data: { schemaVersion: 1, sessionId: 'fixture', owner, target, status: 'open',
                createdAt: 1, expiresAt: Date.now() + 60_000, attachments: [], revision: 0 } })),
            route(INVOKE_CHANNELS.TASK_LIST_RUNS, z.literal('chat'), () => ({ success: true, runs: [] })),
            route(INVOKE_CHANNELS.MEDIA_GET_TASK, z.union([z.literal('chat'), z.object({ taskId: z.literal('chat') })]), () =>
              ({ success: true, data: { capabilities: null, assets: [], selectedReferenceIds: [], jobs: [], archived: false } })),
            route(INVOKE_CHANNELS.VIDEO_GET_TASK, z.literal('chat'), () =>
              ({ success: true, data: { mock: true, jobs: [], runtime: {
                protocolVersion: 3, executionMode: 'mock', executionAvailable: false, defaultProfileId: null, tools: [], profiles: [],
              } } })),
          ]
          registerRoutes({ window: () => ui, rendererDocument, browserWorkspace: service, backend },
            { routes: [...browserWorkspaceRoutes, ...fixtureRoutes], listeners: [...browserWorkspaceListeners, approve] })
          const runtime = createEmbeddedBrowserRuntime(host.agent(owner, 'chat'), detection => approvals.request({
            taskId: 'chat', runId: 'test', subscriptionId: 'test', toolName: 'mcp__playwright__browser_set_mode',
            input: { operation: 'manual-handoff', embedded: true },
          }, detection), { path: join(__dirname, 'outputs'), taskId: 'chat' })
          let call = 0
          const nativeView = () => ui.contentView.children.find(view => view.webContents && view.webContents !== ui.webContents)
          const toolName = name => 'mcp__playwright__browser_' + name
          const prepare = (name, id, input) => {
            const decision = runtime.prepareBrowserCall(toolName(name), id, input)
            if (decision?.kind === 'confirm') throw new Error('Unexpected browser approval request')
            return decision?.kind
          }
          globalThis.browserTest = {
            approvalCount: () => approvalCount,
            run: (name, input = {}, authorize = true) => {
              const id = String(++call)
              if (authorize) prepare(name, id, input)
              return runtime.tools.find(tool => tool.name === toolName(name)).execute(id, input)
            },
            claim: (name, input) => prepare(name, String(call + 1), input),
            attached: () => !!nativeView(),
            nativeWidth: () => nativeView()?.getBounds().width,
            pageZoom: () => nativeView()?.webContents.getZoomFactor(),
            idleStamp: () => [...host.workspaces.values()].find(work => work.taskId === 'chat')?.idle?._idleStart,
            input: kind => nativeView()?.webContents.sendInputEvent(kind === 'mouse'
              ? { type: 'mouseDown', x: 5, y: 5, button: 'left', clickCount: 1 }
              : { type: 'keyDown', keyCode: 'Escape' }),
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
      import { BrowserHandoffs } from './src/components/enterprise/BrowserWorkspace'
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
      const workspace = { works: [work], employees: [], myEmployees: [], busy: false, canGoBack: false, attachmentScopeKey: 'fixture' }
      function Fixture() {
        const [request, setRequest] = useState(null)
        useEffect(() => window.electronAPI.onToolApprovalRequest(setRequest), [])
        return <BrowserHandoffs.Provider value={{ requests: request ? [request] : [], resolve: (requestId, approved) => {
          window.electronAPI.sendToolApprovalResponse({ requestId, approved })
          setRequest(null)
        } }}><FeedbackProvider><main className="ent-shell ent-work-shell"><div className="ent-shell-main">
          <header className="ent-top">元机AI</header>
          <div className="ent-scroll ent-scroll-work"><div className="ent-work-hub">
            <aside className="ent-work-list" aria-label="工作列表">测试对话</aside>
            <div className="ent-work-main"><WorkDetailPage workspace={workspace} workId={work.id} /></div>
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
    'src/styles/browser-workspace.css', 'src/styles/work-detail.css']) {
    await app.addStyleTag({ path: css })
  }
  await app.addScriptTag({ content: renderer.outputFiles[0].text })
  const tool = (name, input, authorize = true) => electron.evaluate(
    (_electron, { name, input, authorize }) => globalThis.browserTest.run(name, input, authorize), { name, input, authorize },
  )
  const attached = () => electron.evaluate(() => globalThis.browserTest.attached())
  const waitAttached = async expected => {
    for (let i = 0; i < 40; i++) {
      if (await attached() === expected) return
      await delay(50)
    }
    assert.equal(await attached(), expected, 'native view attachment')
  }
  const page = () => electron.evaluate(async ({ webContents }) => {
    const page = webContents.getAllWebContents().find(contents => contents.getTitle() === 'Browser fixture')
    if (!page) return null
    return page.executeJavaScript(`({ text: document.querySelector('p').textContent, preload: !!window.electronAPI, node: typeof require })`)
  })
  const panel = app.getByRole('complementary', { name: '浏览器工作区' })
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
  await toggle.click()
  await panel.getByRole('textbox', { name: '网页地址' }).fill(base)
  await panel.getByRole('textbox', { name: '网页地址' }).press('Enter')
  await panel.getByRole('button', { name: 'Browser fixture', exact: true }).waitFor()
  assert.deepEqual(await page(), { text: 'Ready', preload: false, node: 'undefined' })
  await waitAttached(true)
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
  const snapshot = await tool('snapshot')
  assert.equal(snapshot.details.isError, false, snapshot.content[0].text)
  assert.doesNotMatch(snapshot.content[0].text, /fixture-private-value/)
  const { controls } = JSON.parse(snapshot.content[0].text)
  for (const label of ['Password', 'Code', 'Upload', 'Card']) {
    assert.equal(controls.some(control => control.label === label), false, 'sensitive fields are excluded')
  }
  const name = controls.find(control => control.label === 'Name').ref
  const button = controls.find(control => control.label === 'Confirm').ref
  const waiting = tool('wait_for', { time: 10 })
  await panel.locator('.ent-browser-run-status').getByRole('status').filter({ hasText: 'AI 正在操作' }).waitFor()
  await panel.getByRole('button', { name: '暂停并接管' }).click()
  assert.equal((await waiting).details.isError, true, 'taking over aborts the active browser call')
  await panel.getByRole('button', { name: '继续 AI' }).waitFor()
  assert.equal((await tool('snapshot')).details.notExecuted, true, 'AI cannot continue while paused')
  assert.equal((await page()).text, 'Ready')
  await panel.getByRole('button', { name: '继续 AI' }).click()
  assert.equal((await tool('snapshot')).details.isError, false)
  assert.equal((await tool('take_screenshot')).details.isError, false)
  assert.equal((await tool('click', { target: button }, false)).details.notExecuted, true)
  assert.equal((await page()).text, 'Ready', 'a call without authorization does not interact with the page')
  const nextButtons = controls.filter(control => control.label === 'Next')
  assert.equal(nextButtons.length, 2)
  const second = nextButtons.sort((a, b) => Number(a.ref.slice(1)) - Number(b.ref.slice(1)))[1]
  assert.equal((await tool('click', { target: second.ref })).details.isError, false)
  assert.equal((await page()).text, 'Page 2')
  assert.equal((await tool('wait_for', { text: 'Page 2' })).details.isError, false)
  const extracted = await tool('extract', { container: 'body', item: 'p', fields: [{ key: 'page', kind: 'text' }] })
  assert.deepEqual(JSON.parse(extracted.content[0].text).rows, [{ page: 'Page 2' }])
  assert.equal(JSON.parse((await tool('scroll', { container: 'body' })).content[0].text).found, true)
  assert.equal((await tool('select_option', { target: controls.find(c => c.label === 'City').ref, values: ['B'] })).details.isError, false)
  assert.equal((await tool('fill_form', { fields: [{ target: name, type: 'textbox', name: 'Name', value: 'Test' }] })).details.isError, false)
  assert.equal((await tool('type', { target: name, text: 'Yuanji' })).details.isError, false)
  assert.equal((await tool('click', { target: button })).details.isError, false)
  assert.equal((await page()).text, 'Confirmed Yuanji', 'AI input changes the page presented to the user')
  assert.equal(await electron.evaluate(() => globalThis.browserTest.approvalCount()), 0, 'browser tools never request modal approval')
  await zoomReset.click()
  await panel.getByRole('button', { name: '网页缩放 100%，恢复 100%' }).waitFor()
  const newPage = controls.find(control => control.label === 'New page').ref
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
  const idleStamp = () => electron.evaluate(() => globalThis.browserTest.idleStamp())
  let previousActivity = await idleStamp()
  for (const kind of ['key', 'mouse']) {
    await delay(1100)
    await electron.evaluate((_electron, kind) => globalThis.browserTest.input(kind), kind)
    assert.ok(await idleStamp() > previousActivity, kind + ' interaction renews the idle deadline')
    previousActivity = await idleStamp()
  }
  await electron.evaluate((_electron, url) => globalThis.browserTest.follow(url), 'http://127.0.0.1:1/rejected')
  await panel.getByRole('status').filter({ hasText: '导航已拦截' }).waitFor()
  assert.equal((await page()).text, 'Confirmed Yuanji', 'a blocked link leaves the existing page usable')
  await electron.evaluate((_electron, url) => globalThis.browserTest.follow(url), base + '/download')
  await panel.getByRole('status').filter({ hasText: '下载已拦截' }).waitFor()
  await panel.getByRole('button', { name: '收起浏览器' }).click()
  const revealRead = tool('snapshot')
  await panel.waitFor()
  assert.equal((await revealRead).details.isError, false, 'direct browser tools reveal the workspace before operating')
  await panel.getByRole('button', { name: '收起浏览器' }).click()
  const handoff = tool('set_mode', { mode: 'visible', purpose: 'handoff' })
  await panel.waitFor()
  assert.ok(Math.abs((await panel.boundingBox()).width - adjustedWidth) < 2, 'the saved split survives hiding and reopening')
  await panel.getByRole('button', { name: '已完成，继续' }).click()
  assert.equal((await handoff).details.isError, false)
  assert.equal((await page()).text, 'Confirmed Yuanji', 'handoff preserves the live DOM')
  const redirect = await tool('navigate', { url: `${base}/cross-site` })
  assert.equal(redirect.details.isError, true)
  assert.match(redirect.content[0].text, /跨站跳转到 https:\/\/example\.org 已拦截/)
  assert.doesNotMatch(redirect.content[0].text, /elsewhere/)
  const canonical = await tool('navigate', { url: base + '/canonical' })
  assert.equal(canonical.details.isError, false)
  assert.equal(JSON.parse(canonical.content[0].text).source, 'untrusted-web-page')
  assert.ok(await idleStamp() > previousActivity, 'navigation renews the idle deadline')
  const limited = await tool('navigate', { url: `${base}/limited` })
  assert.equal(limited.details.browserRateLimit?.trigger, 'http-429')
  assert.equal((await tool('navigate', { url: `${base}/next` })).details.browserRateLimit?.trigger, 'http-429')
  await electron.evaluate(() => globalThis.browserTest.clear())
  await panel.getByRole('button', { name: 'Browser fixture', exact: true }).waitFor({ state: 'hidden' })
  await waitAttached(false)
  process.stdout.write('PASS: direct browser tools, pause and takeover, sensitive fields, visible workspace, sandbox, network guard, pane resizing, handoff and account isolation\n')
} finally {
  try { await electron?.close() } finally {
    if (server.listening) {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
    await rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
