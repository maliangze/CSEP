/* global document, window, innerWidth */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { _electron } from 'playwright-core'
import { createServer } from 'vite'

const directory = await realpath(await mkdtemp(join(tmpdir(), 'sep-result-electron-')))
const screenshotDirectory = process.env.SEP_RESULT_TEST_OUTPUT || join(directory, 'screenshots')
let electron
let server
let listener
const errors = []
const loadFailures = []
let reactUrl = ''
let domUrl = ''

async function paintedCanvasPixels(screenshot) {
  return electron.evaluate(({ nativeImage }, data) => {
    const bitmap = nativeImage.createFromBuffer(Buffer.from(data, 'base64')).toBitmap()
    let different = 0
    for (let i = 4; i < bitmap.length; i += 4) {
      if (Math.abs(bitmap[i] - bitmap[0]) + Math.abs(bitmap[i + 1] - bitmap[1]) + Math.abs(bitmap[i + 2] - bitmap[2]) > 30) different++
    }
    return different
  }, screenshot.toString('base64'))
}

async function assertImageCopy(image, copy) {
  const expected = await image.evaluate(async element => {
    await element.decode()
    return { width: element.naturalWidth, height: element.naturalHeight }
  })
  const saved = await electron.evaluate(({ clipboard }) => clipboard.availableFormats().map(format => ({ format, bytes: [...clipboard.readBuffer(format)] })))
  try {
    await electron.evaluate(({ clipboard }) => clipboard.clear())
    await copy()
    for (let i = 0; i < 50; i++) {
      const size = await electron.evaluate(({ clipboard }) => clipboard.readImage().getSize())
      if (size.width || size.height) { assert.deepEqual(size, expected); return }
      await delay(100)
    }
    assert.fail('No image was written to the system clipboard')
  } finally {
    await electron.evaluate(({ clipboard }, previous) => {
      clipboard.clear()
      for (const item of previous) clipboard.writeBuffer(item.format, Buffer.from(item.bytes))
    }, saved)
  }
}

try {
  const buildFixture = (entry, outfile) => build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs',
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(resolve('package.json')).href) },
    external: ['electron', 'pdfjs-dist', '@napi-rs/canvas'], outfile: join(directory, outfile), logLevel: 'silent' })
  await Promise.all([buildFixture('scripts/fixtures/result-files-main.ts', 'main.cjs'),
    buildFixture('electron/runtime/document-preview-worker.ts', 'out/main/document-preview-worker.js'),
    writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'csep-results-test', main: 'main.cjs' }))])
  // Vite 5 treats port 0 as its default port. Let Node allocate a loopback port instead.
  listener = createHttpServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  assert.ok(address && typeof address === 'object')
  server = await createServer({ configFile: 'vite.preview.config.ts', logLevel: 'error', cacheDir: join(directory, 'vite-cache'),
    optimizeDeps: { entries: ['index.html', 'features/enterprise/__fixtures__/result-files-harness.tsx',
      'components/workspace/step-preview-worker.ts'], include: ['react', 'react-dom/client'] },
    server: { middlewareMode: { server: listener }, hmr: { server: listener, port: address.port } },
    plugins: [{ name: 'result-test-page', configureServer(vite) {
      vite.middlewares.use('/__result-test', (_request, response) => {
        response.setHeader('content-type', 'text/html')
        response.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module">
          import RefreshRuntime from '/@react-refresh';RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;
          const React = (await import('${reactUrl}')).default;
          const ReactDOM = (await import('${domUrl}')).default;
          const {ResultFilesHarness} = await import('/features/enterprise/__fixtures__/result-files-harness.tsx');
          ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(ResultFilesHarness));
        </script></body></html>`)
      })
    } }],
  })
  listener.on('request', server.middlewares)
  const origin = `http://127.0.0.1:${address.port}`
  const main = await (await fetch(`${origin}/main.tsx`)).text()
  reactUrl = main.match(/from "([^"]*react\.js[^"]*)"/)[1]
  domUrl = main.match(/from "([^"]*react-dom_client[^"]*)"/)[1]
  const electronEnvironment = { ...process.env }
  delete electronEnvironment.ELECTRON_RUN_AS_NODE
  electron = await _electron.launch({ args: [directory], cwd: process.cwd(), env: { ...electronEnvironment,
    SEP_RESULT_TEST_ROOT: directory, SEP_RESULT_TEST_PRELOAD: resolve('scripts/fixtures/result-files-preload.cjs'),
    SEP_RESULT_TEST_URL: `${origin}/__result-test`,
  } })
  const page = await electron.firstWindow()
  page.on('pageerror', error => errors.push(error.message))
  page.on('response', response => {
    if (response.url().startsWith(`${origin}/`) && response.status() >= 400) {
      loadFailures.push(`${response.status()} ${new URL(response.url()).pathname}`)
    }
  })
  await electron.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents
    wc.setWindowOpenHandler(({ url }) => {
      Reflect.set(wc, 'resultTestExternalUrl', url)
      return { action: 'deny' }
    })
  })
  const resultTrigger = page.getByRole('button', { name: '查看产出结果', exact: true })
  const cloudDialog = page.locator('.ent-wk-inspector[open]')
  await mkdir(screenshotDirectory, { recursive: true })
  if (process.env.SEP_RESULT_TEST_STEP) {
    const official = Boolean(process.env.SEP_RESULT_TEST_CADGEN)
    const name = official ? basename(process.env.SEP_RESULT_TEST_STEP) : 'enclosure.step'
    for (const [theme, viewport] of [['light', { width: 980, height: 760 }], ['dark', { width: 420, height: 800 }]]) {
      await page.setViewportSize(viewport)
      const query = new URLSearchParams({ cad: join(directory, 'workspace'), cadFile: name, cadStreaming: '1',
        ...(theme === 'dark' ? { dark: '1' } : {}) })
      await page.goto(`${origin}/__result-test?${query}`)
      const reply = page.locator('[data-run-id="cad-run"]')
      const card = reply.getByRole('article', { name: `产物 ${name}` })
      await reply.getByText('正在整理模型说明。', { exact: true }).waitFor()
      assert.equal(await card.count(), 0)
      assert.equal(await reply.locator('iframe, canvas').count(), 0)
      await page.getByRole('button', { name: '完成回复', exact: true }).click()
      await reply.getByText('外壳已生成。', { exact: true }).waitFor()
      const viewer = reply.getByRole('region', { name: `${name} 的三维预览` })
      const reset = viewer.getByRole('button', { name: '重置视角' })
      const frame = reply.getByTitle(`${name} 的三维预览`, { exact: true })
      const scene = frame.contentFrame()
      const canvas = official ? scene.locator('canvas:visible').first() : viewer.locator('canvas')
      if (official) {
        await canvas.waitFor({ timeout: 45_000 }).catch(async error => {
          const status = await scene.locator('body').innerText({ timeout: 1000 }).catch(() => '')
          throw new Error(`CAD viewer did not show its canvas: ${status}`, { cause: error })
        })
      } else await reset.waitFor()
      await canvas.scrollIntoViewIfNeeded()
      const box = await canvas.boundingBox()
      assert.ok(box && box.width > 200 && box.width <= viewport.width && box.height > 180)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      const screenshot = join(screenshotDirectory, `cad-${theme}.png`)
      const face = scene.getByRole('button', { name: 'Jump to front view' })
      if (official) {
        assert.match(await frame.getAttribute('src'), /^sep-result:\/\/[a-f0-9]{64}\.cad-app\/index\.html$/)
        await face.waitFor({ timeout: 45_000 }).catch(async error => {
          const status = await scene.locator('body').innerText({ timeout: 1000 }).catch(() => '')
          throw new Error(`CAD viewer controls unavailable: ${status}`, { cause: error })
        })
        await scene.getByText('Loading geometry', { exact: true }).waitFor({ state: 'hidden', timeout: 45_000 })
      }
      const initial = await canvas.screenshot({ path: screenshot })
      assert.ok(await paintedCanvasPixels(initial) > 1000, 'the canvas must contain a visible mesh')
      await reply.screenshot({ path: join(screenshotDirectory, `cad-reply-${theme}.png`) })
      if (official) {
        await face.press('Enter')
        await delay(450)
        assert.ok(!initial.equals(await canvas.screenshot()), 'orientation control must change drawn mesh pixels')
      } else {
        const x = box.x + box.width / 2, y = box.y + box.height / 2
        await page.mouse.move(x, y)
        await page.mouse.down()
        await page.mouse.move(x + 45, y - 30, { steps: 6 })
        await page.mouse.up()
        await delay(100)
        const rotated = await canvas.screenshot()
        assert.ok(!initial.equals(rotated), 'drag must change drawn mesh pixels')
        await page.mouse.wheel(0, -260)
        await delay(100)
        const zoomed = await canvas.screenshot()
        assert.ok(!rotated.equals(zoomed), 'wheel must change drawn mesh pixels')
        await reset.click()
        await page.mouse.move(x, y)
        assert.ok(!zoomed.equals(await canvas.screenshot()), 'reset must change drawn mesh pixels')
      }
      assert.equal(await reply.getByText('在 CAD Viewer 中预览 STEP', { exact: true }).count(), 0)
      assert.equal(await reply.locator('a[href*="127.0.0.1:3245"]').count(), 0)
      assert.equal(await card.evaluate(element => Boolean(element.compareDocumentPosition(
        element.closest('[data-run-id]').querySelector('.ent-markdown')) & window.Node.DOCUMENT_POSITION_PRECEDING)), true)
      assert.equal(await electron.evaluate(({ BrowserWindow }) => Reflect.get(BrowserWindow.getAllWindows()[0].webContents, 'resultTestExternalUrl')), undefined)
      assert.equal(new URL(page.url()).origin, origin)
    }
    console.log(`PASS Electron STEP: visible owned model, ${official ? 'official cadgen orientation controls' : 'local rotation, zoom and reset'}, and no external navigation`)
  }
  for (const [theme, viewport] of [['light', { width: 1280, height: 900 }], ['dark', { width: 420, height: 800 }]]) {
    await page.setViewportSize(viewport)
    await page.goto(`${origin}/__result-test?cloud=1${theme === 'dark' ? '&dark=1' : ''}`)
    await resultTrigger.focus()
    await page.keyboard.press('Enter')
    const close = cloudDialog.getByRole('button', { name: '关闭详情面板', exact: true })
    const link = cloudDialog.getByRole('link', { name: '打开在线文档：测试文档.pdf' })
    await link.waitFor()
    assert.equal(await close.evaluate(el => el === document.activeElement), true)
    await page.keyboard.press('Tab')
    assert.equal(await link.evaluate(el => el === document.activeElement && window.getComputedStyle(el).outlineStyle !== 'none'), true)
    assert.equal(await cloudDialog.getByText('1 个文件', { exact: true }).count(), 1)
    assert.equal(await cloudDialog.getByText('暂无产出结果').count(), 0)
    assert.equal(await cloudDialog.locator('.ent-wk-results-content').evaluate(el => el.scrollWidth <= el.clientWidth), true)
    await cloudDialog.screenshot({ path: join(screenshotDirectory, `cloud-document-${theme}.png`) })
    await page.keyboard.press('Enter')
    assert.equal(await electron.evaluate(({ BrowserWindow }) => Reflect.get(BrowserWindow.getAllWindows()[0].webContents, 'resultTestExternalUrl')), 'https://kdocs.cn/l/Pdf1')
    await page.keyboard.press('Shift+Tab')
    assert.equal(await close.evaluate(el => el === document.activeElement), true)
    await page.keyboard.press('Escape')
    assert.equal(await resultTrigger.evaluate(el => el === document.activeElement), true)
  }
  console.log('PASS Electron cloud document: result count, external link, focus, light and narrow dark layouts')
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`${origin}/__result-test`)
  await page.getByRole('button', { name: '查看产出结果', exact: true }).click()
  const inspector = page.locator('.ent-wk-inspector[open]')
  const width = await inspector.evaluate(dialog => dialog.getBoundingClientRect().width)
  assert.ok(width <= 560)
  assert.equal(await inspector.locator('.ent-wk-result-count').innerText(), '3 个文件')
  assert.equal(await inspector.locator('.result-file-card-list').count(), 3)
  assert.equal(await inspector.locator('.result-file-preview').count(), 0)
  assert.equal(await inspector.locator('.ent-wk-inspector-heading').evaluate(el => window.getComputedStyle(el).borderBottomWidth), '0px')
  await mkdir(screenshotDirectory, { recursive: true })
  await inspector.screenshot({ path: join(screenshotDirectory, 'light-list-files.png') })
  await inspector.getByRole('button', { name: /^预览图片/ }).click()
  await inspector.getByRole('button', { name: /^预览视频/ }).click()
  await page.getByRole('img', { name: 'product.png', exact: true }).waitFor()
  await page.waitForFunction(() => document.querySelector('img')?.naturalWidth > 0 && document.querySelector('video')?.readyState >= 2)
  const source = await page.locator('video').getAttribute('src')
  assert.match(source, /^sep-result:\/\/preview\//)
  assert.equal(await page.getByRole('article').count(), 3)
  assert.equal(await page.getByRole('button', { name: /复制路径|预览图片|预览视频/ }).count(), 0)
  const range = await page.evaluate(async url => {
    const partial = await fetch(url, { headers: { Range: 'bytes=0-31' } })
    const invalid = await fetch(url, { headers: { Range: 'bytes=999999-' } })
    return { status: partial.status, length: (await partial.arrayBuffer()).byteLength, contentRange: partial.headers.get('content-range'), invalid: invalid.status }
  }, source)
  assert.deepEqual(range, { status: 206, length: 32, contentRange: 'bytes 0-31/7295', invalid: 416 })
  await page.locator('video').evaluate(async video => { video.muted = true; await video.play() })
  await page.waitForFunction(() => document.querySelector('video').currentTime > 0.2)
  await page.locator('video').evaluate(video => { video.pause(); video.currentTime = 2 })
  await page.waitForFunction(() => Math.abs(document.querySelector('video').currentTime - 2) < 0.1 && !document.querySelector('video').seeking)
  await mkdir(screenshotDirectory, { recursive: true })
  await page.screenshot({ path: join(screenshotDirectory, 'result-files-desktop.png'), fullPage: true })
  const documentCard = inspector.getByRole('article', { name: '产物 brief.md' })
  const previewButton = documentCard.getByRole('button', { name: '预览文档：brief.md' })
  const openTrigger = documentCard.getByRole('button', { name: '选择 brief.md 的打开方式' })
  const openMenu = page.getByRole('menu', { name: '文件打开方式' })
  const previewDialog = page.getByRole('dialog', { name: '文档预览：brief.md' })
  await previewButton.click()
  await previewDialog.getByRole('heading', { name: 'Product brief' }).waitFor()
  await previewDialog.getByRole('button', { name: '关闭文档预览' }).click()
  await openTrigger.press('ArrowDown')
  await openMenu.getByRole('menuitem', { name: '用系统默认应用打开' }).waitFor()
  assert.equal(await openTrigger.getAttribute('aria-expanded'), 'true')
  await page.screenshot({ path: join(screenshotDirectory, 'result-files-open-menu.png'), fullPage: true })
  await page.keyboard.press('Escape')
  await openMenu.waitFor({ state: 'hidden' })
  assert.equal(await openTrigger.evaluate(element => element === document.activeElement), true)
  await openTrigger.click()
  await openMenu.getByRole('menuitem', { name: '用系统默认应用打开' }).click()
  await page.waitForFunction(async () => (await window.resultTest.state()).openCalls.length === 1)
  await page.waitForFunction(() => !document.querySelector('.result-file-open-trigger[aria-busy="true"]'))
  await openTrigger.click()
  await openMenu.getByRole('menuitem', { name: '选择其他应用…' }).click()
  await page.waitForFunction(async () => (await window.resultTest.state()).openCalls.length === 2)
  await page.waitForFunction(() => !document.querySelector('.result-file-open-trigger[aria-busy="true"]'))
  assert.deepEqual(await page.evaluate(() => window.resultTest.state().then(state => state.openCalls)), ['open', 'open-with'].map(action => ({ action, path: join(directory, 'workspace', 'brief.md') })))
  await openTrigger.click()
  await openMenu.getByRole('menuitem', { name: '在宇彤枢云内预览' }).click()
  await previewDialog.getByRole('heading', { name: 'Product brief' }).waitFor()
  await previewDialog.getByRole('button', { name: '关闭文档预览' }).click()
  await page.locator('main.ent-shell').evaluate(element => element.classList.add('dark'))
  await openTrigger.click()
  await openMenu.getByRole('menuitem', { name: '在宇彤枢云内预览' }).waitFor()
  await page.screenshot({ path: join(screenshotDirectory, 'result-files-open-menu-dark.png'), fullPage: true })
  await page.keyboard.press('Escape')
  await page.locator('main.ent-shell').evaluate(element => element.classList.remove('dark'))
  await page.evaluate(() => window.resultTest.secure())
  const resultImage = page.getByRole('img', { name: 'product.png', exact: true })
  const localPage = join(directory, 'file-origin.html')
  await writeFile(localPage, '<!doctype html><title>Result file-origin test</title>')
  const fileOriginResponse = await electron.evaluate(async ({ BrowserWindow }, { path, url }) => {
    const window = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: false, contextIsolation: true } })
    try {
      await window.loadFile(path)
      return await window.webContents.executeJavaScript(`fetch(${JSON.stringify(url)}).then(async response => ({
        ok: response.ok, mime: response.headers.get('Content-Type'), bytes: (await response.arrayBuffer()).byteLength
      }))`)
    } finally { window.destroy() }
  }, { path: localPage, url: await resultImage.getAttribute('src') })
  assert.equal(fileOriginResponse.ok, true)
  assert.equal(fileOriginResponse.mime, 'image/png')
  assert.ok(fileOriginResponse.bytes > 0)
  const arrangementMenu = page.getByRole('menu', { name: '文件操作' })
  const arrangementActions = ['打开文件夹', '在默认应用打开', '复制路径', '另存为']
  await page.getByRole('article', { name: '产物 brief.md' }).getByText('brief.md', { exact: true }).click({ button: 'right' })
  await arrangementMenu.waitFor()
  assert.deepEqual(await arrangementMenu.getByRole('menuitem').allTextContents(), arrangementActions)
  await page.keyboard.press('Escape')
  await assertImageCopy(resultImage, async () => {
    await resultImage.click({ button: 'right' })
    await arrangementMenu.waitFor()
    assert.deepEqual(await arrangementMenu.getByRole('menuitem').allTextContents(), [...arrangementActions, '复制图片'])
    await page.getByRole('menuitem', { name: '复制图片', exact: true }).click()
  })
  const copyPath = async target => {
    const priorClipboard = await electron.evaluate(({ clipboard }) => clipboard.availableFormats().map(format => ({ format, bytes: [...clipboard.readBuffer(format)] })))
    try {
      await electron.evaluate(({ clipboard }) => clipboard.clear())
      await target.click({ button: 'right' })
      await page.getByRole('menuitem', { name: '复制路径', exact: true }).click()
      for (let attempt = 0; attempt < 50; attempt++) {
        const value = await electron.evaluate(({ clipboard }) => clipboard.readText())
        if (value) return value
        await delay(100)
      }
      assert.fail('No path was written to the system clipboard')
    } finally {
      await electron.evaluate(({ clipboard }, previous) => {
        clipboard.clear()
        for (const item of previous) clipboard.writeBuffer(item.format, Buffer.from(item.bytes))
      }, priorClipboard)
    }
  }
  assert.equal(await copyPath(resultImage), join(directory, 'workspace', 'product.png'))
  await page.getByRole('button', { name: '放大查看 product.png', exact: true }).click()
  const imageDialog = page.getByRole('dialog', { name: '图片预览 product.png' })
  const largeImage = imageDialog.getByRole('img', { name: 'product.png', exact: true })
  await imageDialog.locator('button[aria-label="复制图片"]:enabled').waitFor()
  await largeImage.press('Shift+F10')
  await imageDialog.getByRole('menuitem', { name: '复制图片' }).waitFor()
  assert.deepEqual(await imageDialog.getByRole('menuitem').allTextContents(), [...arrangementActions, '复制图片'])
  await page.keyboard.press('Escape')
  assert.equal(await imageDialog.isVisible(), true)
  await assertImageCopy(largeImage, async () => {
    await imageDialog.getByRole('button', { name: '复制图片', exact: true }).click()
  })
  await page.keyboard.press('Escape')
  assert.equal(await page.getByRole('dialog', { name: '图片预览 product.png' }).count(), 0)
  assert.equal(await page.locator('.ent-wk-inspector[open]').count(), 1)
  await page.getByRole('button', { name: '打开 product.png 所在文件夹', exact: true }).click()
  await page.waitForFunction(async () => (await window.resultTest.state()).revealed.length === 1)
  const state = await page.evaluate(() => window.resultTest.state())
  assert.deepEqual(state.revealed, [join(directory, 'workspace', 'product.png')])
  assert.ok(state.requests.some(request => request.range && request.status === 206))
  await page.setViewportSize({ width: 420, height: 800 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await openTrigger.click()
  const menuBounds = await openMenu.boundingBox()
  assert.ok(menuBounds.x >= 0 && menuBounds.x + menuBounds.width <= 420 && menuBounds.y >= 0 && menuBounds.y + menuBounds.height <= 800)
  await page.keyboard.press('Escape')
  await page.screenshot({ path: join(screenshotDirectory, 'result-files-narrow.png'), fullPage: true })
  await page.getByRole('button', { name: '关闭详情面板', exact: true }).click()
  assert.equal(await page.locator('video').count(), 0)
  await page.waitForFunction(async url => (await fetch(url)).status === 404, source)
  await page.getByRole('button', { name: '查看产出结果', exact: true }).click()
  assert.equal(await inspector.locator('.result-file-preview').count(), 0)
  await inspector.getByRole('button', { name: /^预览视频/ }).click()
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2)
  const currentSource = await page.locator('video').getAttribute('src')
  assert.notEqual(currentSource, source)
  for (const dark of [false, true]) {
    const viewport = dark ? { width: 420, height: 800 } : { width: 1280, height: 900 }
    await page.setViewportSize(viewport)
    await page.goto(`${origin}/__result-test?attachments=1${dark ? '&dark=1' : ''}`)
    await page.evaluate(() => window.resultTest.secure())
    const draft = page.locator('.ent-attachment-list-tiles')
    const history = page.locator('.ent-message-attachments')
    for (const files of [draft, history]) {
      const image = files.getByRole('button', { name: '查看图片：product.png' })
      await image.locator('img').evaluate(element => element.decode())
      await image.click()
      const imageDialog = page.getByRole('dialog', { name: '图片预览：product.png' })
      await imageDialog.getByRole('button', { name: '放大图片' }).click()
      assert.match(await imageDialog.innerText(), /100%/)
      if (dark && files === history) await assertImageCopy(imageDialog.locator('img'), () => imageDialog.getByRole('button', { name: '复制图片', exact: true }).click())
      await page.keyboard.press('Escape')
      await imageDialog.waitFor({ state: 'hidden' })
      assert.equal(await image.evaluate(element => element === document.activeElement), true)

      const trigger = files.getByRole('button', { name: '查看视频：product.mp4' })
      assert.equal(await page.locator('video').count(), 0)
      await trigger.click()
      const dialog = page.getByRole('dialog', { name: '视频预览：product.mp4' })
      const video = dialog.locator('video')
      await page.waitForFunction(() => document.querySelector('dialog[open] video')?.readyState >= 2)
      const bounds = await dialog.boundingBox()
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= viewport.width && bounds.y >= 0 && bounds.y + bounds.height <= viewport.height)
      assert.equal(await video.evaluate(element => element.paused && element.controls), true)
      await video.evaluate(element => element.play())
      await page.waitForFunction(() => document.querySelector('dialog[open] video')?.currentTime > 0.2)
      await video.evaluate(element => { element.pause(); element.currentTime = 2 })
      await page.waitForFunction(() => {
        const player = document.querySelector('dialog[open] video')
        return player && !player.seeking && Math.abs(player.currentTime - 2) < 0.1
      })
      if (files === draft) await page.screenshot({ path: join(screenshotDirectory, `attachment-playback-${dark ? 'dark' : 'light'}.png`) })
      const url = await video.getAttribute('src')
      await page.keyboard.press('Escape')
      await video.waitFor({ state: 'detached' })
      assert.equal(await trigger.evaluate(element => element === document.activeElement), true)
      await page.waitForFunction(async url => (await fetch(url)).status === 404, url)

      const audioTrigger = files.getByRole('button', { name: '试听音频：interview.wav' })
      await audioTrigger.click()
      const audioDialog = page.getByRole('dialog', { name: '音频预览：interview.wav' })
      const audio = audioDialog.locator('audio')
      await page.waitForFunction(() => document.querySelector('dialog[open] audio')?.readyState >= 2)
      const audioBounds = await audioDialog.boundingBox()
      assert.ok(audioBounds && audioBounds.height < 230 && audioBounds.x >= 0 && audioBounds.x + audioBounds.width <= viewport.width)
      const audioUrl = await audio.getAttribute('src')
      assert.match(audioUrl, /^sep-result:\/\/preview\//)
      assert.equal(await audio.evaluate(element => element.paused && element.controls && element.duration === 3), true)
      assert.equal(await audio.getAttribute('controlslist'), files === draft ? 'nodownload' : null)
      await audio.evaluate(element => element.play())
      await page.waitForFunction(() => document.querySelector('dialog[open] audio')?.currentTime > 0.2)
      await audio.evaluate(element => { element.pause(); element.currentTime = 2 })
      await page.waitForFunction(() => {
        const player = document.querySelector('dialog[open] audio')
        return player && !player.seeking && Math.abs(player.currentTime - 2) < 0.1
      })
      if (files === draft) await page.screenshot({ path: join(screenshotDirectory, `attachment-audio-${dark ? 'dark' : 'light'}.png`) })
      await page.keyboard.press('Escape')
      await audio.waitFor({ state: 'detached' })
      assert.equal(await audioTrigger.evaluate(element => element === document.activeElement), true)
      await page.waitForFunction(async src => (await fetch(src)).status === 404, audioUrl)

      const pdfTrigger = files.getByRole('button', { name: '预览文档：summary.pdf' })
      await pdfTrigger.click()
      const pdf = page.getByRole('dialog', { name: '文档预览：summary.pdf' })
      await pdf.locator('canvas').waitFor()
      await page.waitForFunction(() => {
        const canvas = document.querySelector('dialog[open] canvas')
        if (!canvas) return false
        const [r, g, b, a] = canvas.getContext('2d').getImageData(canvas.width / 2, canvas.height * 0.55, 1, 1).data
        return a === 255 && r < g && g < b
      })
      assert.equal(await pdf.getByRole('button', { name: '文件操作' }).count(), files === draft ? 0 : 1)
      await pdf.getByText(files === draft ? '待发送附件' : '对话原附件').waitFor()
      if (files === draft) await page.screenshot({ path: join(screenshotDirectory, `attachment-pdf-${dark ? 'dark' : 'light'}.png`) })
      await page.keyboard.press('Escape')
      await pdf.waitFor({ state: 'detached' })
      assert.equal(await pdfTrigger.evaluate(element => element === document.activeElement), true)

      await files.getByRole('button', { name: '预览文档：sales.xlsx' }).click()
      const sheet = page.getByRole('dialog', { name: '文档预览：sales.xlsx' })
      const sheetContent = sheet.locator('iframe').contentFrame()
      await sheetContent.getByRole('cell', { name: 'Revenue', exact: true }).waitFor()
      await sheetContent.getByRole('cell', { name: '42', exact: true }).waitFor()
      await sheet.getByRole('button', { name: '关闭文档预览' }).click()
      if (process.env.SEP_RESULT_TEST_LARGE_WORKBOOK) {
        await files.getByRole('button', { name: '预览文档：large.xlsx' }).click()
        const large = page.getByRole('dialog', { name: '文档预览：large.xlsx' })
        await large.getByText(/前 100 行、24 列/).waitFor()
        const rows = large.locator('iframe').contentFrame().locator('tr')
        await rows.first().waitFor()
        assert.ok(await rows.count() <= 100)
        assert.equal(await large.getByRole('button', { name: '文件操作' }).count(), files === draft ? 0 : 1)
        if (files === draft) await page.screenshot({ path: join(screenshotDirectory, `attachment-large-xlsx-${dark ? 'dark' : 'light'}.png`) })
        await large.getByRole('button', { name: '关闭文档预览' }).click()
      }
      await files.getByRole('button', { name: '预览文档：brief.md' }).click()
      const markdown = page.getByRole('dialog', { name: '文档预览：brief.md' })
      await markdown.getByRole('heading', { name: 'Product brief' }).waitFor()
      await markdown.getByRole('button', { name: '关闭文档预览' }).click()
      assert.equal(await files.getByRole('button', { name: '预览文档：bundle.zip' }).count(), 0)
    }
    assert.equal(await draft.getByRole('button', { name: '查看视频：brief.md' }).count(), 0)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  }
  await page.getByRole('button', { name: '移除 product.mp4' }).click()
  await page.locator('.ent-attachment-list-tiles').getByRole('button', { name: '查看视频：product.mp4' }).waitFor({ state: 'detached' })
  await page.locator('.ent-message-attachments').getByRole('button', { name: '查看视频：product.mp4' }).waitFor()
  await page.goto(`${origin}/__result-test?local-video=1`)
  await page.setViewportSize({ width: 1280, height: 900 })
  const localCard = page.locator('.ent-conversation-results article').filter({ hasText: 'local-edit.mp4' })
  const localVideo = localCard.locator('video')
  await page.waitForFunction(() => document.querySelector('.ent-conversation-results video')?.readyState >= 2)
  const localSource = await localVideo.getAttribute('src')
  assert.match(localSource, /^sep-result:\/\/preview\//)
  if (process.env.SEP_RESULT_TEST_LOCAL_VIDEO) {
    const expected = createHash('sha256').update(await readFile(process.env.SEP_RESULT_TEST_LOCAL_VIDEO)).digest('hex')
    const actual = await page.evaluate(async url => {
      const bytes = await (await fetch(url)).arrayBuffer()
      const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
      return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
    }, localSource)
    assert.equal(actual, expected, 'the conversation card must serve the exact saved MP4')
  }
  await localVideo.evaluate(async video => { video.muted = true; await video.play() })
  await page.waitForFunction(() => document.querySelector('.ent-conversation-results video')?.currentTime > 0.2)
  await localVideo.evaluate(video => { video.pause(); video.currentTime = 1.2 })
  await page.waitForFunction(() => {
    const video = document.querySelector('.ent-conversation-results video')
    return video && !video.seeking && Math.abs(video.currentTime - 1.2) < 0.1
  })
  await localCard.screenshot({ path: join(screenshotDirectory, 'conversation-local-video.png') })
  const { duration, videoWidth, videoHeight } = await localVideo.evaluate(video => ({
    duration: video.duration, videoWidth: video.videoWidth, videoHeight: video.videoHeight,
  }))
  const releasesBeforeOpening = await page.evaluate(async () => (await window.resultTest.state()).releasedPreviews.length)
  await resultTrigger.click()
  const localResult = cloudDialog.getByRole('article', { name: '产物 local-edit.mp4', exact: true })
  await localResult.getByText(`MP4 视频 · ${Number(duration.toFixed(3))}秒 · ${videoWidth}×${videoHeight}`, { exact: true }).waitFor()
  await page.waitForFunction(async count => (await window.resultTest.state()).releasedPreviews.length >= count + 2, releasesBeforeOpening)
  const damagedResult = cloudDialog.getByRole('article', { name: '产物 damaged-edit.mp4', exact: true })
  assert.equal(await damagedResult.locator('small').textContent(), 'MP4 视频')
  assert.equal(await damagedResult.getByRole('alert').count(), 0)
  const localResultPreview = localResult.getByRole('button', { name: '预览视频：local-edit.mp4', exact: true })
  assert.equal(await localResult.locator('video').count(), 0)
  await cloudDialog.screenshot({ path: join(screenshotDirectory, 'local-video-details.png') })
  await localResultPreview.focus()
  await localResultPreview.press('Enter')
  const inlineResultVideo = localResult.locator('video')
  await inlineResultVideo.evaluate(async video => { video.muted = true; await video.play() })
  await page.waitForFunction(() => document.querySelector('.ent-wk-inspector[open] video')?.currentTime > 0.2)
  const previewHash = url => page.evaluate(async source => {
    const bytes = await (await fetch(source)).arrayBuffer()
    const hash = await crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('')
  }, url)
  assert.equal(await previewHash(await inlineResultVideo.getAttribute('src')), await previewHash(localSource))
  await localResult.getByRole('button', { name: '收起视频：local-edit.mp4', exact: true }).click()
  await inlineResultVideo.waitFor({ state: 'detached' })
  await damagedResult.getByRole('button', { name: '预览视频：damaged-edit.mp4', exact: true }).click()
  await damagedResult.getByRole('alert').getByText('媒体无法显示，请重试或打开所在文件夹查看。').waitFor()
  console.log('PASS Electron local video result: metadata before playback, corrupt-file fallback, preview release and playback')
  await page.goto(`${origin}/__result-test?conversation=1`)
  await page.setViewportSize({ width: 1280, height: 900 })
  const inlineResults = page.locator('.ent-conversation-results')
  await inlineResults.locator('img').waitFor()
  await page.waitForFunction(() => document.querySelector('.ent-conversation-results img')?.naturalWidth > 0 && document.querySelector('.ent-conversation-results video')?.readyState >= 2)
  assert.equal(await inlineResults.locator('.result-file-card').count(), 2)
  const inlineSource = await inlineResults.locator('video').getAttribute('src')
  await page.evaluate(() => window.resultTest.secure())
  const inlineImage = inlineResults.locator('img')
  await assertImageCopy(inlineImage, async () => {
    await inlineImage.click({ button: 'right' })
    assert.equal(await inlineResults.getByRole('menuitem', { name: '添加到对话框', exact: true }).isEnabled(), true)
    await inlineResults.getByRole('menuitem', { name: '复制图片', exact: true }).click()
  })
  await inlineResults.locator('video').hover()
  // Chromium's native media buttons live in a user-agent shadow root.
  const cdp = await page.context().newCDPSession(page)
  const toggleNativeFullscreen = async () => {
    await inlineResults.locator('video').hover()
    const tree = await cdp.send('DOM.getDocument', { depth: -1, pierce: true })
    const fullscreenButtons = []
    const visit = node => {
      if (node.attributes?.includes('-webkit-media-controls-fullscreen-button')
        && !node.attributes.includes('display: none;')) fullscreenButtons.push(node.backendNodeId)
      for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) visit(child)
    }
    visit(tree.root)
    assert.ok(fullscreenButtons.length > 0, 'native video controls must expose their fullscreen button')
    const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: fullscreenButtons[0] })
    await page.mouse.click((model.border[0] + model.border[4]) / 2, (model.border[1] + model.border[5]) / 2)
  }
  await toggleNativeFullscreen()
  await page.waitForFunction(() => document.fullscreenElement?.tagName === 'VIDEO', null, { timeout: 5000 })
  await inlineResults.locator('video').evaluate(async video => { video.muted = true; await video.play() })
  await page.waitForFunction(() => document.fullscreenElement.currentTime > 0.2)
  await inlineResults.locator('video').evaluate(video => video.pause())
  await page.screenshot({ path: join(screenshotDirectory, 'conversation-video-fullscreen.png') })
  await toggleNativeFullscreen()
  await page.waitForFunction(() => document.fullscreenElement === null)
  await cdp.detach()
  await page.screenshot({ path: join(screenshotDirectory, 'conversation-inline-results.png'), fullPage: true })
  await page.getByRole('button', { name: '查看产出结果', exact: true }).click()
  const resultDialog = page.locator('.ent-wk-inspector')
  const resultCards = resultDialog.locator('.result-file-card')
  const resultVideo = resultDialog.locator('video')
  const imageResults = resultDialog.getByRole('region', { name: '图片成果', exact: true })
  const videoResults = resultDialog.getByRole('region', { name: '视频成果', exact: true })
  await imageResults.getByRole('alert').filter({ hasText: /部分图片未生成成功.*第 2 项：生成内容被审核拒绝.*已生成的成果可继续使用/ }).waitFor({ timeout: 8_000 })
  await imageResults.getByRole('alert').filter({ hasText: /图片生成失败.*第 1 项：生成供应商当前繁忙/ }).waitFor({ timeout: 8_000 })
  await videoResults.getByRole('alert').filter({ hasText: /部分视频未生成成功.*第 2 项：生成供应商响应超时.*已生成的成果可继续使用/ }).waitFor({ timeout: 8_000 })
  await videoResults.getByRole('alert').filter({ hasText: /^视频生成失败：生成内容未通过安全审核/ }).waitFor({ timeout: 8_000 })
  assert.equal(await imageResults.getByRole('alert').count(), 2)
  assert.equal(await videoResults.getByRole('alert').count(), 2)
  assert.doesNotMatch(await resultDialog.innerText(), /ContentModerationFailed|UPSTREAM_FAILED|fixture-private-provider-detail|正在下载|保存失败|没有取得更具体的原因/)
  assert.equal(await resultDialog.locator('.result-file-preview').count(), 0)
  await resultDialog.getByRole('button', { name: /^预览图片/ }).click()
  await resultDialog.getByRole('button', { name: /^预览视频/ }).click()
  await page.waitForFunction(() => document.querySelector('.ent-wk-inspector .result-file-card img')?.naturalWidth > 0 && document.querySelector('.ent-wk-inspector video')?.readyState >= 2)
  assert.equal(await resultCards.count(), 2)
  assert.equal(await resultDialog.getByRole('button', { name: /^(预览|导出)(视频|图片)?/ }).count(), 0)
  assert.equal(await resultVideo.evaluate(video => video.paused && video.currentTime === 0), true)
  await resultVideo.scrollIntoViewIfNeeded()
  const bounds = await resultVideo.boundingBox()
  assert.ok(bounds)
  const frame = await page.screenshot({ clip: { x: bounds.x + bounds.width / 2 - 4, y: bounds.y + bounds.height / 2 - 4, width: 8, height: 8 } })
  const visibleFrame = await electron.evaluate(({ nativeImage }, base64) => {
    const pixels = nativeImage.createFromBuffer(Buffer.from(base64, 'base64')).toBitmap()
    let colored = 0
    for (let offset = 0; offset < pixels.length; offset += 4) {
      if (Math.max(pixels[offset], pixels[offset + 1], pixels[offset + 2]) - Math.min(pixels[offset], pixels[offset + 1], pixels[offset + 2]) > 20) colored++
    }
    return colored > pixels.length / 8
  }, frame.toString('base64'))
  assert.equal(visibleFrame, true, 'historical conversation video must paint its first frame before playback')
  await page.screenshot({ path: join(screenshotDirectory, 'result-files-conversation.png'), fullPage: true })
  const conversationSource = await resultVideo.getAttribute('src')
  await resultVideo.evaluate(async video => { video.muted = true; await video.play() })
  await page.waitForFunction(() => document.querySelector('.ent-wk-inspector video').currentTime > 0.2)
  await resultVideo.evaluate(video => { video.pause(); video.currentTime = 2 })
  await page.waitForFunction(() => Math.abs(document.querySelector('.ent-wk-inspector video').currentTime - 2) < 0.1 && !document.querySelector('.ent-wk-inspector video').seeking)
  assert.equal(await resultCards.nth(1).locator('video').count(), 1)
  const videoFolder = resultCards.nth(1).getByRole('button', { name: /所在文件夹/ })
  await videoFolder.click()
  let conversationState = await page.evaluate(() => window.resultTest.state())
  for (let attempt = 0; attempt < 50 && conversationState.revealed.at(-1) !== conversationState.videoPath; attempt++) {
    await delay(100)
    conversationState = await page.evaluate(() => window.resultTest.state())
  }
  assert.equal(conversationState.revealed.at(-1), conversationState.videoPath)
  assert.ok(conversationState.revealCalls.some(input => input.jobId === 'video-job' && input.outputId === 'video-output-1'))
  const copiedVideo = await copyPath(resultVideo)
  const savedVideo = relative(join(directory, 'generated'), copiedVideo)
  assert.ok(isAbsolute(copiedVideo) && !isAbsolute(savedVideo) && !savedVideo.startsWith(`..${sep}`))
  assert.match(savedVideo.split(sep)[0], /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(copiedVideo, conversationState.revealed.at(-1))
  assert.equal(copiedVideo, conversationState.videoPath, 'the clipboard must contain the path of the actual generated video')
  await resultCards.nth(0).getByRole('button', { name: /放大查看/ }).click()
  const conversationPreview = page.locator('.result-image-dialog[open]')
  await assertImageCopy(conversationPreview.locator('img'), async () => {
    await conversationPreview.locator('img').click({ button: 'right' })
    await conversationPreview.getByRole('menuitem', { name: '复制图片', exact: true }).click()
  })
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('.ent-wk-inspector[open]').count(), 1)
  await page.setViewportSize({ width: 420, height: 800 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.screenshot({ path: join(screenshotDirectory, 'result-files-conversation-narrow.png'), fullPage: true })
  await page.getByRole('button', { name: '关闭详情面板', exact: true }).click()
  assert.equal(await resultVideo.count(), 0)
  assert.equal(await inlineResults.locator('video').count(), 1)
  assert.equal(await page.evaluate(async url => (await fetch(url)).status, inlineSource), 200)
  await page.waitForFunction(async url => (await fetch(url)).status === 404, conversationSource)
  await page.getByRole('button', { name: '查看产出结果', exact: true }).click()
  await resultDialog.getByRole('button', { name: /^预览视频/ }).click()
  await page.waitForFunction(() => document.querySelector('.ent-wk-inspector video')?.readyState >= 2)
  assert.equal(await resultDialog.getByRole('alert').count(), 4, 'persisted errors survive reopening the results panel')
  const finalSource = await resultVideo.getAttribute('src')
  await page.evaluate(() => window.resultTest.logout())
  assert.equal(await page.evaluate(async url => (await fetch(url)).status, finalSource), 404)
  for (const [kind, label] of [['image', '图片'], ['video', '视频']]) {
    await page.goto(`${origin}/__result-test?replay=${kind}`)
    const banner = page.locator('[aria-label="任务失败"]')
    await banner.getByText(/媒体提交结果尚未确认.*勿重复提交/).waitFor()
    await page.locator('.ent-conversation-status').getByText(/勿重复提交/).waitFor()
    await page.locator('.ent-conversation-queue > summary').click()
    assert.equal(await page.getByRole('button', { name: /重试任务|重试并继续|重建会话并继续|重新执行/ }).count(), 0)
    await banner.getByRole('button', { name: '查看原任务', exact: true }).click()
    const warning = inspector.locator('.media-submission-notice')
    await warning.getByText(`${label}提交结果尚未确认`, { exact: true }).waitFor()
    assert.match(await warning.getByRole('alert').innerText(), /核实前请勿重复提交/)
    assert.equal(await inspector.locator('.artifact-section, .ent-wk-results-empty').count(), 0)
    if (await warning.locator('summary').count()) {
      assert.equal(await warning.locator('details').evaluate(details => details.open), false)
      await warning.locator('summary').click()
      assert.equal(await warning.locator('details').evaluate(details => details.open), true)
    }
    await inspector.screenshot({ path: join(screenshotDirectory, `light-list-unconfirmed-${kind}.png`) })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  }
  await page.goto(`${origin}/__result-test?empty=1&dark=1`)
  await page.getByRole('button', { name: '查看产出结果', exact: true }).click()
  await inspector.getByText('暂无产出结果', { exact: true }).waitFor()
  assert.equal(await inspector.locator('.media-results-compact, .result-file-card, .ent-wk-result-count').count(), 0)
  assert.equal(await inspector.locator('.ent-wk-results-content').evaluate(el => el.scrollWidth <= el.clientWidth), true)
  await inspector.screenshot({ path: join(screenshotDirectory, 'light-list-empty-dark.png') })
  assert.deepEqual((await page.evaluate(() => window.resultTest.state())).blockedRequests, [])
  assert.deepEqual(errors, [])
  console.log('PASS Electron attachments: draft and history PDF, XLSX, image, MP4 and WAV previews, playback, seek, focus and revocation')
  console.log('PASS Electron results: native image copy, file-origin reads, preview, playback, Range, reveal, narrow layout, release and logout; no generation requests')
} catch (error) {
  console.error({ errors, loadFailures })
  const page = electron?.windows()[0]
  if (page) console.error((await page.locator('body').innerText()).slice(0, 2500))
  throw error
} finally {
  await electron?.close()
  await server?.close()
  if (listener?.listening) await new Promise((done, reject) => listener.close(error => error ? reject(error) : done()))
  await rm(directory, { recursive: true, force: true })
}
