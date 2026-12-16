import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractFile, listPackage } from '@electron/asar'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'

const require = createRequire(import.meta.url)
const provider = '@earendil-works/pi-ai'
const providerModule = `${provider}/api/openai-completions`
const expectedVersion = '0.83.0'
const documentWorker = 'out/main/document-preview-worker.js'
const xlsxMarker = 'packaged-xlsx-probe'

// Resolve from the task worker inside ASAR, never from this repository's node_modules.
const probe = `
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import Module from 'node:module'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const [archive, parent, specifier, worker, marker, pdf, wangdiantong] = process.argv.slice(1)
assert.ok(process.versions.electron, 'The packaged runtime probe must run under Electron')
const inArchive = file => {
  const location = relative(archive, file)
  return !isAbsolute(location) && !location.startsWith('..')
}
const url = import.meta.resolve(specifier, pathToFileURL(parent).href)
assert.ok(inArchive(fileURLToPath(url)), 'Provider resolved outside app.asar: ' + url)
const { streamSimple } = await import(url)
assert.equal(typeof streamSimple, 'function', 'Missing provider streamSimple export')

// An archive under the checkout can otherwise pick up missing dependencies from disk.
const resolveFilename = Module._resolveFilename
let externalDependency
let dependencyKind = 'Wangdiantong connection and preview'
let earlyXlsxLoad = false
Module._resolveFilename = function (...args) {
  if (dependencyKind === 'Wangdiantong connection and preview' && (args[0] === 'exceljs' || args[0].startsWith('exceljs/'))) {
    earlyXlsxLoad = true
  }
  const resolved = Reflect.apply(resolveFilename, this, args)
  if (isAbsolute(resolved) && args[1]?.filename && inArchive(args[1].filename) && !inArchive(resolved)) {
    externalDependency = args[0]
    throw new Error('Packaged ' + dependencyKind + ' dependency resolved outside app.asar: ' + externalDependency)
  }
  return resolved
}
const taskRequire = Module.createRequire(parent)
const { WangdiantongWorkspace } = await import(pathToFileURL(wangdiantong).href)
const owner = { enterpriseId: 'packaged-probe', memberId: 'packaged-probe' }
let record
const methods = []
const runtime = new WangdiantongWorkspace({ currentScope: () => owner,
  store: { read: async () => record, write: async (_owner, next) => { record = next } },
  request: async (url, init) => {
    const method = new URL(url).searchParams.get('method')
    assert.equal(init.method, 'POST')
    methods.push(method)
    if (method === 'setting.Warehouse.queryWarehouse') return Response.json({ status: 0, data: {} })
    assert.equal(method, 'wms.StockSpec.search2')
    return Response.json({ status: 0, data: { total_count: 1, detail_list: [
      { rec_id: 1, spec_no: 'packaged-inventory-probe', available_send_stock: '2', safe_stock: '3' },
    ] } })
  },
})
assert.equal((await runtime.state(owner)).status, 'disconnected')
await runtime.connect(owner, { environment: 'test', sid: 'probe-sid', appKey: 'probe-key', appSecret: 'probe-secret:probe-salt' })
assert.equal((await runtime.state(owner)).status, 'connected', 'Packaged Wangdiantong connection failed')
assert.deepEqual(methods, ['setting.Warehouse.queryWarehouse'])
const { commands: [command] } = await runtime.binding(owner)
const inventoryReport = { type: 'inventory-alert', filter: {} }
const reportPreview = await command.execute(['report', JSON.stringify(inventoryReport)], '.')
assert.equal(reportPreview.isError, false, 'Packaged Wangdiantong preview failed')
assert.equal(JSON.parse(reportPreview.text).summary.alerts, 1)
assert.equal(earlyXlsxLoad, false, 'Packaged Wangdiantong loaded ExcelJS before export')
dependencyKind = 'Wangdiantong Excel export'
let exportedBytes
const report = await command.execute(['report', JSON.stringify({ ...inventoryReport, filename: 'packaged-inventory' })], '.', undefined, undefined, {
  publish: async (name, contents) => {
    assert.equal(name, 'packaged-inventory.xlsx')
    exportedBytes = contents
    return { path: name, registered: true }
  },
})
assert.equal(report.isError, false, 'Packaged Wangdiantong Excel export failed')
assert.ok(exportedBytes instanceof Uint8Array, 'Packaged Wangdiantong did not publish an Excel file')
const reportWorkbook = new (taskRequire('exceljs/dist/exceljs.min.js').Workbook)()
await reportWorkbook.xlsx.load(Buffer.from(exportedBytes))
assert.ok(reportWorkbook.getWorksheet('业务明细')?.getSheetValues().flat().includes('packaged-inventory-probe'), 'Packaged Wangdiantong Excel export lost the inventory row')
assert.equal(externalDependency, undefined, 'Packaged Wangdiantong dependency resolved outside app.asar: ' + externalDependency)

dependencyKind = 'browser'
const browserPackage = taskRequire.resolve('@playwright/mcp/package.json')
const browserRequire = Module.createRequire(browserPackage)
assert.equal(typeof taskRequire('@playwright/mcp').createConnection, 'function', 'Missing packaged browser MCP createConnection export')
assert.equal(typeof browserRequire('playwright-core').chromium?.launchServer, 'function', 'Missing packaged Chromium launchServer export')
assert.equal(externalDependency, undefined, 'Packaged browser dependency resolved outside app.asar: ' + externalDependency)
for (const file of [join(dirname(browserPackage), 'cli.js'), browserRequire.resolve('playwright-core')]) {
  const physical = join(archive + '.unpacked', relative(archive, file))
  assert.ok(taskRequire('original-fs').existsSync(physical), 'Missing unpacked browser runtime file: ' + physical)
}
dependencyKind = 'document'
let receive
let respond
process.parentPort = {
  on(event, listener) { assert.equal(event, 'message'); receive = listener },
  postMessage(value) { respond(value) },
}
const bytes = new Uint8Array(readFileSync(0))
await import(pathToFileURL(worker).href)
const request = data => new Promise(resolve => { respond = resolve; receive({ data: { ...data, bytes } }) })
const preview = await request({ format: 'xlsx' })
assert.equal(preview.kind, 'html', 'Packaged XLSX preview failed: ' + JSON.stringify(preview.error))
assert.ok(preview.sections.some(section => section.title === 'Empty' && section.html.includes('空工作表')), 'Packaged XLSX preview lost the empty sheet')
assert.ok(preview.sections.some(section => section.html.includes(marker)), 'Packaged XLSX preview lost the test cell')
const extraction = await request({ extract: true, mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
assert.equal(externalDependency, undefined, 'Packaged document dependency resolved outside app.asar: ' + externalDependency)
assert.equal(extraction?.status, 'ready', 'Packaged XLSX extraction failed: ' + JSON.stringify(extraction?.warnings ?? extraction?.error))
assert.ok(extraction.text.includes('A1: ' + marker), 'Packaged XLSX extraction did not return the test cell')
const analysis = await request({ xlsx: { operation: 'xlsx_analyze', sheet: 'Probe', range: 'A2:B8002', kind: 'group_sum', columns: ['A'], valueColumn: 'B' } })
assert.equal(analysis.result?.operation, 'xlsx_analyze', 'Packaged XLSX analysis failed: ' + JSON.stringify(analysis.xlsxError))
assert.deepEqual([analysis.result.scannedRows, analysis.result.emptyRows, analysis.result.includedRows, analysis.result.total], [8001, 7999, 2, 11])
assert.deepEqual(analysis.result.groups, [{ key: ['001'], count: 2, sum: 11 }])
dependencyKind = 'PDF export'
const pdfModule = await import(pathToFileURL(pdf).href)
assert.equal(typeof pdfModule.renderMarkdownPdf, 'function', 'Missing packaged PDF export function')
assert.equal(externalDependency, undefined, 'Packaged PDF export dependency resolved outside app.asar: ' + externalDependency)
console.log(JSON.stringify({ module: specifier, wangdiantong: 'ready', browser: 'ready', xlsx: extraction.status, xlsxAnalysis: 'ready', pdf: 'ready', electron: process.versions.electron, node: process.versions.node }))
`

export async function verifyPackagedRuntime(archivePath) {
  const archive = realpathSync(resolve(archivePath))
  const entries = new Set(listPackage(archive).map(entry => entry.replaceAll('\\', '/')))
  const app = JSON.parse(extractFile(archive, 'package.json').toString())
  if (app.dependencies?.[provider] !== expectedVersion || app.devDependencies?.[provider]) {
    throw new Error(`Packaged ${provider} must be a production dependency pinned to ${expectedVersion}`)
  }
  const metadataPath = `node_modules/${provider}/package.json`
  if (!entries.has(`/${metadataPath}`)) throw new Error(`Missing packaged runtime dependency: ${metadataPath}`)
  const metadata = JSON.parse(extractFile(archive, join('node_modules', provider, 'package.json')).toString())
  if (metadata.version !== expectedVersion) throw new Error(`Expected packaged ${provider}@${expectedVersion}, got ${metadata.version}`)
  const worker = [...entries].find(entry => /^\/out\/main\/chunks\/pi-task-worker-[^/]+\.js$/.test(entry))
  if (!worker) throw new Error('Missing packaged Pi task worker')
  const pdf = [...entries].find(entry => /^\/out\/main\/chunks\/pdf-export-[^/]+\.js$/.test(entry))
  if (!pdf) throw new Error('Missing packaged PDF export module')
  const wangdiantong = [...entries].find(entry => /^\/out\/main\/chunks\/wangdiantong-workspace-[^/]+\.js$/.test(entry))
  if (!wangdiantong) throw new Error('Missing packaged Wangdiantong module')
  if (!entries.has(`/${documentWorker}`)) throw new Error('Missing packaged document preview worker')
  const parent = join(archive, dirname(worker.slice(1)), '__runtime_probe__.mjs')
  const workbook = new (require('exceljs/dist/exceljs.min.js').Workbook)()
  const sheet = workbook.addWorksheet('Probe')
  sheet.getCell('A1').value = xlsxMarker
  sheet.getRow(2).values = ['001', 2]
  sheet.getRow(8002).values = ['001', 9]
  workbook.addWorksheet('Empty')
  const parts = unzipSync(new Uint8Array(await workbook.xlsx.writeBuffer()))
  // Reproduce Open XML exporters that prefix the spreadsheet's main namespace.
  for (const part of ['xl/workbook.xml', 'xl/worksheets/sheet2.xml']) {
    const xml = strFromU8(parts[part])
    parts[part] = strToU8(xml.replace('xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"',
      'xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"').replace(/(<\/?)([\w.-]+)(?=[\s/>])/g, '$1x:$2'))
  }
  const xlsx = zipSync(parts)
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  delete env.NODE_OPTIONS
  delete env.NODE_PATH
  const output = await new Promise((resolveOutput, reject) => {
    const child = spawn(require('electron'), [
      '--experimental-import-meta-resolve', '--input-type=module', '--eval', probe,
      archive, parent, providerModule, join(archive, documentWorker), xlsxMarker, join(archive, pdf.slice(1)), join(archive, wangdiantong.slice(1)),
    ], { cwd: dirname(archive), env, timeout: 30_000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data })
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
    child.on('error', reject)
    // If validation exits before reading stdin, prefer the child's diagnostic.
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error) })
    child.stdin.end(xlsx)
    child.on('close', (code, signal) => {
      if (code !== 0) reject(new Error(`Packaged runtime import failed (${signal ?? code}): ${stderr || stdout}`))
      else resolveOutput(stdout.trim())
    })
  })
  return { version: app.version, ...JSON.parse(output) }
}

export async function verifyAfterPack(context) {
  const resources = context.electronPlatformName === 'darwin'
    ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : join(context.appOutDir, 'resources')
  const result = await verifyPackagedRuntime(join(resources, 'app.asar'))
  console.log(`Verified packaged task provider imports, browser runtime, XLSX preview, extraction and analysis, PDF export imports, and Wangdiantong connection and Excel export: ${result.version}, target ${context.electronPlatformName}, host Electron ${result.electron}/${process.arch}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error('usage: node scripts/verify-packaged-runtime.mjs <path/to/app.asar>')
    console.log(JSON.stringify(await verifyPackagedRuntime(process.argv[2])))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
