import { createRequire } from 'node:module'
import { decodeDocumentText, readSpreadsheet, SpreadsheetReadError } from './spreadsheet-reader'
import { isSpreadsheetFormat, type SpreadsheetFormat } from '../../src/shared/document-formats'
import { unzipSync } from 'fflate'
import { XMLParser } from 'fast-xml-parser'
import { posix } from 'node:path'
import { DOCUMENT_PREVIEW_FULL_FILE_BYTES, type DocumentPreviewContent } from '../../src/shared/document-preview'
import { DocumentPreviewError } from '../errors/document-preview-error'
import { readLegacyWordText } from './legacy-word-text'
import { sampleXlsxPreview } from './xlsx-preview-sample'

const escape = (text: string) => text.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!)
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp'])
const officeNotice = '内容预览；复杂排版、图表和分页可能与原件不同。'
const maxSpreadsheetPreviewCells = 100_000
const require = createRequire(import.meta.url)

function officeEntries(bytes: Uint8Array, extract: boolean): Record<string, Uint8Array> {
  let total = 0, count = 0
  // Match delivery validation's archive budget before third-party readers expand the ZIP.
  return unzipSync(bytes, { filter: entry => {
    if (++count > 2048 || (total += entry.originalSize) > 64 * 1024 * 1024) throw new DocumentPreviewError('OFFICE_TOO_LARGE')
    return extract && /\.(?:xml|rels|png|jpe?g|webp)$/i.test(entry.name)
  } })
}

async function word(bytes: Uint8Array): Promise<DocumentPreviewContent> {
  officeEntries(bytes, false)
  const mammoth = require('mammoth') as typeof import('mammoth')
  const result = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) as unknown as Buffer }, {
    externalFileAccess: false, includeEmbeddedStyleMap: false,
    convertImage: mammoth.images.imgElement(async image => ({ src: imageTypes.has(image.contentType) ? `data:${image.contentType};base64,${await image.readAsBase64String()}` : '' })),
  })
  return { kind: 'html', sections: [{ title: '正文', html: result.value || '<p>没有可预览的正文。</p>' }],
    notices: [officeNotice, ...(result.messages.length ? ['部分内容未能完整呈现，请以原件为准。'] : [])] }
}

function fullSpreadsheet(bytes: Uint8Array, format: SpreadsheetFormat): DocumentPreviewContent {
  const sheets = readSpreadsheet(bytes, format)
  const sections: { title: string; html: string }[] = []
  const notices = [officeNotice]
  let missingFormula = false
  let previewCells = 0
  for (const sheet of sheets) {
    let columnCount = 0
    for (const cells of sheet.rows.values()) for (const column of cells.keys()) columnCount = Math.max(columnCount, column)
    // Sparse sheets still produce a rectangular table, so budget before creating empty cells.
    previewCells += sheet.rows.size * columnCount
    if (previewCells > maxSpreadsheetPreviewCells) throw new DocumentPreviewError('SPREADSHEET_TOO_LARGE')
    let rows: string[] = []
    let start = 1
    let lastRow = 0
    const flush = (end: number) => {
      sections.push({ title: sheet.rows.size > 200 ? `${sheet.name} · ${start}–${end} 行` : sheet.name,
        html: `<table><tbody>${rows.join('')}</tbody></table>` })
      rows = []; start = end + 1
    }
    for (const [rowNumber, row] of sheet.rows) {
      lastRow = rowNumber
      const cells: string[] = []
      for (let column = 1; column <= columnCount; column++) {
        const cell = row.get(column)
        let text = cell?.text ?? ''
        if (cell?.formula && cell.value === undefined) {
          text = '公式结果未缓存'; missingFormula = true
        }
        cells.push(`<td>${escape(text)}</td>`)
      }
      rows.push(`<tr><th>${rowNumber}</th>${cells.join('')}</tr>`)
      if (rows.length === 200) flush(rowNumber)
    }
    if (rows.length) flush(lastRow)
    if (!sheet.rows.size) sections.push({ title: sheet.name, html: '<p>空工作表</p>' })
  }
  if (missingFormula) notices.push('部分公式没有缓存结果，预览未执行公式重算，也未将其当作零。')
  return { kind: 'html', sections: sections.length ? sections : [{ title: '工作簿', html: '<p>没有可见工作表。</p>' }], notices }
}

async function spreadsheet(bytes: Uint8Array, format: SpreadsheetFormat): Promise<DocumentPreviewContent> {
  if (bytes.byteLength <= DOCUMENT_PREVIEW_FULL_FILE_BYTES) {
    try { return fullSpreadsheet(bytes, format) }
    catch (error) {
      if (error instanceof DocumentPreviewError) throw error
      if (!(error instanceof SpreadsheetReadError && error.limit)) throw new DocumentPreviewError('SPREADSHEET_PARSE_FAILED', { cause: error })
    }
  }
  if (format !== 'xlsx') throw new DocumentPreviewError('SPREADSHEET_TOO_LARGE')
  try { return await sampleXlsxPreview(bytes) }
  catch (error) {
    if (error instanceof DocumentPreviewError) throw error
    throw new DocumentPreviewError('SPREADSHEET_PARSE_FAILED', { cause: error })
  }
}

type Xml = Record<string, unknown>
const record = (value: unknown): Xml => value && typeof value === 'object' && !Array.isArray(value) ? value as Xml : {}
const list = (value: unknown): unknown[] => value === undefined ? [] : Array.isArray(value) ? value : [value]
const xmlParser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, parseTagValue: false, processEntities: false })
function xml(entries: Record<string, Uint8Array>, name: string): Xml {
  const bytes = entries[name]
  if (!bytes) return {}
  const text = new TextDecoder().decode(bytes)
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new DocumentPreviewError('UNSUPPORTED_XML')
  return record(xmlParser.parse(text))
}
function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(textOf).join('')
  return Object.entries(record(value)).filter(([key]) => !key.startsWith('@_')).map(([key, child]) => key === 't' ? textOf(child) : key === 'br' ? '\n' : textOf(child)).join('')
}
function paragraphs(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(paragraphs)
  return Object.entries(record(value)).flatMap(([key, child]) => key === 'p' ? list(child).map(textOf).filter(Boolean) : paragraphs(child))
}
function relationships(entries: Record<string, Uint8Array>, name: string): Xml[] {
  return list(record(xml(entries, name).Relationships).Relationship).map(record).filter(item => item['@_TargetMode'] !== 'External')
}
function archiveTarget(base: string, target: unknown): string {
  if (typeof target !== 'string' || target.includes('\\') || /^[a-z]+:/i.test(target)) return ''
  const path = target.startsWith('/') ? posix.normalize(target.slice(1)) : posix.normalize(posix.join(base, target))
  return path.startsWith('../') ? '' : path
}
function presentation(bytes: Uint8Array): DocumentPreviewContent {
  const entries = officeEntries(bytes, true)
  const presentation = record(xml(entries, 'ppt/presentation.xml').presentation)
  const rels = relationships(entries, 'ppt/_rels/presentation.xml.rels')
  const sections = list(record(presentation.sldIdLst).sldId).map((id, index) => {
    const relationship = rels.find(rel => rel['@_Id'] === record(id)['@_id'])
    const path = archiveTarget('ppt', relationship?.['@_Target'])
    const content = xml(entries, path)
    const lines = paragraphs(content)
    const imageRels = relationships(entries, posix.join(posix.dirname(path), '_rels', `${posix.basename(path)}.rels`))
    const images = imageRels.filter(rel => typeof rel['@_Type'] === 'string' && rel['@_Type'].endsWith('/image')).flatMap(rel => {
      const target = archiveTarget(posix.dirname(path), rel['@_Target'])
      const data = entries[target]
      const extension = posix.extname(target).slice(1).toLowerCase()
      const mime = extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg' : `image/${extension}`
      return data && imageTypes.has(mime) ? [`<img alt="" src="data:${mime};base64,${Buffer.from(data).toString('base64')}">`] : []
    })
    const html = [...lines.map(line => `<p>${escape(line)}</p>`), ...images].join('')
    return { title: `第 ${index + 1} 页`, html: html || '<p>本页没有可提取的文本或图片，请查看原件。</p>' }
  })
  if (!sections.length) throw new DocumentPreviewError('PRESENTATION_EMPTY')
  return { kind: 'html', sections, notices: [officeNotice, '演示文稿按页面展示文字和嵌入图片，不播放动画。'] }
}

export async function convertDocumentPreview(format: string, bytes: Uint8Array): Promise<DocumentPreviewContent> {
  const extension = format.toLowerCase()
  if (isSpreadsheetFormat(extension)) return spreadsheet(bytes, extension)
  switch (extension) {
    case 'pdf': return { kind: 'pdf', bytes: new Uint8Array(bytes) }
    case 'docx': return word(bytes)
    case 'doc': {
      return { kind: 'html', sections: [{ title: '正文', html: '<pre>' + escape((await readLegacyWordText(bytes)).slice(0, 100_000)) + '</pre>' }],
        notices: ['旧版 Word 仅预览提取的文字，原有排版和图片请在原文件中查看。'] }
    }
    case 'pptx': return presentation(bytes)
    default: {
      const { text } = decodeDocumentText(bytes)
      return { kind: ['md', 'markdown'].includes(format.toLowerCase()) ? 'markdown' : 'text', text }
    }
  }
}
