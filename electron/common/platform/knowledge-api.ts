import {
  KNOWLEDGE_MAX_FILE_MIB, knowledgeDownloadRequestSchema, knowledgeRequestSchema, knowledgeResponseSchemas, restoreKnowledgeFilename,
  type KnowledgeAction, type KnowledgeData, type KnowledgeDownloadRequest, type KnowledgeRequest,
} from '../../../src/shared/knowledge-contracts'
import { config } from '../config'
import { AuthenticationRequiredError } from './authentication-required-error'
import { platformSourceHeaders } from './platform-source-headers'
import { logger } from '../logger'
import { AuthApiError } from './platform-api'
import { isAuthenticationRateLimit, readApiDiagnostic, safeApiDiagnostic, transportApiDiagnostic } from './api-diagnostic'
import { RUNTIME_FAILURE_MESSAGES } from '../../../src/shared/runtime-feedback'
import type { ApiDiagnostic } from '../../../src/shared/api-diagnostic'
import { createRateLimitBudget, responseRetryDelay } from '../rate-limit-retry'

export class KnowledgeApiError extends Error {
  readonly diagnostic: ApiDiagnostic | undefined
  constructor(
    public readonly statusCode: number,
    public readonly platformCode?: string,
    public readonly requestId?: string,
    public readonly retryAfterMs?: number,
    diagnostic?: ApiDiagnostic,
    public readonly platformMessage?: string,
  ) {
    super(statusCode === 429 && isAuthenticationRateLimit(diagnostic) ? RUNTIME_FAILURE_MESSAGES.MODEL_AUTH_RATE_LIMITED
      : diagnostic?.source === 'upstream' ? '知识库依赖的上游服务暂不可用，请联系平台管理员。' : knowledgeErrorMessage(statusCode, platformCode))
    this.name = 'KnowledgeApiError'; this.diagnostic = safeApiDiagnostic(diagnostic)
  }
  get isUnauthorized(): boolean { return this.statusCode === 401 && this.diagnostic?.source !== 'upstream' }
}
export function knowledgeErrorMessage(status: number, code?: string): string {
  if (code === 'SOURCE_REJECTED') return '平台拒绝了请求来源，请联系管理员检查客户端来源配置。'
  if (code === 'WAIT_LIMIT_EXCEEDED') return '平台要求的等待时间超过 5 分钟，请稍后重试。'
  if (code === 'INVALID_RESPONSE') return '平台返回的数据格式与知识库契约不一致，请联系管理员核查。'
  if (code === 'DOCUMENT_VERSION_CHANGED') return '文档版本已变化，请从第一页重新打开预览。'
  if (code === 'IDEMPOTENCY_CONFLICT') return '此操作标识与另一项操作冲突，请刷新后重新确认操作。'
  if (code === 'KNOWLEDGE_OPERATION_RETIRED') return '此知识库操作已停用，请更新客户端；仍有问题请联系平台管理员。'
  if (code === 'DOCUMENT_PROCESSING') return '文档正在处理，请稍后刷新详情。'
  if (code === 'DOCUMENT_NOT_READY') return '文档尚未就绪，请等待处理完成后重试。'
  if (status === 401) return '登录已失效，请重新登录。'
  if (status === 403) return '当前成员没有执行此知识库操作的权限。'
  if (status === 404) return '知识库或文档不存在，或你已失去访问权限。'
  if (status === 412 || status === 428) return '文档已更新或缺少版本信息，请刷新详情后重新确认操作。'
  if (status === 409) return '当前操作与知识库状态冲突，请刷新后重新确认操作。'
  if (status === 413) return `平台拒绝了过大的请求。知识库客户端的单文件上限为 ${KNOWLEDGE_MAX_FILE_MIB} MiB。`
  if (status === 415) return '平台不支持此文件格式，请使用 PDF、DOCX、TXT 或 MD。'
  if (status === 429) return '知识库请求过于频繁，请等待后重试。'
  if (status === 499) return '请求已取消。'
  if (status === 408) return '请求超时；写入结果可能尚未确认，请先刷新查看，再重试同一操作。'
  if (status >= 500) return '知识库服务暂时不可用，请稍后重试。'
  if (status === 400 || status === 422) return '知识库请求参数不符合平台要求，请检查输入。'
  return '无法连接知识库平台，请检查网络后重试。'
}

export interface KnowledgeApiOptions {
  getAccessToken(forceRefresh?: boolean): Promise<string>
  baseUrl?: string
  webOrigin?: string
  fetch?: typeof fetch
  requestTimeoutMs?: number
  uploadTimeoutMs?: number
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}
export function knowledgeAbortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(new KnowledgeApiError(signal.reason?.name === 'TimeoutError' ? 408 : 499))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (): void => { signal.removeEventListener('abort', abort); resolve() }
    const timer = setTimeout(finish, ms)
    const abort = (): void => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(new KnowledgeApiError(499)) }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}
interface Definition { path: string; method: string; body?: unknown; key?: string; etag?: string; file?: { filename: string; bytes: Uint8Array } }
export interface KnowledgeDocumentDownload {
  filename: string
  body: ReadableStream<Uint8Array>
}
function safeDownloadFilename(value: string | undefined, fallback: string): string {
  const cleaned = [...restoreKnowledgeFilename(value ?? '')].map(character => {
    const code = character.codePointAt(0)!
    return /[\\/:*?"<>|]/.test(character) || code <= 0x1f || code === 0x7f ? '_' : character
  }).join('').trim()
  return cleaned || fallback
}
export function contentDispositionFilename(header: string | null, fallback: string): string {
  if (!header) return fallback
  const extended = /(?:^|;)\s*filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(header)?.[1]
  if (extended) {
    const encoded = extended.trim().replace(/^"(.*)"$/, '$1')
    try { return safeDownloadFilename(decodeURIComponent(encoded), fallback) } catch { return safeDownloadFilename(encoded, fallback) }
  }
  const basic = /(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(header)
  return safeDownloadFilename((basic?.[1] ?? basic?.[2])?.trim(), fallback)
}
function definition(r: KnowledgeRequest): Definition {
  const kb = 'kbId' in r ? '/knowledge-bases/' + encodeURIComponent(r.kbId) : '/knowledge-bases'
  const doc = 'docId' in r ? kb + '/documents/' + encodeURIComponent(r.docId) : kb + '/documents'
  const query = (values: Record<string, string | number | undefined>): string => {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(values)) if (value !== undefined && value !== '') params.set(key, String(value))
    return '?' + params.toString()
  }
  switch (r.action) {
    case 'list': return { path: kb + query({ page: r.page, pageSize: r.pageSize, keyword: r.keyword }), method: 'GET' }
    case 'getBase': return { path: kb, method: 'GET' }
    case 'source': return { path: kb + '/sources/' + encodeURIComponent(r.sourceId), method: 'GET' }
    case 'createBase': return { path: kb, method: 'POST', body: { name: r.name, ...(r.description !== undefined ? { description: r.description } : {}) } }
    case 'updateBase': return { path: kb, method: 'PATCH', body: { name: r.name, description: r.description } }
    case 'deleteBase': return { path: kb, method: 'DELETE' }
    case 'documents': return { path: doc, method: 'GET' }
    case 'getDocument': return { path: doc, method: 'GET' }
    case 'uploadDocument': return { path: doc + '/upload', method: 'POST', file: r.file, key: r.idempotencyKey }
    case 'replaceDocument': return { path: doc + '/versions', method: 'POST', file: r.file, key: r.idempotencyKey, etag: r.etag }
    case 'retryDocument': return { path: doc + '/reprocess', method: 'POST', body: {}, key: r.idempotencyKey, etag: r.etag }
    case 'deleteDocument': return { path: doc, method: 'DELETE', key: r.idempotencyKey, etag: r.etag }
    case 'versions': return { path: doc + '/versions', method: 'GET' }
    case 'preview': return { path: doc + '/preview' + query({ page: r.page, pageSize: r.pageSize, versionId: r.versionId }), method: 'GET' }
    case 'members': return { path: '/enterprise/members' + query({ view: 'knowledge-grant', page: r.page, pageSize: r.pageSize, keyword: r.keyword }), method: 'GET' }
    case 'grants': return { path: kb + '/grants' + query({ page: r.page, pageSize: r.pageSize, keyword: r.keyword }), method: 'GET' }
    case 'grant': return { path: kb + '/grants', method: 'POST', body: { memberIds: r.memberIds } }
    case 'revoke': return { path: kb + '/grants/' + encodeURIComponent(r.memberId), method: 'DELETE' }
    case 'search': return { path: '/knowledge-bases/search', method: 'POST', body: { query: r.query, topK: r.topK, ...(r.knowledgeBaseIds ? { knowledgeBaseIds: r.knowledgeBaseIds } : {}) } }
  }
}

export class KnowledgeApi {
  private readonly fetcher: typeof fetch
  private readonly baseUrl: string
  constructor(private readonly options: KnowledgeApiOptions) {
    this.fetcher = options.fetch ?? globalThis.fetch
    this.baseUrl = (options.baseUrl ?? config.SEP_BASE_URL).replace(/\/+$/, '')
  }
  async execute<R extends KnowledgeRequest>(raw: R, external?: AbortSignal): Promise<KnowledgeData<R['action']>> {
    const request = knowledgeRequestSchema.parse(raw)
    const endpoint = definition(request)
    const control = external ?? new AbortController().signal
    const reserve = createRateLimitBudget(10 * 60_000)
    let refreshed = false
    let forceRefresh = false
    let retries = 0
    for (;;) {
      if (control.aborted) throw new KnowledgeApiError(499)
      const timeout = AbortSignal.timeout(endpoint.file ? this.options.uploadTimeoutMs ?? 60_000 : this.options.requestTimeoutMs ?? 15_000)
      const signal = AbortSignal.any([control, timeout])
      let token: string | undefined
      try {
        token = await knowledgeAbortable(this.options.getAccessToken(forceRefresh), signal)
        forceRefresh = false
        signal.throwIfAborted()
        const headers: Record<string, string> = {
          Authorization: 'Bearer ' + token, ...platformSourceHeaders(this.options.webOrigin ?? config.SEP_WEB_ORIGIN),
          ...(endpoint.key ? { 'Idempotency-Key': endpoint.key } : {}), ...(endpoint.etag ? { 'If-Match': endpoint.etag } : {}),
        }
        let body: FormData | string | undefined
        if (endpoint.file) {
          const form = new FormData()
          const type = /\.pdf$/i.test(endpoint.file.filename) ? 'application/pdf'
            : /\.docx$/i.test(endpoint.file.filename) ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
            : /\.md$/i.test(endpoint.file.filename) ? 'text/markdown' : 'text/plain'
          form.append('file', new Blob([new Uint8Array(endpoint.file.bytes)], { type }), endpoint.file.filename)
          body = form
        } else if (endpoint.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(endpoint.body) }
        headers['Cache-Control'] = 'no-store'
        const response = await knowledgeAbortable(this.fetcher(this.baseUrl + endpoint.path, { method: endpoint.method, headers, body, signal, redirect: 'error' }), signal)
        if (!response.ok) {
          const error = await this.responseError(response, signal, token)
          if (error.isUnauthorized && !refreshed) {
            refreshed = true; forceRefresh = true; continue
          }
          if (response.status === 429 && error.diagnostic?.retryable !== false) {
            const delay = error.retryAfterMs || 2000 * 2 ** retries
            if (!reserve(delay)) throw error
            retries++
            await knowledgeAbortable((this.options.sleep ?? sleep)(delay, control), control)
            continue
          }
          throw error
        }
        let value: unknown = response.status === 204 ? undefined : await this.readJson(response, signal)
        if (request.action === 'search' && value && typeof value === 'object' && !Array.isArray(value)) {
          const result = value as Record<string, unknown>
          const evidence = safeApiDiagnostic({ body: result.diagnostic, message: result.degradationReason }, [token])
          value = { ...result, ...(result.diagnostic !== undefined ? { diagnostic: evidence?.body } : {}),
            ...(typeof result.degradationReason === 'string' ? { degradationReason: evidence?.message } : {}) }
        }
        const parsed = knowledgeResponseSchemas[request.action].safeParse(value)
        if (!parsed.success) {
          const platformRequestId = response.headers.get('x-request-id') ?? undefined
          logger.warn('knowledge response contract validation failed', {
            action: request.action,
            status: response.status,
            contentType: response.headers.get('content-type') ?? undefined,
            platformRequestId,
            issueCount: parsed.error.issues.length,
            issuePaths: parsed.error.issues.slice(0, 10).map(issue => issue.path.join('.')),
            issueCodes: parsed.error.issues.slice(0, 10).map(issue => issue.code),
          })
          throw new KnowledgeApiError(502, 'INVALID_RESPONSE', platformRequestId)
        }
        return parsed.data as KnowledgeData<R['action']>
      } catch (error) {
        if (control.aborted) throw new KnowledgeApiError(499)
        if (error instanceof KnowledgeApiError) throw error
        if (timeout.aborted) throw new KnowledgeApiError(408, undefined, undefined, undefined, transportApiDiagnostic(error, 'knowledge', token ? [token] : []))
        if (error instanceof AuthenticationRequiredError) throw new KnowledgeApiError(401)
        if (error instanceof AuthApiError) throw new KnowledgeApiError(error.statusCode,
          typeof error.error.diagnostic?.code === 'string' ? error.error.diagnostic.code : undefined, error.error.requestId, error.error.retryAfterMs, error.error.diagnostic)
        throw new KnowledgeApiError(0, undefined, undefined, undefined, transportApiDiagnostic(error, 'knowledge', token ? [token] : []))
      }
    }
  }
  async downloadDocument(raw: KnowledgeDownloadRequest, external?: AbortSignal): Promise<KnowledgeDocumentDownload> {
    const request = knowledgeDownloadRequestSchema.parse(raw)
    const control = external ?? new AbortController().signal
    let refreshed = false
    for (;;) {
      if (control.aborted) throw new KnowledgeApiError(499)
      let token: string | undefined
      try {
        token = await knowledgeAbortable(this.options.getAccessToken(refreshed), control)
        const path = `/knowledge-bases/${encodeURIComponent(request.knowledgeBaseId)}/documents/${encodeURIComponent(request.documentId)}/download`
        const response = await knowledgeAbortable(this.fetcher(this.baseUrl + path, {
          method: 'GET',
          headers: { Authorization: 'Bearer ' + token, ...platformSourceHeaders(this.options.webOrigin ?? config.SEP_WEB_ORIGIN), 'Cache-Control': 'no-store' },
          credentials: 'omit', redirect: 'error', signal: control,
        }), control)
        if (!response.ok) {
          const error = await this.responseError(response, control, token, true)
          if (error.isUnauthorized && !refreshed) { refreshed = true; continue }
          throw error
        }
        if (!response.body) throw new KnowledgeApiError(502, 'INVALID_RESPONSE')
        return { filename: contentDispositionFilename(response.headers.get('content-disposition'), `document-${request.documentId}`), body: response.body }
      } catch (error) {
        if (control.aborted) throw new KnowledgeApiError(499)
        if (error instanceof KnowledgeApiError) throw error
        if (error instanceof AuthenticationRequiredError) throw new KnowledgeApiError(401)
        if (error instanceof AuthApiError) throw new KnowledgeApiError(error.statusCode,
          typeof error.error.diagnostic?.code === 'string' ? error.error.diagnostic.code : undefined, error.error.requestId, error.error.retryAfterMs, error.error.diagnostic,
          error.message)
        throw new KnowledgeApiError(0, undefined, undefined, undefined, transportApiDiagnostic(error, 'knowledge-download', token ? [token] : []))
      }
    }
  }
  private async readJson(response: Response, signal: AbortSignal): Promise<unknown> {
    const reader = response.body?.getReader()
    if (!reader) throw new KnowledgeApiError(502, 'INVALID_RESPONSE')
    try {
      const chunks: Uint8Array[] = []; let length = 0
      for (;;) {
        const item = await knowledgeAbortable(reader.read(), signal)
        if (item.done) break
        length += item.value.byteLength
        if (length > 8 * 1024 * 1024) throw new KnowledgeApiError(502, 'INVALID_RESPONSE')
        chunks.push(item.value)
      }
      const bytes = new Uint8Array(length); let offset = 0
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
      if (bytes.length === 0) return undefined
      try { return JSON.parse(new TextDecoder().decode(bytes)) as unknown } catch { throw new KnowledgeApiError(502, 'INVALID_RESPONSE') }
    } finally {
      // Releasing a request must not wait for an unresponsive stream's cancel hook.
      void reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  }
  private async responseError(response: Response, signal: AbortSignal, token: string, preservePlatformMessage = false): Promise<KnowledgeApiError> {
    const diagnostic = await readApiDiagnostic(response, 'knowledge', { maxBytes: 64 * 1024, signal, secrets: [token] })
    signal.throwIfAborted()
    const code = response.status === 403 && diagnostic.source !== 'upstream' && /Origin|Referer|CSRF/.test(diagnostic.message ?? '')
      ? 'SOURCE_REJECTED' : typeof diagnostic.code === 'string' ? diagnostic.code : undefined
    const now = (this.options.now ?? Date.now)()
    return new KnowledgeApiError(response.status, code, diagnostic.sepRequestId, responseRetryDelay(response, diagnostic, now), diagnostic,
      preservePlatformMessage ? diagnostic.message : undefined)
  }
}

export interface KnowledgeApiPort {
  execute<R extends KnowledgeRequest>(request: R, signal?: AbortSignal): Promise<KnowledgeData<R['action']>>
  downloadDocument?(request: KnowledgeDownloadRequest, signal?: AbortSignal): Promise<KnowledgeDocumentDownload>
}
export type { KnowledgeAction }
