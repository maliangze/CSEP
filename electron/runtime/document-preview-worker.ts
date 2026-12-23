import { z } from 'zod'
import { convertDocumentPreview } from './document-preview-converter'
import { extractAttachment } from './attachment-extractor'
import { DocumentPreviewError } from '../errors/document-preview-error'
import { ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES } from '../domain/attachment-extraction'
import { xlsxQuerySchema } from '../domain/xlsx-analysis'
import { queryXlsx, XlsxAnalysisError } from './xlsx-analyzer'
import { pdfPageNumberSchema } from '../domain/pdf-page'
import { isSpreadsheetFormat, spreadsheetFormats } from '../../src/shared/document-formats'
import { exportSpreadsheetCopy, SpreadsheetReadError } from './spreadsheet-reader'

interface ParentPort {
  on(event: 'message', callback: (event: { data: unknown }) => void): void
  postMessage(value: unknown): void
}
const parent = (process as NodeJS.Process & { parentPort: ParentPort }).parentPort
const requestSchema = z.object({ format: z.string(), bytes: z.instanceof(Uint8Array) }).strict()
const extractionSchema = z.object({ extract: z.literal(true), mediaType: z.string().max(128), bytes: z.instanceof(Uint8Array).refine(value => value.byteLength <= ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES) }).strict()
const xlsxRequestSchema = z.object({ xlsx: xlsxQuerySchema, format: z.enum(spreadsheetFormats).default('xlsx'),
  bytes: z.instanceof(Uint8Array).refine(value => value.byteLength <= ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES) }).strict()
const spreadsheetConversionSchema = z.object({ convertSpreadsheet: z.literal(true), format: z.enum(spreadsheetFormats),
  bytes: z.instanceof(Uint8Array).refine(value => value.byteLength <= ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES) }).strict()
const pdfRequestSchema = z.object({ renderPdfPage: pdfPageNumberSchema, bytes: z.instanceof(Uint8Array).refine(value => value.byteLength <= ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES) }).strict()
parent.on('message', ({ data }) => {
  void (async () => {
    if (data && typeof data === 'object' && 'convertSpreadsheet' in data) {
      const request = spreadsheetConversionSchema.safeParse(data)
      if (!request.success) { parent.postMessage({ xlsxError: 'XLSX_INVALID_REQUEST' }); return }
      try {
        const result = exportSpreadsheetCopy(request.data.bytes, request.data.format)
        if (result.byteLength > ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES) throw new SpreadsheetReadError(true)
        parent.postMessage({ result })
      } catch (error) { parent.postMessage({ xlsxError: error instanceof SpreadsheetReadError && error.limit ? 'XLSX_BUDGET_EXCEEDED' : 'XLSX_PARSE_FAILED' }) }
      return
    }
    if (data && typeof data === 'object' && 'xlsx' in data) {
      const request = xlsxRequestSchema.safeParse(data)
      if (!request.success) { parent.postMessage({ xlsxError: 'XLSX_INVALID_REQUEST' }); return }
      try { parent.postMessage({ result: await queryXlsx(request.data.bytes, request.data.xlsx, request.data.format) }) }
      catch (error) { parent.postMessage({ xlsxError: error instanceof XlsxAnalysisError ? error.reason : 'XLSX_PARSE_FAILED' }) }
      return
    }
    if (data && typeof data === 'object' && 'renderPdfPage' in data) {
      const request = pdfRequestSchema.safeParse(data)
      if (!request.success) { parent.postMessage({ pdfPageError: 'PDF_PAGE_RENDER_FAILED' }); return }
      try {
        const { renderPdfPage } = await import('./pdf-page-renderer')
        parent.postMessage({ pdfPage: await renderPdfPage(request.data.bytes, request.data.renderPdfPage) })
      } catch (error) {
        parent.postMessage({ pdfPageError: error instanceof Error && error.name === 'PasswordException' ? 'PDF_PASSWORD_REQUIRED'
          : error instanceof Error && error.message === 'PDF_PAGE_OUT_OF_RANGE' ? 'PDF_PAGE_OUT_OF_RANGE' : 'PDF_PAGE_RENDER_FAILED' })
      }
      return
    }
    const extraction = extractionSchema.safeParse(data)
    if (extraction.success) { parent.postMessage(await extractAttachment(extraction.data.mediaType, extraction.data.bytes)); return }
    const request = requestSchema.safeParse(data)
    if (!request.success) { parent.postMessage({ error: 'INVALID_INPUT' }); return }
    try { parent.postMessage(await convertDocumentPreview(request.data.format, request.data.bytes)) }
    catch (error) { parent.postMessage({ error: error instanceof DocumentPreviewError ? error.reason
      : isSpreadsheetFormat(request.data.format.toLowerCase()) ? 'SPREADSHEET_PARSE_FAILED' : 'CONVERSION_FAILED' }) }
  })()
})
