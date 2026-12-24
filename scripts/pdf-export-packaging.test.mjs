import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { finished } from 'node:stream/promises'
import { test } from 'node:test'
import { createPackageWithOptions, listPackage } from '@electron/asar'
import { resolveConfig } from 'electron-vite'
import { _electron } from 'playwright-core'
import { build } from 'vite'

// Deliberately omit Markdown packages. Their entire graph must be in the bundle,
// even when the installed application's node_modules has no accessible copy.
async function copyDependency(name, parent, destination) {
  let source = dirname(createRequire(join(parent, 'package.json')).resolve(name))
  let metadata
  while (!metadata) {
    try {
      const candidate = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
      if (candidate.name === name) metadata = candidate
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (!metadata) {
      assert.notEqual(source, dirname(source), `Cannot locate package metadata for ${name}`)
      source = dirname(source)
    }
  }
  const target = join(destination, 'node_modules', name)
  await mkdir(dirname(target), { recursive: true })
  await cp(source, target, { recursive: true })
  for (const dependency of Object.keys(metadata.dependencies ?? {})) {
    await copyDependency(dependency, source, target)
  }
}

// PDF.js may emit separate runs for individual CJK glyphs depending on the
// system font. The smoke test checks extracted content, not glyph spacing.
function assertPdfReportText(text) {
  const content = text.normalize('NFKC').replace(/\s+/gu, '')
  assert.match(content, /PDF导出回归/u)
  assert.match(content, /收纳盒/u)
  assert.match(content, /29\.90/u)
}

test('PDF smoke text accepts platform glyph spacing without dropping content checks', () => {
  assertPdfReportText('PDF   导出回归  商品   价格  收纳盒   29.90')
  assertPdfReportText('PDF 导 出 回 归 商 品 价 格 收 纳 盒 29.90')
  for (const text of ['PDF 导 回 归 收 纳 盒 29.90', 'PDF 导 出 回 归 29.90', 'PDF 导 出 回 归 收 纳 盒 29.09']) {
    assert.throws(() => assertPdfReportText(text), { code: 'ERR_ASSERTION' })
  }
})

const releaseArchive = process.env.SEP_TEST_PDF_APP_ASAR
test(releaseArchive ? 'exports Chinese Markdown and GFM tables from the release ASAR'
  : 'exports Chinese Markdown and GFM tables from an isolated ASAR without Markdown packages', { timeout: 90_000 }, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'sep-pdf-export-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const app = join(directory, 'app')
  await mkdir(app)
  let entry
  if (releaseArchive) {
    const archive = await realpath(releaseArchive)
    const chunk = listPackage(archive).map(file => file.replaceAll('\\', '/'))
      .find(file => /^\/out\/main\/chunks\/pdf-export-[^/]+\.js$/.test(file))
    assert.ok(chunk, 'Missing PDF export chunk')
    entry = join(archive, chunk.slice(1))
  } else {
    const { config } = await resolveConfig({}, 'build', 'production')
    await build({
      ...config.main, logLevel: 'error',
      build: {
        ...config.main.build, outDir: join(app, 'out/main'),
        rollupOptions: {
          ...config.main.build.rollupOptions,
          input: { 'pdf-export': resolve('electron/runtime/pdf-export.ts') },
        },
      },
    })
    for (const dependency of ['react', 'react-dom', 'pdf-lib']) await copyDependency(dependency, process.cwd(), app)
  }
  await writeFile(join(app, 'package.json'), JSON.stringify({ name: 'pdf-export-probe', type: 'module', main: 'main.cjs' }))
  await writeFile(join(app, 'main.cjs'), `
    const { app } = require('electron')
    app.setPath('userData', process.env.SEP_PDF_TEST_PROFILE)
    app.disableHardwareAcceleration()
    app.on('window-all-closed', () => {})
    globalThis.pdfProbe = async output => {
      const { pathToFileURL } = await import('node:url')
      const { writeFile } = await import('node:fs/promises')
      const { renderMarkdownPdf } = await import(pathToFileURL(process.env.SEP_PDF_TEST_ENTRY || __dirname + '/out/main/pdf-export.js').href)
      const { bytes, pages } = await renderMarkdownPdf(
        '# PDF 导出回归\\n\\n中文选品分析，**重点商品**。\\n\\n| 商品 | 价格 |\\n| --- | ---: |\\n| 收纳盒 | 29.90 |\\n\\n- [x] 完成分析',
        '中文选品分析',
      )
      await writeFile(output, bytes)
      return { pages, bytes: bytes.length, signature: bytes.subarray(0, 5).toString() }
    }
  `)
  const archive = join(directory, 'app.asar')
  await finished(await createPackageWithOptions(app, archive, {}))
  const env = { ...process.env, SEP_PDF_TEST_PROFILE: join(directory, 'profile') }
  if (entry) env.SEP_PDF_TEST_ENTRY = entry
  else delete env.SEP_PDF_TEST_ENTRY
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  delete env.NODE_PATH
  const electron = await _electron.launch({ args: [archive], env, timeout: 30_000 })
  try {
    const result = await electron.evaluate((_electron, output) => globalThis.pdfProbe(output), join(directory, 'report.pdf'))
    assert.equal(result.signature, '%PDF-')
    assert.ok(result.pages > 0)
    assert.ok(result.bytes > 1000)
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const document = await getDocument({ data: new Uint8Array(await readFile(join(directory, 'report.pdf'))), useSystemFonts: true }).promise
    try {
      assert.equal(document.numPages, result.pages)
      const text = (await (await document.getPage(1)).getTextContent()).items.map(item => item.str ?? '').join(' ')
      assertPdfReportText(text)
    } finally { await document.destroy() }
  } finally { await electron.close() }
})
