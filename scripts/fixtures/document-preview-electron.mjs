import { app, utilityProcess } from 'electron'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { zipSync, strToU8 } from 'fflate'
import ExcelJS from 'exceljs'
import process from 'node:process'

app.setAppPath(resolve(dirname(fileURLToPath(import.meta.url)), '../..'))
if (process.env.SEP_PREVIEW_USER_DATA) app.setPath('userData', resolve(process.env.SEP_PREVIEW_USER_DATA))
const workerEntry = resolve(process.env.SEP_PREVIEW_BUILD ?? resolve(app.getAppPath(), 'out'), 'main/document-preview-worker.js')

app.whenReady().then(async () => {
  const runtime = {
    request: (format, bytes, options = {}) => new Promise((resolveResult, reject) => {
      const worker = utilityProcess.fork(workerEntry, [], { serviceName: 'Document preview smoke', stdio: 'pipe' })
      const timer = setTimeout(() => { worker.kill(); reject(new Error('Preview worker timed out')) }, 15000)
      worker.stderr.on('data', value => process.stderr.write(value))
      worker.on('message', result => { clearTimeout(timer); worker.kill(); if (result.error || result.xlsxError) reject(new Error(`Preview worker error: ${JSON.stringify(result)}`)); else resolveResult(result) })
      worker.once('exit', code => { clearTimeout(timer); if (code !== 0) reject(new Error(`Preview process exited: ${code}`)) })
      worker.once('spawn', () => worker.postMessage({ format, bytes: new Uint8Array(bytes), ...options }))
    }),
    stop: () => undefined,
  }
  try {
    const text = await runtime.request('md', Buffer.from('# accepted'))
    assert.equal(text.kind, 'markdown')
    process.stdout.write('Text worker passed\n')
    const word = await runtime.request('docx', zipSync({
      '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'),
      '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
      'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Accepted Word</w:t></w:r></w:p></w:body></w:document>'),
    }))
    assert.equal(word.kind, 'html')
    assert.match(word.sections[0].html, /Accepted Word/)
    process.stdout.write('Word worker passed\n')
    const workbook = new ExcelJS.Workbook()
    workbook.addWorksheet('Accepted sheet').addRow(['Accepted cell', { formula: '1+1', result: 2 }])
    const sheet = await runtime.request('xlsx', new Uint8Array(await workbook.xlsx.writeBuffer()))
    assert.equal(sheet.kind, 'html')
    assert.match(sheet.sections[0].html, /Accepted cell/)
    const csvBytes = Buffer.from('ID,Amount\n001,42')
    const csv = await runtime.request('csv', csvBytes)
    assert.equal(csv.kind, 'html')
    assert.match(csv.sections[0].html, /<td>001<\/td><td>42<\/td>/)
    const converted = await runtime.request('csv', csvBytes, { convertSpreadsheet: true })
    assert.ok(converted.result instanceof Uint8Array)
    const convertedPreview = await runtime.request('xlsx', converted.result)
    assert.match(convertedPreview.sections[0].html, /<td>001<\/td><td>42<\/td>/)
    process.stdout.write('CSV to XLSX conversion and preview passed\n')
    if (process.env.SEP_PREVIEW_EMPTY_XLSX) {
      const empty = await runtime.request('xlsx', await readFile(process.env.SEP_PREVIEW_EMPTY_XLSX))
      assert.equal(empty.kind, 'html')
      assert.equal(empty.sections.length, 3)
      for (const section of empty.sections) assert.equal(section.html, '<p>空工作表</p>')
      process.stdout.write('Empty XLSX reproduction passed: 3 empty worksheets\n')
    }
    process.stdout.write('PASS: actual Electron utilityProcess reads text, Word and Excel through the production build\n')
    runtime.stop()
    app.exit(0)
  } catch (error) {
    runtime.stop()
    process.stderr.write(`${error.stack}\n`)
    app.exit(1)
  }
}).catch(error => { process.stderr.write(`${error.stack}\n`); app.exit(1) })
