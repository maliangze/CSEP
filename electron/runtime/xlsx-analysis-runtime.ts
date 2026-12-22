import { ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES } from '../domain/attachment-extraction'
import { XLSX_RESULT_BYTES, xlsxFailureSchema, xlsxQuerySchema, xlsxResultSchema, type ConvertSpreadsheet, type RunXlsxQuery } from '../domain/xlsx-analysis'
import { isSpreadsheetFormat } from '../../src/shared/document-formats'
import type { DocumentPreviewWorker } from './document-preview-runtime'

export class XlsxAnalysisRuntime {
  private cancel?: () => void
  constructor(private readonly createWorker: () => DocumentPreviewWorker, private readonly timeoutMs = 30_000) {}

  run: RunXlsxQuery = async (bytes, query, signal, format = 'xlsx') => {
    if (!xlsxQuerySchema.safeParse(query).success) throw new Error('XLSX_INVALID_REQUEST')
    return this.request(bytes, { xlsx: query, bytes, format }, signal, raw => {
      const result = xlsxResultSchema.safeParse(raw)
      const value = result.success ? result.data : undefined
      return value && value.operation === query.operation &&
        (value.operation === 'xlsx_inspect' || ('sheet' in query && value.sheet === query.sheet && value.range === query.range)) &&
        (value.operation !== 'xlsx_analyze' || ('kind' in query && value.kind === query.kind)) &&
        Buffer.byteLength(JSON.stringify(value)) <= XLSX_RESULT_BYTES ? value : undefined
    })
  }

  convert: ConvertSpreadsheet = async (bytes, format, signal) => {
    if (!isSpreadsheetFormat(format)) throw new Error('XLSX_INVALID_REQUEST')
    return this.request(bytes, { convertSpreadsheet: true, bytes, format }, signal, raw =>
      raw instanceof Uint8Array && raw.byteLength > 0 && raw.byteLength <= ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES ? raw : undefined)
  }

  private request<T>(bytes: Uint8Array, message: object, signal: AbortSignal | undefined, validate: (raw: unknown) => T | undefined): Promise<T> {
    signal?.throwIfAborted()
    if (this.cancel) throw new Error('XLSX_BUSY')
    if (bytes.byteLength > ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES) throw new Error('XLSX_BUDGET_EXCEEDED')
    let worker: DocumentPreviewWorker
    try { worker = this.createWorker() } catch { throw new Error('XLSX_WORKER_FAILED') }
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const finish = (error: unknown, value?: T) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        this.cancel = undefined
        try { worker.kill() } catch { /* Already exited. */ }
        if (value !== undefined) resolve(value)
        else reject(error)
      }
      const abort = () => finish(signal?.reason ?? new Error('XLSX_CANCELLED'))
      const timer = setTimeout(() => finish(new Error('XLSX_TIMEOUT')), this.timeoutMs)
      this.cancel = abort
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) { abort(); return }
      try {
        worker.on('message', raw => {
          if (settled) return
          const message = raw as { result?: unknown; xlsxError?: unknown } | null
          const error = xlsxFailureSchema.safeParse(message?.xlsxError)
          const value = validate(message?.result)
          if (value !== undefined) finish(undefined, value)
          else finish(new Error(error.success ? error.data : 'XLSX_WORKER_FAILED'))
        })
        worker.once('exit', () => finish(new Error('XLSX_WORKER_FAILED')))
        worker.postMessage(message)
      } catch { finish(new Error('XLSX_WORKER_FAILED')) }
    })
  }

  stop(): void { this.cancel?.() }
}
