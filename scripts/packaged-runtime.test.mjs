import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finished } from 'node:stream/promises'
import { test } from 'node:test'
import { createPackageWithOptions } from '@electron/asar'
import { resolveConfig } from 'electron-vite'
import { build } from 'vite'
import { verifyAfterPack, verifyPackagedRuntime } from './verify-packaged-runtime.mjs'
import { verifyPackagedDependencies } from './verify-packaged-dependencies.mjs'

const provider = '@earendil-works/pi-ai'
const require = createRequire(import.meta.url)
const workbookBundle = 'exceljs/dist/exceljs.min.js'
const wangdiantongWorkspace = `
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
export class WangdiantongWorkspace {
  constructor(options) { this.options = options }
  async state(owner) { return { status: await this.options.store.read(owner) ? 'connected' : 'disconnected' } }
  async connect(owner) {
    await this.options.request('http://example.invalid/?method=setting.Warehouse.queryWarehouse', { method: 'POST' })
    await this.options.store.write(owner, {})
  }
  async binding() {
    return { commands: [{ execute: async (args, _workspace, _signal, _scheduled, output) => {
      if (output) {
        const workbook = new (require('${workbookBundle}').Workbook)()
        workbook.addWorksheet('业务明细').getCell('A1').value = 'packaged-inventory-probe'
        await output.publish(JSON.parse(args[1]).filename + '.xlsx', new Uint8Array(await workbook.xlsx.writeBuffer()))
      }
      return { text: JSON.stringify({ summary: { alerts: 1 } }), isError: false }
    } }] }
  }
}`
const preview = `{ kind: 'html', sections: [{ title: 'Probe', html: '<td>packaged-xlsx-probe</td>' }, { title: 'Empty', html: '<p>空工作表</p>' }] }`
const documentWorker = `
process.parentPort.on('message', ({ data }) => {
  if (data.format === 'xlsx') { process.parentPort.postMessage(${preview}); return }
  if (data.xlsx?.operation === 'xlsx_analyze') {
    process.parentPort.postMessage({ result: { operation: 'xlsx_analyze', scannedRows: 8001, emptyRows: 7999, includedRows: 2, total: 11, groups: [{ key: ['001'], count: 2, sum: 11 }] } })
    return
  }
  const valid = data.extract && data.mediaType.endsWith('spreadsheetml.sheet') &&
    data.bytes instanceof Uint8Array && data.bytes[0] === 0x50 && data.bytes[1] === 0x4b
  process.parentPort.postMessage(valid ? { status: 'ready', text: 'A1: packaged-xlsx-probe' } : { error: 'INVALID_INPUT' })
})`

async function fixture(t, { nested = false, version = '0.83.0', source = 'export function streamSimple() {}', dependency = 'production', taskWorker = true,
  documentSource = documentWorker, browser = 'ready', pdfSource = 'export function renderMarkdownPdf() {}', nestedPdfMessage = false,
  wangdiantongSource = wangdiantongWorkspace, reportWorkbook = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'sep-packaged-runtime-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const app = join(directory, 'app')
  const providerRoot = join(app, 'node_modules', ...(nested ? ['@earendil-works/pi-coding-agent', 'node_modules'] : []), provider)
  await mkdir(join(app, 'out/main/chunks'), { recursive: true })
  await mkdir(join(providerRoot, 'dist/api'), { recursive: true })
  await writeFile(join(app, 'package.json'), JSON.stringify({
    name: 'runtime-fixture', version: '0.2.0', type: 'module',
    [dependency === 'production' ? 'dependencies' : 'devDependencies']: { [provider]: '0.83.0' },
  }))
  if (taskWorker) await writeFile(join(app, 'out/main/chunks/pi-task-worker-fixture.js'), 'export {}')
  if (pdfSource !== null) await writeFile(join(app, 'out/main/chunks/pdf-export-fixture.js'), pdfSource)
  if (wangdiantongSource !== null) await writeFile(join(app, 'out/main/chunks/wangdiantong-workspace-fixture.js'), wangdiantongSource)
  if (reportWorkbook) {
    await mkdir(join(app, 'node_modules/exceljs/dist'), { recursive: true })
    await copyFile(require.resolve(workbookBundle), join(app, 'node_modules', workbookBundle))
  }
  if (nestedPdfMessage) {
    for (const name of ['hast-util-to-jsx-runtime', 'vfile/node_modules/vfile-message']) {
      const root = join(app, 'node_modules', name)
      await mkdir(root, { recursive: true })
      await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', exports: './index.js' }))
      await writeFile(join(root, 'index.js'), name === 'hast-util-to-jsx-runtime' ? "import 'vfile-message'" : 'export {}')
    }
  }
  await writeFile(join(app, 'out/main/document-preview-worker.js'), documentSource)
  await writeFile(join(providerRoot, 'package.json'), JSON.stringify({
    name: provider, version, type: 'module',
    exports: { './api/*': { import: './dist/api/*.js' } },
  }))
  await writeFile(join(providerRoot, 'dist/api/openai-responses.js'), source)
  const mcpRoot = join(app, 'node_modules/@playwright/mcp')
  const browserCore = join(mcpRoot, 'node_modules/playwright-core')
  await mkdir(browserCore, { recursive: true })
  await writeFile(join(mcpRoot, 'package.json'), JSON.stringify({ exports: { '.': './index.js', './package.json': './package.json' } }))
  await writeFile(join(mcpRoot, 'index.js'), 'exports.createConnection = () => {}')
  await writeFile(join(mcpRoot, 'cli.js'), 'module.exports = {}')
  if (browser !== 'missing-core') await writeFile(join(browserCore, 'index.js'), 'exports.chromium = { launchServer() {} }')
  const resources = join(directory, 'resources')
  await mkdir(resources)
  const archive = join(resources, 'app.asar')
  const output = await createPackageWithOptions(app, archive, browser === 'packed-only' ? {} : { unpack: '**/node_modules/@playwright/mcp/**' })
  await finished(output)
  return { archive, directory, resources }
}

test('the production main build names the actual Pi worker chunk for the ASAR probe', async () => {
  const { config } = await resolveConfig({}, 'build', 'production')
  const result = await build({ ...config.main, logLevel: 'error', build: { ...config.main.build, write: false } })
  const chunks = [result].flat().flatMap(bundle => bundle.output).filter(file => file.type === 'chunk')
  const workers = chunks.filter(chunk => chunk.moduleIds.some(id => id.replaceAll('\\', '/').endsWith('/electron/pi/sdk/pi-task-worker.ts')))
  assert.equal(workers.length, 1)
  assert.match(workers[0].fileName, /^chunks\/pi-task-worker-[^/]+\.js$/)
})

test('rejects an archive without the Pi worker chunk', async t => {
  const { archive } = await fixture(t, { taskWorker: false })
  await assert.rejects(verifyPackagedRuntime(archive), /Missing packaged Pi task worker/)
})

test('imports a packaged provider with Electron, including Chinese and spaced archive paths', async t => {
  const { archive, directory } = await fixture(t)
  const destination = join(directory, '\u5ba2\u6237\u7aef with spaces')
  await mkdir(destination)
  const moved = join(destination, 'app.asar')
  await rename(archive, moved)
  await rename(`${archive}.unpacked`, `${moved}.unpacked`)
  const result = await verifyPackagedRuntime(moved)
  assert.equal(result.version, '0.2.0')
  assert.equal(result.module, `${provider}/api/openai-responses`)
  assert.equal(result.wangdiantong, 'ready')
  assert.equal(result.browser, 'ready')
  assert.equal(result.xlsx, 'ready')
  assert.equal(result.xlsxAnalysis, 'ready')
  assert.equal(result.pdf, 'ready')
  assert.match(result.electron, /^33\./)
})

test('rejects a browser runtime with a missing engine or a missing unpacked CLI', async t => {
  const noEngine = await fixture(t, { browser: 'missing-core' })
  await assert.rejects(verifyPackagedRuntime(noEngine.archive), /Cannot find module 'playwright-core'|Packaged browser dependency resolved outside app\.asar: playwright-core/)
  const packedOnly = await fixture(t, { browser: 'packed-only' })
  await assert.rejects(verifyPackagedRuntime(packedOnly.archive), /Missing unpacked browser runtime file/)
})

test('rejects the released nested-only dependency layout even when development has a root copy', async t => {
  const { archive } = await fixture(t, { nested: true })
  await assert.rejects(verifyPackagedRuntime(archive), /Missing packaged runtime dependency/)
})

test('rejects missing transitive imports rather than only checking package presence', async t => {
  const { archive } = await fixture(t, { source: "import 'missing-packaged-transport'; export function streamSimple() {}" })
  await assert.rejects(verifyPackagedRuntime(archive), /Packaged runtime import failed[\s\S]*missing-packaged-transport/)
})

test('rejects ESM dependencies that are only available next to the archive', async t => {
  const { archive, resources } = await fixture(t, {
    source: "import 'esm-outside-probe'; export function streamSimple() {}",
  })
  const outside = join(resources, 'node_modules', 'esm-outside-probe')
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'package.json'), JSON.stringify({ type: 'module', exports: './index.js' }))
  await writeFile(join(outside, 'index.js'), 'export {}')
  await assert.rejects(verifyPackagedRuntime(archive), /Packaged ESM dependency resolved outside app.asar: esm-outside-probe/)
})

test('checks each caller for sibling-only dependencies, version conflicts and missing unpacked files', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sep-asar-dependencies-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const app = join(directory, 'app')
  const archive = join(directory, 'app.asar')
  const manifest = async (relative, metadata) => {
    const target = join(app, relative)
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'package.json'), JSON.stringify(metadata))
  }
  await manifest('', { dependencies: { caller: '1.0.0' } })
  await manifest('node_modules/caller', {
    version: '1.0.0', dependencies: { shared: '^1.0.0', '@types/fixture': '1.0.0' },
    optionalDependencies: { 'other-platform': '1.0.0' },
  })
  await manifest('node_modules/sibling/node_modules/shared', { version: '1.0.0' })
  await finished(await createPackageWithOptions(app, archive, {}))
  assert.throws(() => verifyPackagedDependencies(archive), /caller -> shared@\^1\.0\.0: no package visible/)

  await manifest('node_modules/shared', { version: '2.0.0' })
  const wrongVersion = join(directory, 'wrong-version.asar')
  await finished(await createPackageWithOptions(app, wrongVersion, {}))
  assert.throws(() => verifyPackagedDependencies(wrongVersion), /resolved version 2\.0\.0/)

  await manifest('node_modules/shared', { version: '1.1.0' })
  const ready = join(directory, 'ready.asar')
  await writeFile(join(app, 'native.node'), 'test binary')
  await finished(await createPackageWithOptions(app, ready, { unpack: '**/*.node' }))
  assert.equal(verifyPackagedDependencies(ready).edges, 2)
  await rm(join(ready + '.unpacked', 'native.node'))
  assert.throws(() => verifyPackagedDependencies(ready), /native\.node: missing/)
})

test('resolves actual ESM and CJS entry files from their ASAR callers without executing them', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sep-asar-imports-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const app = join(directory, 'app')
  const add = async (path, content) => {
    await mkdir(join(app, path, '..'), { recursive: true })
    await writeFile(join(app, path), typeof content === 'string' ? content : JSON.stringify(content))
  }
  const pack = async name => {
    const archive = join(directory, name + '.asar')
    await finished(await createPackageWithOptions(app, archive, {}))
    return archive
  }
  await add('package.json', { dependencies: { 'cron-parser': '1.0.0' }, optionalDependencies: { darwinOnly: '*' } })
  await add('out/main/index.js', `
    import { createRequire } from 'node:module'
    import 'cron-parser'
    export * from 'dual'
    const require$1 = createRequire(import.meta.url)
    require$1('dual')
    require('folder')
    // require('not-a-dependency')
    throw new Error("import('not-code')")
  `)
  await add('out/main/chunks/job.js', "import('@scope/sub/jobs/x')")
  await add('node_modules/cron-parser/package.json', { version: '1.0.0', main: 'dist/index.js' })
  await add('node_modules/dual/package.json', { exports: { import: './esm.mjs', require: './cjs.cjs' } })
  await add('node_modules/dual/esm.mjs', '')
  await add('node_modules/folder/package.json', { main: 'lib' })
  await add('node_modules/folder/lib/index.js', '')
  await add('node_modules/@scope/sub/package.json', { exports: { './jobs/*': { import: './lib/*.js' } } })
  const broken = await pack('broken')
  assert.throws(() => verifyPackagedDependencies(broken), error => {
    assert.match(error.message, /out\/main\/index.js -> import cron-parser:/)
    assert.match(error.message, /out\/main\/index.js -> require dual:/)
    assert.match(error.message, /out\/main\/chunks\/job.js -> import @scope\/sub\/jobs\/x:/)
    return true
  })
  await add('node_modules/cron-parser/dist/index.js', '')
  await add('node_modules/dual/cjs.cjs', '')
  await add('node_modules/@scope/sub/lib/x.js', '')
  const ready = await pack('ready')
  assert.equal(verifyPackagedDependencies(ready).edges, 1)
  await add('out/preload/index.cjs', "require('outside')")
  await mkdir(join(directory, 'node_modules/outside'), { recursive: true })
  await writeFile(join(directory, 'node_modules/outside/index.js'), '')
  const outside = await pack('outside')
  assert.throws(() => verifyPackagedDependencies(outside), /require outside: resolved outside app\.asar/)
})

test('rejects missing PDF chunks, exports and transitive dependencies', async t => {
  const missing = await fixture(t, { pdfSource: null })
  await assert.rejects(verifyPackagedRuntime(missing.archive), /Missing packaged PDF export module/)
  const broken = await fixture(t, { pdfSource: 'export const renderMarkdownPdf = undefined' })
  await assert.rejects(verifyPackagedRuntime(broken.archive), /Missing packaged PDF export function/)
  // Reproduce the released sibling-only layout, despite a root copy in development.
  const transitive = await fixture(t, { nestedPdfMessage: true,
    pdfSource: "import 'hast-util-to-jsx-runtime'; export function renderMarkdownPdf() {}" })
  await assert.rejects(verifyPackagedRuntime(transitive.archive), /Packaged runtime import failed[\s\S]*vfile-message/)
})

test('rejects missing Wangdiantong modules, eager ExcelJS loads and broken report exports', async t => {
  const missing = await fixture(t, { wangdiantongSource: null })
  await assert.rejects(verifyPackagedRuntime(missing.archive), /Missing packaged Wangdiantong module/)
  const eager = await fixture(t, { wangdiantongSource: `${wangdiantongWorkspace}\nrequire('${workbookBundle}')` })
  await assert.rejects(verifyPackagedRuntime(eager.archive), /Packaged Wangdiantong loaded ExcelJS before export/)
  const broken = await fixture(t, { reportWorkbook: false })
  await assert.rejects(verifyPackagedRuntime(broken.archive), /(?:Cannot find module '|resolved outside app\.asar: )exceljs\/dist\/exceljs\.min\.js/)
})

test('rejects a worker that reports XLSX extraction failure', async t => {
  const { archive } = await fixture(t, { documentSource: `
    process.parentPort.on('message', ({ data }) => process.parentPort.postMessage(data.format === 'xlsx'
      ? ${preview} : { status: 'failed', warnings: ['EXTRACTION_FAILED'] }))` })
  await assert.rejects(verifyPackagedRuntime(archive), /Packaged XLSX extraction failed.*EXTRACTION_FAILED/)
})

test('rejects a package that extracts XLSX but cannot analyze the original workbook', async t => {
  const { archive } = await fixture(t, { documentSource: `
    process.parentPort.on('message', ({ data }) => process.parentPort.postMessage(data.format === 'xlsx'
      ? ${preview} : data.extract ? { status: 'ready', text: 'A1: packaged-xlsx-probe' } : { xlsxError: 'XLSX_PARSE_FAILED' }))` })
  await assert.rejects(verifyPackagedRuntime(archive), /Packaged XLSX analysis failed.*XLSX_PARSE_FAILED/)
})

test('rejects a worker that cannot render a namespaced XLSX preview', async t => {
  const { archive } = await fixture(t, { documentSource: `
    process.parentPort.on('message', () => process.parentPort.postMessage({ error: 'SPREADSHEET_PARSE_FAILED' }))` })
  await assert.rejects(verifyPackagedRuntime(archive), /Packaged XLSX preview failed.*SPREADSHEET_PARSE_FAILED/)
})

test('rejects XLSX dependency resolution outside the archive', async t => {
  const { archive, resources } = await fixture(t, { documentSource: `
    import { createRequire } from 'node:module'
    createRequire(import.meta.url)('xlsx-outside-probe')
    ${documentWorker}` })
  const external = join(resources, 'node_modules', 'xlsx-outside-probe')
  await mkdir(external, { recursive: true })
  await writeFile(join(external, 'index.js'), 'module.exports = true')
  await assert.rejects(verifyPackagedRuntime(archive), /Packaged document dependency resolved outside app.asar: xlsx-outside-probe/)
})

test('rejects a broken provider export', async t => {
  const { archive } = await fixture(t, { source: 'export const streamSimple = undefined' })
  await assert.rejects(verifyPackagedRuntime(archive), /Missing provider streamSimple export/)
})

test('rejects development-only dependencies and unapproved SDK versions', async t => {
  const dev = await fixture(t, { dependency: 'development' })
  await assert.rejects(verifyPackagedRuntime(dev.archive), /must be a production dependency/)
  const wrongVersion = await fixture(t, { version: '0.84.0' })
  await assert.rejects(verifyPackagedRuntime(wrongVersion.archive), /Expected packaged .*0\.83\.0/)
})

test('afterPack verifies the target archive for macOS and Windows layouts', async t => {
  for (const platform of ['darwin', 'win32']) {
    const { archive, directory } = await fixture(t)
    if (platform === 'darwin') {
      const resources = join(directory, 'Client.app/Contents/Resources')
      await mkdir(resources, { recursive: true })
      await rename(archive, join(resources, 'app.asar'))
      await rename(`${archive}.unpacked`, join(resources, 'app.asar.unpacked'))
    }
    await verifyAfterPack({ appOutDir: directory, electronPlatformName: platform, packager: { appInfo: { productFilename: 'Client' } } }, { production: false })
  }
})
