import { ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES } from '../domain/attachment-extraction'
import { XLSX_RESULT_BYTES, type XlsxFailure, type XlsxQuery, type XlsxResult, type XlsxSample, type XlsxScalar } from '../domain/xlsx-analysis'
import type { SpreadsheetFormat } from '../../src/shared/document-formats'
import { readSpreadsheet, SpreadsheetReadError, type SpreadsheetCell, type SpreadsheetSheet } from './spreadsheet-reader'

const MAX_SCAN = 1_000_000
const MAX_ROWS = 100_000
const MAX_SAMPLE_CELLS = 120

export class XlsxAnalysisError extends Error {
  constructor(readonly reason: XlsxFailure) { super(reason) }
}
function fail(reason: XlsxFailure): never { throw new XlsxAnalysisError(reason) }

function columnNumber(name: string): number {
  return [...name].reduce((number, char) => number * 26 + char.charCodeAt(0) - 64, 0)
}
function columnName(number: number): string {
  let name = ''
  while (number) { number--; name = String.fromCharCode(65 + number % 26) + name; number = Math.floor(number / 26) }
  return name
}
function parseRange(range: string, invalid: XlsxFailure = 'XLSX_INVALID_REQUEST') {
  const match = /^([A-Z]{1,3})([1-9][0-9]*):([A-Z]{1,3})([1-9][0-9]*)$/.exec(range)
  if (!match) fail(invalid)
  const [, left, top, right, bottom] = match
  const c1 = columnNumber(left), c2 = columnNumber(right), r1 = Number(top), r2 = Number(bottom)
  if (c1 > c2 || c2 > 16_384 || r1 > r2 || r2 > 1_048_576) fail(invalid)
  return { c1, c2, r1, r2, rows: r2 - r1 + 1, cells: (c2 - c1 + 1) * (r2 - r1 + 1) }
}

type ReadCell = { state: 'value'; value: XlsxScalar; number?: number; cachedFormula?: true } |
  { state: 'blank' | 'error' | 'uncached_formula'; cachedFormula?: true }
function readCell(cell?: SpreadsheetCell): ReadCell {
  const val = cell?.value
  const formula = cell?.formula
  if (formula && val == null) return { state: 'uncached_formula' }
  const flags = formula ? { cachedFormula: true as const } : {}
  if (val == null) return { state: 'blank', ...flags }
  if (cell?.error) return { state: 'error', ...flags }
  if (typeof val === 'number' && Number.isFinite(val)) {
    const fmt = cell?.numFmt
    const padded = fmt && /^0{2,64}$/.test(fmt) && Number.isSafeInteger(val)
      ? `${val < 0 ? '-' : ''}${String(Math.abs(val)).padStart(fmt.length, '0')}` : val
    return { state: 'value', value: padded, number: val, ...flags }
  }
  if (typeof val === 'boolean') return { state: 'value', value: val, ...flags }
  if (val instanceof Date && Number.isFinite(val.getTime())) return { state: 'value', value: val.toISOString(), ...flags }
  const text = typeof val === 'string' ? val : undefined
  if (text !== undefined) return text.trim() ? { state: 'value', value: text, ...flags } : { state: 'blank', ...flags }
  return { state: 'error', ...flags }
}

function sample(address: string, result: ReadCell): XlsxSample {
  const { state, cachedFormula } = result
  const value = result.state === 'value' ? result.value : undefined
  return { address, state, ...(cachedFormula ? { cachedFormula } : {}),
    ...(typeof value === 'string' && value.length > 256 ? { value: value.slice(0, 256), clipped: true } : value !== undefined ? { value } : {}) }
}

function size(value: unknown): number { return Buffer.byteLength(JSON.stringify(value)) }

function inspect(sheets: SpreadsheetSheet[]): XlsxResult {
  let scanned = 0
  const result: Extract<XlsxResult, { operation: 'xlsx_inspect' }> = {
    operation: 'xlsx_inspect', visibleSheets: sheets.length, omittedSheets: Math.max(0, sheets.length - 16), sheets: [],
  }
  for (const sheet of sheets.slice(0, 16)) {
    let top = Infinity, bottom = 0, left = Infinity, right = 0
    const info: (typeof result.sheets)[number] = { name: sheet.name, nonEmptyRows: 0, usedRange: null, samples: [], sampleClipped: false,
      verticalMergedRanges: verticalMerges(sheet.merges).length }
    for (const [row, cells] of sheet.rows) {
      let used = false
      for (const [col, cell] of cells) {
        if (++scanned > MAX_SCAN) fail('XLSX_BUDGET_EXCEEDED')
        const value = readCell(cell)
        if (value.state === 'blank' && cell.value == null) continue
        used = true
        left = Math.min(left, col); right = Math.max(right, col)
        if (info.nonEmptyRows >= 5) continue
        if (info.samples.length < 24) info.samples.push(sample(`${columnName(col)}${row}`, value))
        else info.sampleClipped = true
      }
      if (used) {
        info.nonEmptyRows++
        top = Math.min(top, row); bottom = Math.max(bottom, row)
      }
    }
    if (right) info.usedRange = `${columnName(left)}${top}:${columnName(right)}${bottom}`
    result.sheets.push(info)
  }
  for (const info of result.sheets.slice().reverse()) {
    if (size(result) <= XLSX_RESULT_BYTES) break
    info.sampleClipped ||= info.samples.length > 0
    info.samples = []
  }
  return result
}

function matches(cell: Extract<ReadCell, { state: 'value' }>, expected: XlsxScalar, op: typeof import('../domain/xlsx-analysis').xlsxComparisons[number]): boolean {
  const actual = typeof expected === 'number' ? cell.number ?? cell.value : cell.value
  if (op === 'eq') return actual === expected
  if (op === 'ne') return actual !== expected
  if (typeof actual !== 'number' || typeof expected !== 'number') return false
  switch (op) {
    case 'lt': return actual < expected
    case 'lte': return actual <= expected
    case 'gt': return actual > expected
    case 'gte': return actual >= expected
  }
}

function add(a: number, b: number): number {
  const result = a + b
  if (!Number.isFinite(result)) fail('XLSX_NUMERIC_OVERFLOW')
  return result
}

function verticalMerges(refs: readonly string[]) {
  return refs.map(ref => parseRange(ref.includes(':') ? ref : `${ref}:${ref}`, 'XLSX_PARSE_FAILED'))
    .filter(({ c1, c2, r1, r2 }) => c1 === c2 && r1 < r2)
}

function mergedKeyAnchors(refs: readonly string[], range: ReturnType<typeof parseRange>, keys: readonly number[]) {
  const anchors = new Map<number, Map<number, number>>()
  for (const merge of verticalMerges(refs)) {
    if (!keys.includes(merge.c1) || merge.r2 < range.r1 || merge.r1 >= range.r2) continue
    const rows = anchors.get(merge.c1) ?? new Map<number, number>()
    anchors.set(merge.c1, rows)
    for (let row = Math.max(range.r1, merge.r1); row <= Math.min(range.r2, merge.r2); row++) {
      if (rows.has(row)) fail('XLSX_PARSE_FAILED')
      rows.set(row, merge.r1)
    }
  }
  return anchors
}

function analyze(sheet: SpreadsheetSheet, range: ReturnType<typeof parseRange>, query: Extract<XlsxQuery, { operation: 'xlsx_analyze' }>): XlsxResult {
  const { kind } = query
  const columns = query.columns ?? []
  if ((kind === 'count' ? columns.length !== 0 : !columns.length) || new Set(columns).size !== columns.length ||
    (kind === 'group_sum') !== (query.valueColumn !== undefined)) fail('XLSX_INVALID_REQUEST')
  const inRange = (name: string) => {
    const number = columnNumber(name)
    if (number < range.c1 || number > range.c2) fail('XLSX_INVALID_REQUEST')
    return number
  }
  const keys = columns.map(inRange)
  const anchors = query.fillMergedKeys ? mergedKeyAnchors(sheet.merges, range, keys) : undefined
  const valueCol = query.valueColumn ? inRange(query.valueColumn) : 0
  const filters = (query.filters ?? []).map(filter => ({ ...filter, index: inRange(filter.column) }))
  if (filters.some(filter => !['eq', 'ne'].includes(filter.op) && typeof filter.value !== 'number')) fail('XLSX_INVALID_REQUEST')
  const result: Extract<XlsxResult, { operation: 'xlsx_analyze' }> = {
    operation: query.operation, sheet: query.sheet, range: query.range, kind, scannedRows: range.rows,
    emptyRows: 0, filteredRows: 0, unavailableFilterRows: 0, matchedRows: 0, includedRows: 0, excludedKeyRows: 0, excludedValueRows: 0,
    hiddenRows: 0, skippedHiddenRows: 0, filledMergedKeyRows: 0,
  }
  const missing = columns.map(column => ({ column, blank: 0, error: 0, uncachedFormula: 0 }))
  const groups = new Map<string, { key: XlsxScalar[]; count: number; sum: number }>()
  let groupKeySize = 0, total = 0, missingRows = 0
  for (let r = range.r1; r <= range.r2; r++) {
    const row = sheet.rows.get(r)
    if (sheet.hiddenRows[r - 1]?.hidden) {
      result.hiddenRows++
      if (query.visibleRowsOnly) { result.skippedHiddenRows++; continue }
    }
    const get = (c: number) => readCell(row?.get(c))
    let nonEmpty = false
    for (let c = range.c1; row && c <= range.c2; c++) {
      if (get(c).state !== 'blank') { nonEmpty = true; break }
    }
    if (!nonEmpty) { result.emptyRows++; continue }
    const tested = filters.map(filter => ({ filter, actual: get(filter.index) }))
    if (tested.some(({ actual }) => actual.state !== 'value')) { result.unavailableFilterRows++; continue }
    if (tested.some(({ actual, filter }) => actual.state === 'value' && !matches(actual, filter.value, filter.op))) { result.filteredRows++; continue }
    result.matchedRows++
    let filledMergedKey = false
    const selected = keys.map(column => {
      const cell = get(column)
      const anchorRow = anchors?.get(column)?.get(r)
      if (cell.state !== 'blank' || anchorRow === undefined || anchorRow === r) return cell
      const anchor = readCell(sheet.rows.get(anchorRow)?.get(column))
      filledMergedKey ||= anchor.state === 'value'
      return anchor
    })
    if (filledMergedKey) result.filledMergedKeyRows++
    if (kind === 'missing') {
      if (selected.some(cell => cell.state !== 'value')) missingRows++
      selected.forEach(({ state }, index) => {
        if (state !== 'value') missing[index][state === 'uncached_formula' ? 'uncachedFormula' : state]++
      })
    } else if (kind !== 'count') {
      const key = selected.flatMap(cell => cell.state === 'value' ? [cell.value] : [])
      if (key.length !== keys.length) { result.excludedKeyRows++; continue }
      const numeric = valueCol ? get(valueCol) : undefined
      const number = numeric?.state === 'value' ? numeric.number : undefined
      if (valueCol && number === undefined) { result.excludedValueRows++; continue }
      const encoded = JSON.stringify(key)
      let group = groups.get(encoded)
      if (!group) {
        if (groups.size >= 20_000 || (groupKeySize += Buffer.byteLength(encoded)) > 4_000_000) fail('XLSX_BUDGET_EXCEEDED')
        group = { key, count: 0, sum: 0 }
        groups.set(encoded, group)
      }
      group.count++
      if (number !== undefined) { group.sum = add(group.sum, number); total = add(total, number) }
    }
    result.includedRows++
  }
  if (kind === 'missing') return { ...result, missingRows, missingByColumn: missing }
  if (kind === 'count') return result
  const eligible = [...groups.values()].filter(group => kind !== 'duplicates' || group.count > 1)
  if (kind === 'duplicates') {
    result.duplicateRows = eligible.reduce((sum, group) => sum + group.count, 0)
    result.duplicateExtraRows = result.duplicateRows - eligible.length
  }
  if (kind === 'group_sum') result.total = total
  eligible.sort((a, b) => (kind === 'group_sum' ? b.sum - a.sum : 0) || b.count - a.count)
  result.totalGroups = eligible.length
  result.groups = []
  for (const group of eligible.slice(0, 50)) {
    const key = group.key.map(value => typeof value === 'string' ? value.slice(0, 256) : value)
    result.groups.push({ key, count: group.count, ...(kind === 'group_sum' ? { sum: group.sum } : {}),
      ...(key.some((value, index) => value !== group.key[index]) ? { clipped: true } : {}) })
    if (size(result) > XLSX_RESULT_BYTES - 100) { result.groups.pop(); break }
  }
  result.omittedGroups = eligible.length - result.groups.length
  return result
}

function visibleSheets(bytes: Uint8Array, format: SpreadsheetFormat) {
  try { return readSpreadsheet(bytes, format) }
  catch (error) { fail(error instanceof SpreadsheetReadError && error.limit ? 'XLSX_BUDGET_EXCEEDED' : 'XLSX_PARSE_FAILED') }
}

export async function queryXlsx(bytes: Uint8Array, query: XlsxQuery, format: SpreadsheetFormat = 'xlsx'): Promise<XlsxResult> {
  if (!bytes.length || bytes.length > ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES) fail('XLSX_BUDGET_EXCEEDED')
  const range = query.operation === 'xlsx_inspect' ? undefined : parseRange(query.range)
  if (range && (range.rows > MAX_ROWS || range.cells > (query.operation === 'xlsx_read_range' ? MAX_SAMPLE_CELLS : MAX_SCAN))) fail('XLSX_BUDGET_EXCEEDED')
  const sheets = visibleSheets(bytes, format)
  if (query.operation === 'xlsx_inspect') return inspect(sheets)
  const sheet = sheets.find(sheet => sheet.name === query.sheet)
  if (!sheet) fail('XLSX_SHEET_NOT_AVAILABLE')
  if (query.operation === 'xlsx_analyze') return analyze(sheet, range!, query)
  const cells: XlsxSample[] = []
  const { r1, r2, c1, c2 } = range!
  for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) {
    cells.push(sample(`${columnName(c)}${r}`, readCell(sheet.rows.get(r)?.get(c))))
  }
  const result: XlsxResult = { operation: query.operation, sheet: query.sheet, range: query.range, cells }
  if (size(result) > XLSX_RESULT_BYTES) fail('XLSX_BUDGET_EXCEEDED')
  return result
}

export async function readXlsxHeadings(bytes: Uint8Array, requestedSheets: readonly (string | undefined)[], format: SpreadsheetFormat = 'xlsx') {
  if (!bytes.length || bytes.length > ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES) fail('XLSX_BUDGET_EXCEEDED')
  const sheets = visibleSheets(bytes, format)
  const firstSheet = sheets[0]?.name
  const requested = new Set(requestedSheets.map(name => name ?? firstSheet))
  const headings = new Map<string, Set<string>>()
  let scanned = 0
  for (const sheet of sheets) {
    if (!requested.has(sheet.name)) continue
    const values = new Set<string>()
    let hasHeadingRow = false
    for (const [row, cells] of sheet.rows) {
      if (hasHeadingRow) break
      if (sheet.hiddenRows[row - 1]?.hidden) continue
      for (const [column, cell] of cells) {
        if (sheet.hiddenColumns[column - 1]?.hidden) continue
        if (++scanned > MAX_SCAN) fail('XLSX_BUDGET_EXCEEDED')
        const result = readCell(cell)
        if (result.state === 'blank') continue
        hasHeadingRow = true
        if (result.state === 'value') values.add(String(result.value).trim())
      }
    }
    headings.set(sheet.name, values)
  }
  return { firstSheet, visibleSheets: new Set(sheets.map(sheet => sheet.name)), headings }
}
