import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { extractAttachment } from './attachment-extractor'
import { queryXlsx } from './xlsx-analyzer'
import { XLSX_MEDIA_TYPE } from '../../src/shared/attachment-contracts'
import { xlsxResultSchema, type XlsxQuery } from '../domain/xlsx-analysis'
import { convertDocumentPreview } from './document-preview-converter'
import { documentMediaType } from '../../src/shared/document-formats'
import { exportSpreadsheetCopy } from './spreadsheet-reader'

const ExcelJS = createRequire(import.meta.url)('exceljs') as typeof import('exceljs')
const SheetJS = createRequire(import.meta.url)('xlsx') as typeof import('xlsx')

function odsFixture(rows: string) {
  const content = `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
    xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"
    xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:of="urn:oasis:names:tc:opendocument:xmlns:of:1.2">
    <office:automatic-styles>
      <style:style style:family="table" style:name="hidden"><style:table-properties table:display="false"/></style:style>
    </office:automatic-styles>
    <office:body><office:spreadsheet>
      <table:table table:name="Hidden" table:style-name="hidden"><table:table-row>
        <table:table-cell office:value-type="string"><text:p>private</text:p></table:table-cell>
      </table:table-row></table:table>
      <table:table table:name="Data">${rows}</table:table>
    </office:spreadsheet></office:body></office:document-content>`
  const workbook = SheetJS.utils.book_new()
  SheetJS.utils.book_append_sheet(workbook, {}, 'Data')
  const files = unzipSync(SheetJS.write(workbook, { type: 'buffer', bookType: 'ods' }))
  files['content.xml'] = strToU8(content)
  return zipSync(files)
}

test('ODS visibility applies to summaries, previews, totals and converted workbooks', async () => {
  const row = (amount: number, attributes = '') => `<table:table-row ${attributes}>
    <table:table-cell office:value-type="string"><text:p>A</text:p></table:table-cell>
    <table:table-cell office:value-type="float" office:value="${amount}"><text:p>${amount}</text:p></table:table-cell>
  </table:table-row>`
  const bytes = odsFixture(row(10, 'table:visibility="collapse" table:number-rows-repeated="2"') +
    row(10, 'table:visibility="filter"') + row(50))
  const query: XlsxQuery = { operation: 'xlsx_analyze', sheet: 'Data', range: 'A1:B4', kind: 'group_sum', columns: ['A'], valueColumn: 'B' }
  for (const format of ['ods', 'xlsx'] as const) {
    const input = format === 'ods' ? bytes : exportSpreadsheetCopy(bytes, 'ods')
    const visible = await queryXlsx(input, { ...query, visibleRowsOnly: true }, format)
    assert.equal(visible.operation, 'xlsx_analyze')
    assert.deepEqual([visible.total, visible.hiddenRows, visible.skippedHiddenRows], [50, 3, 3])
    const all = await queryXlsx(input, query, format)
    assert.equal(all.operation, 'xlsx_analyze')
    assert.equal(all.total, 80)
    const preview = await convertDocumentPreview(format, input)
    assert.equal(preview.kind, 'html')
    assert.deepEqual(preview.sections.map(section => section.title), ['Data'])
    const summary = await extractAttachment(documentMediaType(format)!, input)
    assert.match(summary.text, /B4: 50/)
    assert.doesNotMatch(summary.text, /private|Hidden/)
  }
})

test('ODS distinguishes missing formula results from blanks and cached zero', async () => {
  const bytes = odsFixture(`<table:table-row>
    <table:table-cell/><table:table-cell table:formula="of:=1+2" table:number-columns-repeated="2"/>
    <table:table-cell table:formula="of:=1-1" office:value-type="float" office:value="0"/>
    <table:table-cell table:formula="of:=1+1" office:value-type="float"></table:table-cell>
  </table:table-row>`)
  const query = { operation: 'xlsx_read_range', sheet: 'Data', range: 'A1:E1' } as const
  const result = await queryXlsx(bytes, query, 'ods')
  assert.equal(result.operation, 'xlsx_read_range')
  assert.deepEqual(result.cells.map(cell => cell.state), ['blank', 'uncached_formula', 'uncached_formula', 'value', 'uncached_formula'])
  assert.equal(result.cells[3].value, 0)
  assert.equal(result.cells[3].cachedFormula, true)
  const preview = await convertDocumentPreview('ods', bytes)
  assert.equal(preview.kind, 'html')
  assert.match(preview.sections[0].html, /公式结果未缓存/)
  const copy = await queryXlsx(exportSpreadsheetCopy(bytes, 'ods'), query)
  assert.equal(copy.operation, 'xlsx_read_range')
  assert.equal(copy.cells[1].value, '[FORMULA_RESULT_NOT_CACHED]')
  assert.equal(copy.cells[3].value, 0)
})

test('a missing visible worksheet blocks analysis, preview, extraction and export', async () => {
  const workbook = new ExcelJS.Workbook()
  workbook.addWorksheet('First').addRow(['present'])
  workbook.addWorksheet('Second').addRow(['missing'])
  const parts = unzipSync(new Uint8Array(await workbook.xlsx.writeBuffer()))
  delete parts['xl/worksheets/sheet2.xml']
  const bytes = zipSync(parts)
  await assert.rejects(queryXlsx(bytes, { operation: 'xlsx_inspect' }), /XLSX_PARSE_FAILED/)
  await assert.rejects(convertDocumentPreview('xlsx', bytes), { reason: 'SPREADSHEET_PARSE_FAILED' })
  assert.equal((await extractAttachment(XLSX_MEDIA_TYPE, bytes)).status, 'failed')
  assert.throws(() => exportSpreadsheetCopy(bytes, 'xlsx'), /INVALID_SPREADSHEET/)
})

test('legacy and alternate workbooks use the same preview, extraction and analysis', async () => {
  const workbook = SheetJS.utils.book_new()
  SheetJS.utils.book_append_sheet(workbook, SheetJS.utils.aoa_to_sheet([['编号', '金额'], ['001', 4], ['001', 8]]), '销售')
  for (const format of ['xls', 'xlsm', 'xlsb', 'ods'] as const) {
    const bytes = new Uint8Array(SheetJS.write(workbook, { type: 'buffer', bookType: format }))
    const preview = await convertDocumentPreview(format, bytes)
    assert.equal(preview.kind, 'html', format)
    assert.match(preview.sections[0].html, /001/u, format)
    assert.match((await extractAttachment(documentMediaType(format)!, bytes)).text, /A2: 001/u, format)
    const result = await queryXlsx(bytes, { operation: 'xlsx_analyze', sheet: '销售', range: 'A2:B3', kind: 'group_sum',
      columns: ['A'], valueColumn: 'B' }, format)
    assert.equal(result.operation, 'xlsx_analyze')
    assert.deepEqual(result.groups, [{ key: ['001'], count: 2, sum: 12 }], format)
    await assert.rejects(queryXlsx(bytes, { operation: 'xlsx_inspect' }), /XLSX_PARSE_FAILED/, format)
  }
})

test('delimited spreadsheets preserve identifiers and literal values and support numeric totals', async () => {
  for (const [format, separator] of [['csv', ','], ['tsv', '\t']] as const) {
    const bytes = Buffer.from([`编号${separator}金额${separator}备注`, `001${separator}0${separator}"含有${separator}分隔符\n换行"`,
      `001${separator}2.5${separator}=1+2`].join('\r\n'))
    const preview = await convertDocumentPreview(format, bytes)
    assert.equal(preview.kind, 'html')
    assert.match(preview.sections[0].html, /001/)
    const result = await queryXlsx(bytes, { operation: 'xlsx_analyze', sheet: 'Sheet1', range: 'A2:C3', kind: 'group_sum',
      columns: ['A'], valueColumn: 'B' }, format)
    assert.equal(result.operation, 'xlsx_analyze')
    assert.deepEqual(result.groups, [{ key: ['001'], count: 2, sum: 2.5 }])
    const values = await queryXlsx(bytes, { operation: 'xlsx_read_range', sheet: 'Sheet1', range: 'C2:C3' }, format)
    assert.equal(values.operation, 'xlsx_read_range')
    assert.deepEqual(values.cells.map(cell => cell.value), [`含有${separator}分隔符\n换行`, '=1+2'])
    await assert.rejects(queryXlsx(Buffer.from([0, 1, 2, 3]), { operation: 'xlsx_inspect' }, format), /XLSX_PARSE_FAILED/)
  }
})

test('reads past the summary and across empty rows; the final row changes the group sum', async () => {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Sales')
  sheet.addRow(['ID', 'Amount', 'Note'])
  for (let row = 2; row < 8002; row++) if (row !== 7900) {
    sheet.getRow(row).values = ['001', 1, 'summary limit '.repeat(12)]
  }
  sheet.getRow(8002).values = [1, 9, 'LAST_ROW_ONLY']
  sheet.getCell('A8002').numFmt = '000'
  workbook.addWorksheet('Hidden', { state: 'veryHidden' }).getCell('A1').value = 'do not show'
  const bytes = new Uint8Array(await workbook.xlsx.writeBuffer())
  const text = await extractAttachment(XLSX_MEDIA_TYPE, bytes)
  assert.equal(text.status, 'partial')
  assert.equal(text.text.length, 100000)
  assert.doesNotMatch(text.text, /LAST_ROW_ONLY/)
  const inspect = await queryXlsx(bytes, { operation: 'xlsx_inspect' })
  assert.equal(inspect.operation, 'xlsx_inspect')
  assert.deepEqual(inspect.sheets.map(sheet => [sheet.name, sheet.usedRange, sheet.nonEmptyRows]), [['Sales', 'A1:C8002', 8001]])
  assert.ok(xlsxResultSchema.safeParse(inspect).success)
  const query = { operation: 'xlsx_analyze', sheet: 'Sales', range: 'A2:C8002', kind: 'group_sum', columns: ['A'], valueColumn: 'B' } as const
  const sum = await queryXlsx(bytes, { ...query, columns: [...query.columns] })
  assert.equal(sum.operation, 'xlsx_analyze')
  assert.deepEqual([sum.scannedRows, sum.emptyRows, sum.includedRows, sum.total], [8001, 1, 8000, 8008])
  assert.deepEqual(sum.groups, [{ key: ['001'], count: 8000, sum: 8008 }])
  const tail = await queryXlsx(bytes, { operation: 'xlsx_read_range', sheet: 'Sales', range: 'A8002:C8002' })
  assert.equal(tail.operation, 'xlsx_read_range')
  assert.deepEqual(tail.cells.map(cell => cell.value), ['001', 9, 'LAST_ROW_ONLY'])
  await assert.rejects(queryXlsx(bytes, { operation: 'xlsx_read_range', sheet: 'Hidden', range: 'A1:A1' }), /XLSX_SHEET_NOT_AVAILABLE/)
})

test('compares formatted numbers by raw value for numeric filters and preserves text identifier filters', async () => {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Data')
  sheet.addRows([[10], ['010'], [9]])
  sheet.getCell('A1').numFmt = '000'
  const bytes = new Uint8Array(await workbook.xlsx.writeBuffer())
  const query = { operation: 'xlsx_analyze', sheet: 'Data', range: 'A1:A3', kind: 'count' } as const
  for (const [op, value, includedRows] of [['gte', 10, 1], ['eq', 10, 1], ['eq', '010', 2]] as const) {
    const result = await queryXlsx(bytes, { ...query, filters: [{ column: 'A', op, value }] })
    assert.equal(result.operation, 'xlsx_analyze')
    assert.equal(result.includedRows, includedRows, `${op} ${typeof value} ${value}`)
  }
})

test('reports hidden rows and selects visible rows on request; extraction skips hidden sheets', async () => {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Data')
  sheet.addRows([['visible'], ['hidden row'], ['visible']])
  sheet.getRow(2).hidden = true
  workbook.addWorksheet('Hidden', { state: 'hidden' }).getCell('A1').value = 'hidden sheet content'
  const bytes = new Uint8Array(await workbook.xlsx.writeBuffer())
  const query = { operation: 'xlsx_analyze', sheet: 'Data', range: 'A1:A3', kind: 'count' } as const
  const all = await queryXlsx(bytes, query)
  const visible = await queryXlsx(bytes, { ...query, visibleRowsOnly: true })
  assert.equal(all.operation, 'xlsx_analyze')
  assert.equal(visible.operation, 'xlsx_analyze')
  assert.equal(all.includedRows, 3)
  assert.equal(visible.includedRows, 2)
  assert.deepEqual([all.hiddenRows, all.skippedHiddenRows, visible.hiddenRows, visible.skippedHiddenRows], [1, 0, 1, 1])
  const text = await extractAttachment(XLSX_MEDIA_TYPE, bytes)
  assert.doesNotMatch(text.text, /hidden sheet content/)
})

test('fills vertical merged keys on request without copying measures or horizontal headers', async () => {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Data')
  sheet.addRows([['North', 50, 1], [null, 25, 2], [null, null, 3], ['South', 10, 4], [null, 15, 5], ['Total', null, 6]])
  sheet.mergeCells('A1:A3')
  sheet.mergeCells('A4:A5')
  sheet.mergeCells('A6:B6')
  sheet.mergeCells('B1:B1')
  const bytes = new Uint8Array(await workbook.xlsx.writeBuffer())
  const query = { operation: 'xlsx_analyze', sheet: 'Data', range: 'A2:C6' } as const
  const result = await queryXlsx(bytes, { ...query, kind: 'group_sum', columns: ['A'], valueColumn: 'B', fillMergedKeys: true })
  assert.equal(result.operation, 'xlsx_analyze')
  assert.deepEqual(result.groups, [{ key: ['South'], count: 2, sum: 25 }, { key: ['North'], count: 1, sum: 25 }])
  assert.equal(result.excludedValueRows, 2)
  assert.equal(result.filledMergedKeyRows, 3)
  const missing = await queryXlsx(bytes, { ...query, kind: 'missing', columns: ['B'], fillMergedKeys: true })
  assert.equal(missing.operation, 'xlsx_analyze')
  assert.equal(missing.missingRows, 2)
  const inspect = await queryXlsx(bytes, { operation: 'xlsx_inspect' })
  assert.equal(inspect.operation, 'xlsx_inspect')
  assert.equal(inspect.sheets[0]?.verticalMergedRanges, 2)
})

test('inspects large sparse merge ranges without treating the merged area as data', async () => {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Data')
  sheet.addRows([['North', 50], [null, 25]])
  sheet.mergeCells('A1:A2')
  const files = unzipSync(new Uint8Array(await workbook.xlsx.writeBuffer()))
  const worksheet = 'xl/worksheets/sheet1.xml'
  files[worksheet] = strToU8(strFromU8(files[worksheet]!).replace('ref="A1:A2"', 'ref="A1:A1048576"'))
  const bytes = zipSync(files)
  const inspected = await queryXlsx(bytes, { operation: 'xlsx_inspect' })
  assert.equal(inspected.operation, 'xlsx_inspect')
  assert.deepEqual(inspected.sheets.map(item => [item.usedRange, item.verticalMergedRanges]), [['A1:B2', 1]])
  const analysis = await queryXlsx(bytes, { operation: 'xlsx_analyze', sheet: 'Data', range: 'A1:B3', kind: 'group_sum',
    columns: ['A'], valueColumn: 'B', fillMergedKeys: true })
  assert.equal(analysis.operation, 'xlsx_analyze')
  assert.deepEqual([analysis.emptyRows, analysis.total, analysis.filledMergedKeyRows], [1, 75, 1])
})

test('distinguishes formula caches, cell errors, blank, text numbers and duplicate keys', async () => {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Data')
  sheet.addRows([
    ['001', { formula: '5+5', result: 10 }], ['001', { formula: '1-1', result: 0 }], [1, 2],
    ['001', { formula: '4+4' }], ['001', { error: '#DIV/0!' }], ['001', '12'], ['001', ' '], [null, 8],
  ])
  const bytes = new Uint8Array(await workbook.xlsx.writeBuffer())
  const q = { operation: 'xlsx_analyze', sheet: 'Data', range: 'A1:B8' } as const
  const missing = await queryXlsx(bytes, { ...q, kind: 'missing', columns: ['B'] })
  assert.equal(missing.operation, 'xlsx_analyze')
  assert.deepEqual(missing.missingByColumn, [{ column: 'B', blank: 1, error: 1, uncachedFormula: 1 }])
  const sum = await queryXlsx(bytes, { ...q, kind: 'group_sum', columns: ['A'], valueColumn: 'B' })
  assert.equal(sum.operation, 'xlsx_analyze')
  assert.deepEqual([sum.total, sum.includedRows, sum.excludedKeyRows, sum.excludedValueRows], [12, 3, 1, 4])
  assert.deepEqual(sum.groups, [{ key: ['001'], count: 2, sum: 10 }, { key: [1], count: 1, sum: 2 }])
  const duplicates = await queryXlsx(bytes, { ...q, kind: 'duplicates', columns: ['A'] })
  assert.equal(duplicates.operation, 'xlsx_analyze')
  assert.deepEqual([duplicates.duplicateRows, duplicates.duplicateExtraRows, duplicates.totalGroups], [6, 5, 1])
  const filtered = await queryXlsx(bytes, { ...q, kind: 'count', filters: [{ column: 'A', op: 'eq', value: '001' }, { column: 'B', op: 'gte', value: 0 }] })
  assert.equal(filtered.operation, 'xlsx_analyze')
  assert.deepEqual([filtered.includedRows, filtered.filteredRows, filtered.unavailableFilterRows], [2, 2, 4])
})

test('fails bounded requests instead of returning partial statistics; omits only group display', async () => {
  const query = { operation: 'xlsx_analyze', sheet: 'Data', range: 'A1:B90', kind: 'group_count', columns: ['A'] } as const
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Data')
  for (let index = 0; index < 90; index++) sheet.addRow([`key_${index}`, index])
  const bytes = new Uint8Array(await workbook.xlsx.writeBuffer())
  const result = await queryXlsx(bytes, { ...query, columns: ['A'] })
  assert.equal(result.operation, 'xlsx_analyze')
  assert.deepEqual([result.includedRows, result.totalGroups, result.groups?.length, result.omittedGroups], [90, 90, 50, 40])
  await assert.rejects(queryXlsx(bytes, { ...query, columns: ['A'], range: 'A1:Z100000' }), /XLSX_BUDGET_EXCEEDED/)
  await assert.rejects(queryXlsx(bytes, { operation: 'xlsx_read_range', sheet: 'Data', range: 'A1:B90' }), /XLSX_BUDGET_EXCEEDED/)
  await assert.rejects(queryXlsx(bytes, { ...query, columns: ['C'] }), /XLSX_INVALID_REQUEST/)
  const badSize = Buffer.from(zipSync({ 'xl/workbook.xml': Buffer.from('invalid') }))
  const directory = badSize.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  badSize.writeUInt32LE(1, directory + 24)
  await assert.rejects(queryXlsx(badSize, { operation: 'xlsx_inspect' }), /XLSX_PARSE_FAILED/)
  badSize.writeUInt32LE(65 * 1024 * 1024, directory + 24)
  await assert.rejects(queryXlsx(badSize, { operation: 'xlsx_inspect' }), /XLSX_BUDGET_EXCEEDED/)
})
