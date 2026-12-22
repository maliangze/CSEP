import { createRequire } from 'node:module'
import { Unzip, UnzipInflate, unzipSync, zipSync } from 'fflate'
import { SaxesParser, type SaxesTagNS } from 'saxes'
import type { ColInfo, RowInfo } from 'xlsx'
import type { SpreadsheetFormat } from '../../src/shared/document-formats'
import { normalizeXlsxParts } from './xlsx-workbook'

const require = createRequire(import.meta.url)
const archiveLimit = 64 * 1024 * 1024
const cellLimit = 1_000_000
const compoundSignature = Buffer.from('d0cf11e0a1b11ae1', 'hex')
const officeTypes = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
  xlsm: 'application/vnd.ms-excel.sheet.macroenabled.main+xml',
  xlsb: 'application/vnd.ms-excel.sheet.binary.macroenabled.main',
}

export class SpreadsheetReadError extends Error {
  constructor(readonly limit = false) { super(limit ? 'SPREADSHEET_LIMIT' : 'INVALID_SPREADSHEET') }
}

export interface SpreadsheetCell {
  value?: string | boolean | number | Date
  text: string
  numFmt?: string
  formula: boolean
  error: boolean
}

export interface SpreadsheetSheet {
  name: string
  rows: Map<number, Map<number, SpreadsheetCell>>
  hiddenRows: RowInfo[]
  hiddenColumns: ColInfo[]
  merges: string[]
}

export function spreadsheetAddress(row: number, column: number): string {
  let label = ''
  while (column) {
    column--
    label = String.fromCharCode(65 + column % 26) + label
    column = Math.floor(column / 26)
  }
  return `${label}${row}`
}

const tableNs = 'urn:oasis:names:tc:opendocument:xmlns:table:1.0'
const styleNs = 'urn:oasis:names:tc:opendocument:xmlns:style:1.0'
const officeNs = 'urn:oasis:names:tc:opendocument:xmlns:office:1.0'
const odsValues = new Set(['value', 'boolean-value', 'string-value', 'date-value', 'time-value'])

interface OdsSheet {
  hidden: boolean
  hiddenRows: RowInfo[]
  uncached: { row: number; column: number; rows: number; columns: number }[]
}

function odsAttribute(tag: SaxesTagNS, name: string, namespace = tableNs) {
  return Object.values(tag.attributes).find(attr => attr.uri === namespace && attr.local === name)?.value
}

function odsRepeat(tag: SaxesTagNS, name: string, limit: number) {
  const repeat = Number(odsAttribute(tag, name) ?? 1)
  if (!Number.isSafeInteger(repeat) || repeat < 1 || repeat > limit) throw new SpreadsheetReadError(true)
  return repeat
}

// SheetJS omits ODS visibility and some formula cells. Collect them during the expansion check.
function prepareOds(files: Record<string, Uint8Array>) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const hiddenStyles = new Set<string>()
  let style: string | undefined
  const readStyle = (tag: SaxesTagNS) => {
    if (tag.local === 'style') style = odsAttribute(tag, 'family', styleNs) === 'table' ? odsAttribute(tag, 'name', styleNs) : undefined
    if (style && tag.local === 'table-properties') {
      if (['false', '0'].includes(odsAttribute(tag, 'display') ?? '')) hiddenStyles.add(style)
      else hiddenStyles.delete(style)
    }
  }
  if (files['styles.xml']) {
    const styles = new SaxesParser({ xmlns: true })
    styles.on('opentag', tag => { if (tag.uri === styleNs) readStyle(tag) })
    styles.write(decoder.decode(files['styles.xml'])).close()
  }
  const sheets = new Map<string, OdsSheet>()
  const xml = decoder.decode(files['content.xml'])
  const parser = new SaxesParser({ xmlns: true })
  let sheet: OdsSheet | undefined
  let row = 0, column = 0, rows = 1, cells = 0, hiddenCount = 0
  let offset = 0
  const parts: string[] = []
  parser.on('opentag', tag => {
    if (tag.uri === styleNs) readStyle(tag)
    if (tag.uri !== tableNs) return
    if (tag.local === 'table') {
      const name = odsAttribute(tag, 'name')
      if (sheet || !name || sheets.has(name)) throw new SpreadsheetReadError()
      sheet = { hidden: hiddenStyles.has(odsAttribute(tag, 'style-name') ?? ''), hiddenRows: [], uncached: [] }
      sheets.set(name, sheet)
      row = 0
      return
    }
    if (!sheet) return
    if (tag.local === 'table-row') {
      rows = odsRepeat(tag, 'number-rows-repeated', 1_048_576 - row)
      column = 0
      const visibility = odsAttribute(tag, 'visibility')
      if (visibility === 'collapse' || visibility === 'filter') {
        hiddenCount += rows
        if (hiddenCount > cellLimit) throw new SpreadsheetReadError(true)
        for (let i = row; i < row + rows; i++) sheet.hiddenRows[i] = { hidden: true }
      }
    } else if (tag.local === 'table-cell' || tag.local === 'covered-table-cell') {
      const columns = odsRepeat(tag, 'number-columns-repeated', 16_384 - column)
      const formula = odsAttribute(tag, 'formula')
      const type = odsAttribute(tag, 'value-type', officeNs)
      if (!tag.isSelfClosing || type || formula) cells += rows * columns
      if (cells > cellLimit) throw new SpreadsheetReadError(true)
      const hasValue = Object.values(tag.attributes).some(attr => attr.uri === officeNs && odsValues.has(attr.local))
      if (formula && !hasValue && (tag.isSelfClosing || type !== 'string')) {
        sheet.uncached.push({ row, column, rows, columns })
      }
      column += columns
      if (!hasValue || type === 'string') return
    } else return
    // Explicit end tags let SheetJS advance empty rows and read self-closing numeric values.
    if (tag.isSelfClosing) {
      parts.push(xml.slice(offset, parser.position - 2), `></${tag.name}>`)
      offset = parser.position
    }
  })
  parser.on('closetag', tag => {
    if (tag.uri !== tableNs) return
    if (tag.local === 'table-row') row += rows
    if (tag.local === 'table') sheet = undefined
  })
  parser.write(xml).close()
  if (parts.length) {
    parts.push(xml.slice(offset))
    files['content.xml'] = new TextEncoder().encode(parts.join(''))
    if (files['content.xml'].byteLength > archiveLimit) throw new SpreadsheetReadError(true)
  }
  return sheets
}

function checkedArchive(bytes: Uint8Array, format: keyof typeof officeTypes | 'ods') {
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 3 || bytes[3] !== 4) throw new SpreadsheetReadError()
  let expanded = 0
  const declared = new Map<string, number>()
  unzipSync(bytes, { filter: entry => {
    if (declared.size >= 2048 || (expanded += entry.originalSize) > archiveLimit) throw new SpreadsheetReadError(true)
    if (!entry.name || entry.name.length > 1024 || declared.has(entry.name) || entry.name.includes('\\') ||
      entry.name.startsWith('/') || entry.name.split('/').some(part => ['.', '..', '__proto__', 'constructor', 'prototype'].includes(part))) {
      throw new SpreadsheetReadError()
    }
    declared.set(entry.name, entry.originalSize)
    return false
  } })
  const files: Record<string, Uint8Array> = Object.create(null)
  // Verify actual expansion before the spreadsheet parser opens the archive.
  const unzip = new Unzip(file => {
    const expected = declared.get(file.name)
    if (expected === undefined || Object.hasOwn(files, file.name)) throw new SpreadsheetReadError()
    const contents = new Uint8Array(expected)
    files[file.name] = contents
    let written = 0
    file.ondata = (error, chunk, done) => {
      if (error || written + chunk.length > expected) throw new SpreadsheetReadError()
      contents.set(chunk, written)
      written += chunk.length
      if (!done) return
      if (written !== expected) throw new SpreadsheetReadError()
      if (/\.(?:xml|rels)$/i.test(file.name) &&
        /<!DOCTYPE|<!ENTITY/i.test(Buffer.from(contents.buffer).toString('latin1').replaceAll('\0', ''))) throw new SpreadsheetReadError()
      declared.delete(file.name)
    }
    file.start()
  })
  unzip.register(UnzipInflate)
  for (let offset = 0; offset < bytes.length; offset += 16_384) unzip.push(bytes.subarray(offset, offset + 16_384), offset + 16_384 >= bytes.length)
  if (declared.size) throw new SpreadsheetReadError()
  const decoder = new TextDecoder()
  let odsSheets: Map<string, OdsSheet> | undefined
  if (format === 'ods') {
    if (!files['content.xml'] || decoder.decode(files.mimetype) !== 'application/vnd.oasis.opendocument.spreadsheet') throw new SpreadsheetReadError()
    odsSheets = prepareOds(files)
  } else {
    const part = format === 'xlsb' ? 'xl/workbook.bin' : 'xl/workbook.xml'
    if (!files[part]) throw new SpreadsheetReadError()
    const manifest = '[Content_Types].xml'
    if (!files[manifest] && format === 'xlsx' && files['xl/_rels/workbook.xml.rels']) {
      // Accept the same incomplete OOXML packages as the previous XLSX reader.
      const parts = Object.keys(files).filter(name => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
      files[manifest] = new TextEncoder().encode(
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="${officeTypes.xlsx}"/>` +
        parts.map(name => `<Override PartName="/${name}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') + '</Types>',
      )
    }
    const types = decoder.decode(files[manifest]).toLowerCase()
    if (!(types.includes(`"${officeTypes[format]}"`) || types.includes(`'${officeTypes[format]}'`))) throw new SpreadsheetReadError()
  }
  return { bytes: zipSync(files, { level: 0 }), odsSheets }
}

export function decodeDocumentText(bytes: Uint8Array): { text: string; encoding: string } {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { text: new TextDecoder('utf-16le', { fatal: true }).decode(bytes), encoding: 'UTF16' }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { text: new TextDecoder('utf-16be', { fatal: true }).decode(bytes), encoding: 'UTF16' }
  try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'UTF8' } }
  catch { return { text: new TextDecoder('gb18030', { fatal: true }).decode(bytes), encoding: 'GB18030' } }
}

function delimitedText(bytes: Uint8Array, format: 'csv' | 'tsv') {
  const { text } = decodeDocumentText(bytes)
  for (const character of text) {
    if (character < ' ' && character !== '\t' && character !== '\n' && character !== '\r') throw new SpreadsheetReadError()
  }
  const directive = /^sep=([,;\t])(?:\r\n|\r|\n)/.exec(text)
  const separator = format === 'tsv' ? '\t' : directive?.[1] ?? ','
  return `sep=${separator}\n${directive && format === 'csv' ? text.slice(directive[0].length) : text}`
}

function delimitedNumber(text: string) {
  // Keep identifiers, long integers and ambiguous date/number strings verbatim.
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text) || text.replace(/[-.]/g, '').length > 15) return text
  return Number(text)
}

export function readSpreadsheet(bytes: Uint8Array, format: SpreadsheetFormat): SpreadsheetSheet[] {
  const sheetjs = require('xlsx') as typeof import('xlsx')
  const delimited = format === 'csv' || format === 'tsv'
  let input: Uint8Array | string
  let odsSheets: Map<string, OdsSheet> | undefined
  if (delimited) input = delimitedText(bytes, format)
  else if (format === 'xls') {
    const signature = Buffer.from(bytes.subarray(0, 8))
    if (!signature.equals(compoundSignature) && !(bytes[0] === 9 && [0, 2, 4, 8].includes(bytes[1]))) throw new SpreadsheetReadError()
    input = bytes
  } else {
    const archive = checkedArchive(bytes, format)
    input = archive.bytes
    odsSheets = archive.odsSheets
    if (format === 'xlsx' || format === 'xlsm') input = normalizeXlsxParts(input) ?? input
  }
  const workbook = sheetjs.read(input, {
    type: delimited ? 'string' : 'array', raw: delimited, cellDates: true, cellFormula: true, cellNF: true,
    cellHTML: false, cellStyles: format !== 'ods', sheetStubs: format !== 'ods', bookVBA: false,
  })
  let count = 0
  const names = odsSheets ? [...odsSheets.keys()] : workbook.SheetNames
  return names.flatMap((name, index) => {
    const ods = odsSheets?.get(name)
    if (ods?.hidden || workbook.Workbook?.Sheets?.[index]?.Hidden) return []
    const sheet = workbook.Sheets[name]
    if (!sheet || !Object.hasOwn(workbook.Sheets, name)) throw new SpreadsheetReadError()
    for (const range of ods?.uncached ?? []) {
      for (let r = range.row; r < range.row + range.rows; r++) {
        for (let c = range.column; c < range.column + range.columns; c++) {
          sheet[spreadsheetAddress(r + 1, c + 1)] = { t: 'z', f: 'uncached' }
        }
      }
    }
    const rows: SpreadsheetSheet['rows'] = new Map()
    for (const address of Object.keys(sheet)) {
      if (address.startsWith('!')) continue
      const cell = sheet[address]
      const formula = !!(cell.f || cell.F)
      if (cell.t === 'z' && !formula) continue
      if (++count > cellLimit) throw new SpreadsheetReadError(true)
      const { r, c } = sheetjs.utils.decode_cell(address)
      if (r < 0 || r >= 1_048_576 || c < 0 || c >= 16_384) throw new SpreadsheetReadError(true)
      const value = cell.t === 'z' ? undefined : delimited && typeof cell.v === 'string' ? delimitedNumber(cell.v) : cell.v
      const row = rows.get(r + 1) ?? new Map<number, SpreadsheetCell>()
      row.set(c + 1, { value, text: cell.w ?? String(value ?? ''), numFmt: cell.z, formula, error: cell.t === 'e' })
      rows.set(r + 1, row)
    }
    return [{ name, rows: new Map([...rows].sort(([a], [b]) => a - b).map(([row, cells]) =>
      [row, new Map([...cells].sort(([a], [b]) => a - b))])), hiddenRows: ods?.hiddenRows ?? sheet['!rows'] ?? [],
      hiddenColumns: sheet['!cols'] ?? [], merges: (sheet['!merges'] ?? []).map(sheetjs.utils.encode_range) }]
  })
}

/** Export visible cell data as an editable XLSX copy without carrying executable content. */
export function exportSpreadsheetCopy(bytes: Uint8Array, format: SpreadsheetFormat): Uint8Array {
  const sheetjs = require('xlsx') as typeof import('xlsx')
  const target = sheetjs.utils.book_new()
  for (const sheet of readSpreadsheet(bytes, format)) {
    const output: import('xlsx').WorkSheet = {}
    let bottom = 0, right = 0
    for (const [row, cells] of sheet.rows) for (const [column, cell] of cells) {
      if (cell.formula && cell.value === undefined) {
        output[spreadsheetAddress(row, column)] = { t: 's', v: '[FORMULA_RESULT_NOT_CACHED]' }
        bottom = Math.max(bottom, row); right = Math.max(right, column)
        continue
      }
      if (cell.value === undefined) continue
      const value = cell.value
      const type = cell.error ? 'e' : typeof value === 'boolean' ? 'b' : typeof value === 'number' ? 'n' : value instanceof Date ? 'd' : 's'
      output[spreadsheetAddress(row, column)] = { t: type, v: value, ...(cell.numFmt ? { z: cell.numFmt } : {}) }
      bottom = Math.max(bottom, row); right = Math.max(right, column)
    }
    if (bottom * right > cellLimit) throw new SpreadsheetReadError(true)
    if (bottom && right) output['!ref'] = `A1:${spreadsheetAddress(bottom, right)}`
    output['!merges'] = sheet.merges.map(sheetjs.utils.decode_range)
    output['!rows'] = sheet.hiddenRows
    output['!cols'] = sheet.hiddenColumns
    sheetjs.utils.book_append_sheet(target, output, sheet.name)
  }
  if (!target.SheetNames.length) throw new SpreadsheetReadError()
  return new Uint8Array(sheetjs.write(target, { type: 'buffer', bookType: 'xlsx', compression: true }))
}
