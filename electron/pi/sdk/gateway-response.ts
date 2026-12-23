import { createParser } from 'eventsource-parser'
import { errorEnvelope, errorRecord, errorStatuses, isSerializedError } from '../../common/error-envelope'
import type { GatewayProtocol } from '../../common/gateway-protocol-config'
import { readApiDiagnostic, safeApiDiagnostic } from '../../common/platform/api-diagnostic'
import type { ApiDiagnostic } from '../../../src/shared/api-diagnostic'
import { RUNTIME_FAILURE_MESSAGES, type RuntimeFailureCode } from '../../../src/shared/runtime-feedback'
import { gatewayDecision, gatewaySdkErrorBody, gatewaySdkStreamFailureMessage, type GatewayRetryMetadata } from '../../errors/gateway-response-error'
import { ResponsesCallError, ResponsesCallStream, type ResponsesCallObservation } from './responses-call-id'

const MAX_FRAME_BYTES = 8 * 1024 * 1024
const errorEvents = new Set(['error', 'response.failed', 'response.error', 'response.cancelled', 'response.canceled'])
const terminalEvents = new Set(['response.completed', 'response.incomplete', 'response.done'])

const NON_FALLBACK_REASONS = new Set<RuntimeFailureCode>([
  'AUTH_REQUIRED',
  'MODEL_PROVIDER_AUTH_FAILED',
  'MODEL_AUTH_RATE_LIMITED',
  'MODEL_INSUFFICIENT_FUNDS',
  'MODEL_QUOTA_EXCEEDED',
  'MODEL_PAYMENT_REQUIRED',
  'COMPUTE_BILL_OUTSTANDING',
  'RATE_LIMITED',
  'MODEL_CONCURRENCY_LIMIT',
  'MODEL_REQUEST_TOO_LARGE',
  'MODEL_CONTEXT_EXCEEDED',
  'MODEL_TIMEOUT',
  'MODEL_TOOL_SCHEMA_INCOMPATIBLE',
  'MODEL_OUTPUT_SCHEMA_INVALID',
])

const EXPLICIT_PROTOCOL_UNSUPPORTED_CODES = new Set([
  'gateway_protocol_unsupported',
  'protocol_unsupported',
  'unsupported_protocol',
  'unsupported_endpoint',
  'endpoint_not_supported',
])

const NON_PROTOCOL_PLATFORM_CODES = new Set([
  'model_not_found',
  'model_not_allowed',
  'subscription_inactive',
  'subscription_access_denied',
  'subscription_not_found',
  'employee_models_unavailable',
  'insufficient_balance',
  'invalid_parameter',
  'model_output_limit_exceeded',
  'model_request_too_large',
  'member_access_denied',
])

const GENERIC_PROTOCOL_UNSUPPORTED_TEXT: readonly RegExp[] = [
  /\bunsupported (?:api|endpoint|protocol)\b/i,
  /\b(?:endpoint|route|path)\s+(?:is\s+)?(?:not found|not supported|not allowed|unsupported)\b/i,
]

const UPSTREAM_PROTOCOL_UNSUPPORTED_TEXT: Record<GatewayProtocol, readonly RegExp[]> = {
  messages: [
    /\bdoes not allow \/v1\/messages\b/i,
    /\bdoes not support (?:the )?(?:messages api|\/v1\/messages)\b/i,
    /\buse \/v1\/(?:chat\/completions|responses) instead\b/i,
    /\bmessages (?:api|endpoint) (?:is )?(?:not supported|unsupported|disabled|not allowed)\b/i,
    /\b(?:endpoint|route|path)\s+\/v1\/messages\s+(?:is\s+)?(?:not found|not supported|not allowed|unsupported)\b/i,
    /不支持\s*(?:\/v1\/messages|messages)\s*(?:协议|接口|api|端点)?/i,
  ],
  responses: [
    /\bdoes not allow \/v1\/responses\b/i,
    /\bdoes not support (?:the )?(?:responses api|\/v1\/responses)\b/i,
    /\buse \/v1\/(?:chat\/completions|messages) instead\b/i,
    /\bresponses (?:api|endpoint) (?:is )?(?:not supported|unsupported|disabled|not allowed)\b/i,
    /\b(?:endpoint|route|path)\s+\/v1\/responses\s+(?:is\s+)?(?:not found|not supported|not allowed|unsupported)\b/i,
    /不支持\s*(?:\/v1\/responses|responses)\s*(?:协议|接口|api|端点)?/i,
  ],
  'chat/completions': [
    /\bdoes not allow \/v1\/chat\/completions\b/i,
    /\bdoes not support (?:the )?(?:chat[ _-]?completions api|\/v1\/chat\/completions)\b/i,
    /\buse \/v1\/(?:messages|responses) instead\b/i,
    /\b(?:chat\/completions|chat completions) (?:api|endpoint) (?:is )?(?:not supported|unsupported|disabled|not allowed)\b/i,
    /\b(?:endpoint|route|path)\s+\/v1\/chat\/completions\s+(?:is\s+)?(?:not found|not supported|not allowed|unsupported)\b/i,
    /不支持\s*(?:\/v1\/chat\/completions|chat[ /]?completions)\s*(?:协议|接口|api|端点)?/i,
  ],
}

const DISQUALIFYING_ERROR_TEXT = /\b(?:api[ _-]?key|insufficient (?:funds|balance|quota)|rate limit|context (?:length|window)|maximum context|model[_ ]not[_ ]found|model [^\n]{1,120}? does not exist|invalid_api_key)\b|余额不足|额度不足|模型不存在/i

/**
 * Conservative gate for silent pre-first-byte protocol fallback.
 * Never triggers on auth, billing, rate-limit, context overflow, schema, or ordinary business errors.
 */
export function isProtocolUnsupportedFailure(
  failure: Pick<GatewayResponseFailure, 'kind' | 'diagnostic' | 'metadata'>,
  protocol: GatewayProtocol,
): boolean {
  if (failure.kind !== 'http') return false
  if (failure.metadata.reasonCode && NON_FALLBACK_REASONS.has(failure.metadata.reasonCode)) return false

  const { diagnostic } = failure
  const httpStatus = diagnostic.httpStatus ?? 0
  if (httpStatus === 401 || httpStatus === 402 || httpStatus === 408 || httpStatus === 413 || httpStatus === 429 || httpStatus === 504) {
    return false
  }

  const codes = new Set<string>()
  const messages: string[] = []
  for (const item of errorEnvelope(diagnostic)) {
    if (typeof item.code === 'string' && item.code.trim()) codes.add(item.code.trim().toLowerCase())
    if (typeof item.type === 'string' && item.type.trim()) codes.add(item.type.trim().toLowerCase())
    if (typeof item.message === 'string') {
      const trimmed = item.message.trim()
      // Serialized envelopes are traversed structurally; skip raw strings to avoid matching echoed request text.
      if (trimmed && !isSerializedError(trimmed)) messages.push(trimmed)
    }
  }

  const combinedText = messages.join('\n')
  if (DISQUALIFYING_ERROR_TEXT.test(combinedText)) return false

  for (const code of codes) {
    if (EXPLICIT_PROTOCOL_UNSUPPORTED_CODES.has(code)) return true
  }

  const headerSource = diagnostic.headers?.['x-sep-error-source']?.trim().toLowerCase()
  const source = diagnostic.source ?? (headerSource === 'upstream' || headerSource === 'platform' ? headerSource : undefined)

  // Platform rejection: only allow fallback on 404/405 (e.g. older SEP without /messages or /responses route).
  if (source !== 'upstream') {
    if (httpStatus !== 404 && httpStatus !== 405) return false
    for (const code of codes) {
      if (NON_PROTOCOL_PLATFORM_CODES.has(code)) return false
    }
    return true
  }

  // Upstream rejection: explicit 404/405/501 (not model_not_found) or explicit protocol-unsupported text.
  const effectiveStatus = diagnostic.computeStatus ?? httpStatus
  if ((effectiveStatus === 404 || effectiveStatus === 405 || effectiveStatus === 501)
      && !codes.has('model_not_found') && !codes.has('not_found_error')) {
    return true
  }
  if (![400, 403, 404, 405, 422, 501, 502].includes(httpStatus)
      && ![400, 403, 404, 405, 422, 501].includes(effectiveStatus)) {
    return false
  }
  return UPSTREAM_PROTOCOL_UNSUPPORTED_TEXT[protocol].some(pattern => pattern.test(combinedText))
    || GENERIC_PROTOCOL_UNSUPPORTED_TEXT.some(pattern => pattern.test(combinedText))
}

// eventsource-parser bounds buffered characters. SEP limits raw UTF-8 bytes per
// frame, including the SSE fields and delimiters, even for a single read.
function frameByteLimit() {
  let size = 0
  let lineEmpty = true
  let previousCR = false
  let endedFrame = false
  return (chunk: Uint8Array): number => {
    for (let index = 0; index < chunk.length; index++) {
      const byte = chunk[index]
      const continuation = previousCR && byte === 10
      if (endedFrame && !continuation) size = 0
      if (++size > MAX_FRAME_BYTES) return index
      previousCR = byte === 13
      if (continuation) continue
      const newline = previousCR || byte === 10
      endedFrame = newline && lineEmpty
      lineEmpty = newline
    }
    return chunk.length
  }
}

export interface GatewayResponseFailure {
  kind: 'http' | 'sse' | 'json' | 'incomplete'
  diagnostic: ApiDiagnostic
  disallowsRetry: boolean
  retryable?: boolean
  metadata: GatewayRetryMetadata
}

function isErrorPayload(value: unknown): boolean {
  const item = errorRecord(value)
  if (!item) return false
  return (item.error != null && item.error !== false && item.error !== '') || (Array.isArray(item.errors) && item.errors.length > 0)
    || item.success === false || item.ok === false || item.status === 'failed'
    || ['error', 'response.failed', 'response.error'].includes(String(item.type))
    || errorStatuses(item).some(status => status >= 400 && status < 600)
}

function jsonFailureEvidence(diagnostic: ApiDiagnostic): ApiDiagnostic | undefined {
  const item = errorRecord(diagnostic.body)
  if (item && (Array.isArray(item.choices) || item.success === true || item.ok === true)) return undefined
  if ((diagnostic.computeStatus ?? 0) >= 400 || isErrorPayload(item) || isErrorPayload(item?.response) || isErrorPayload(item?.body)) return diagnostic
  // With no error envelope, trust a recognized machine code only, never the accompanying text.
  if (typeof item?.code === 'string') return { httpStatus: diagnostic.httpStatus, code: item.code,
    headers: diagnostic.headers, retryable: diagnostic.retryable }
}

/** Keep gateway evidence before the SDK flattens errors, and never forward a failed stream's DONE. */
export async function guardGatewayResponse(response: Response, options: {
  protocol?: GatewayProtocol
  secrets?: readonly string[]
  signal?: AbortSignal | null
  sdkOverflow: (message: string) => boolean
  onFailure: (failure: GatewayResponseFailure) => void
  onResponseEvent?: () => void
  onCallIdObservation?: (observation: ResponsesCallObservation) => void
}): Promise<Response> {
  const protocol = options.protocol ?? 'responses'
  const operation = 'gateway.' + protocol
  const report = (kind: GatewayResponseFailure['kind'], diagnostic: ApiDiagnostic, evidence = diagnostic) => {
    const retryable = diagnostic.retryable
    const decision = gatewayDecision(evidence, options.sdkOverflow)
    if (kind === 'incomplete' || (kind === 'json' && !decision.metadata.reasonCode)) decision.disallowsRetry = true
    const { request, disallowsRetry, metadata } = decision
    if (disallowsRetry) diagnostic.retryable = false
    else if (decision.retryRequested) diagnostic.retryable = true
    if ((request === 'RATE_LIMITED' || request === 'MODEL_CONCURRENCY_LIMIT') && diagnostic.httpStatus !== 429) {
      diagnostic.computeStatus = 429
      diagnostic.retryable ??= true
    }
    try { options.onFailure({ kind, diagnostic, disallowsRetry, retryable, metadata }) } catch { /* Diagnostic observers do not own the stream. */ }
    return decision
  }
  const streamError = (kind: 'sse' | 'json', diagnostic: ApiDiagnostic, evidence = diagnostic): Error => {
    const decision = report(kind, diagnostic, evidence)
    const { request } = decision
    if (kind === 'json' && !decision.metadata.reasonCode) return new Error(RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED)
    const prefix = request === 'RATE_LIMITED' || request === 'MODEL_CONCURRENCY_LIMIT' ? '429: '
      : request === 'MODEL_TIMEOUT' && diagnostic.retryable === true ? '504: ' : ''
    return new Error(prefix + gatewaySdkStreamFailureMessage(decision))
  }
  if (!response.ok) {
    const diagnostic = await readApiDiagnostic(response, operation, { secrets: options.secrets, signal: options.signal ?? undefined })
    const decision = report('http', diagnostic)
    const { request } = decision
    const headers = new Headers(response.headers)
    headers.delete('content-length')
    headers.delete('content-encoding')
    headers.set('content-type', 'application/json')
    const sdk = gatewaySdkErrorBody(diagnostic, decision)
    if (!request && options.sdkOverflow(sdk.error.message)) sdk.error.message = RUNTIME_FAILURE_MESSAGES.SERVICE_UNAVAILABLE
    if (response.status === 304) return new Response(null, { status: 304, headers })
    return new Response(JSON.stringify(sdk), {
      status: request === 'RATE_LIMITED' || request === 'MODEL_CONCURRENCY_LIMIT' ? 429 : response.status, statusText: response.statusText, headers,
    })
  }
  if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream' || !response.body) {
    const diagnostic = await readApiDiagnostic(response, operation, { secrets: options.secrets, signal: options.signal ?? undefined })
    const evidence = jsonFailureEvidence(diagnostic)
    if (!evidence) report('incomplete', diagnostic, {})
    const error = evidence ? streamError('json', diagnostic, evidence) : new Error(RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED)
    // A failed readable stream cannot be attached to a 204/205 response.
    return new Response(new ReadableStream({ start(controller) { controller.error(error) } }),
      { status: response.status === 204 || response.status === 205 ? 200 : response.status, headers: response.headers })
  }

  const reader = response.body.getReader()
  const allowedBytes = frameByteLimit()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const queue: string[] = []
  const calls = protocol === 'responses' ? new ResponsesCallStream(MAX_FRAME_BYTES, options.onCallIdObservation) : undefined
  let messageStarted = false
  let messageStopReason = false
  let chatFinishReason = false
  let complete = false
  let sawTrailer = false
  let ended = false
  let failure: Error | undefined
  let failedFrame: string | undefined
  let failedValue: unknown
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  const parser = createParser({
    maxBufferSize: MAX_FRAME_BYTES,
    onError(error) {
      if (error.type === 'max-buffer-size-exceeded') {
        failure ??= new Error(RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED)
      }
    },
    onEvent(event) {
      if (failure || failedFrame !== undefined) return
      let value: unknown
      try { value = JSON.parse(event.data) } catch { /* Named error events may contain plain text. */ }
      const isObject = value !== null && typeof value === 'object' && !Array.isArray(value)
      const item = isObject ? value as Record<string, unknown> : {}
      const name = event.event?.trim() ?? ''
      let type = typeof item.type === 'string' ? item.type : name
      const nested = item.response && typeof item.response === 'object' ? item.response as Record<string, unknown> : {}
      const terminal = terminalEvents.has(type)
      if (errorEvents.has(name) || errorEvents.has(type) || isErrorPayload(item) || nested.error != null ||
          terminal && ['failed', 'cancelled', 'canceled'].includes(String(nested.status))) {
        failedFrame = event.data
        failedValue = item
        complete = false
        return
      }
      if (protocol === 'chat/completions') {
        if (event.data.trim() === '[DONE]') {
          sawTrailer = true
          if (chatFinishReason) {
            complete = true
            queue.push('data: [DONE]\n\n')
          }
          return
        }
        if (!isObject) {
          failure = new Error(RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED)
          return
        }
        const choices = Array.isArray(item.choices) ? item.choices : undefined
        if (choices?.some(choice => typeof errorRecord(choice)?.finish_reason === 'string' && String(errorRecord(choice)?.finish_reason).trim().length > 0)) {
          chatFinishReason = true
          complete = true
        }
        options.onResponseEvent?.()
        queue.push(`data: ${event.data.replace(/\n/g, '\ndata: ')}\n\n`)
        return
      }
      if (!calls) {
        if (type === 'ping' || event.data.trim() === '[DONE]') return
        if (!isObject || !/^[a-z_]+$/.test(type) || (name && name !== type) || complete ||
            (type === 'message_start' ? messageStarted || !errorRecord(item.message) : !messageStarted) ||
            (type === 'message_stop' && !messageStopReason)) {
          failure = new Error(RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED)
          return
        }
        if (type === 'message_start') messageStarted = true
        if (type === 'message_delta' && typeof errorRecord(item.delta)?.stop_reason === 'string') messageStopReason = true
        if (type === 'message_stop') complete = true
        options.onResponseEvent?.()
        // Pi's Anthropic decoder dispatches named events. Some gateways only send a JSON type.
        queue.push(`event: ${type}\ndata: ${JSON.stringify({ ...item, type })}\n\n`)
        return
      }
      // The SDK logs raw data on JSON parse failure. Reject damaged Responses
      // events here before adding a missing type or forwarding their contents.
      if (!isObject && name.startsWith('response.')) {
        failure = new Error(RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED)
        return
      }
      if (event.data.trim() === '[DONE]') { sawTrailer = true; return }
      // Count even frames buffered by the call_id guard before the SDK can observe them.
      options.onResponseEvent?.()
      if (terminal) {
        const status = nested.status
        if (complete || (status !== 'completed' && status !== 'incomplete') ||
            (type !== 'response.done' && type !== 'response.' + status)) {
          failure = new Error(RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED)
          return
        }
        // Pi 0.83 only recognizes the status-specific terminal event names.
        type = 'response.' + status
        complete = true
      }
      // The SDK consumes OpenAI data events. Reframing also separates an error from
      // preceding text in the same network chunk so that partial text is retained.
      const data = type.startsWith('response.') && type !== item.type
        ? JSON.stringify({ ...item, type }) : event.data
      try {
        for (const frame of calls.accept(type, item, data, terminal, nested.output)) {
          queue.push(`data: ${frame.replace(/\n/g, '\ndata: ')}\n\n`)
        }
      } catch (error) {
        if (!(error instanceof ResponsesCallError)) throw error
        failure = error
      }
    },
  })
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (!queue.length && !failure && !ended) {
          options.signal?.throwIfAborted()
          const part = await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
            const abort = () => { cleanup(); reject(options.signal?.reason) }
            const cleanup = () => options.signal?.removeEventListener('abort', abort)
            options.signal?.addEventListener('abort', abort, { once: true })
            if (options.signal?.aborted) { abort(); return }
            void reader.read().then(result => { cleanup(); resolve(result) }, error => { cleanup(); reject(error) })
          })
          if (released) return
          if (part.done) {
            ended = true
            parser.feed(decoder.decode())
            // A trailer alone leaves the SDK to report its retryable missing-terminal error.
            if (!complete && (protocol === 'chat/completions' || !sawTrailer) && failedFrame === undefined) {
              failure = new Error(RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED)
            }
          } else {
            const length = allowedBytes(part.value)
            parser.feed(decoder.decode(part.value.subarray(0, length), { stream: true }))
            if (length < part.value.length) failure = new Error(RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED)
          }
          if (failedFrame !== undefined) {
            const item = failedValue as Record<string, unknown>
            const nested = item.response && typeof item.response === 'object' ? item.response as Record<string, unknown> : {}
            const data = nested.error ? JSON.stringify({ body: failedValue, error: nested.error }) : failedFrame
            // Content-Length describes the whole event stream, not the failed frame.
            const frameHeaders = new Headers(response.headers)
            frameHeaders.delete('content-length')
            const diagnostic = await readApiDiagnostic(new Response(data, { headers: frameHeaders }), operation, { secrets: options.secrets })
            diagnostic.httpStatus = response.status
            const rawError = item.error ?? nested.error
            const error = rawError && typeof rawError === 'object' ? rawError as Record<string, unknown> : {}
            const embedded = safeApiDiagnostic({ headers: item.diagnosticHeaders ?? error.headers }, options.secrets)
            if (embedded?.headers) diagnostic.headers = { ...embedded.headers, ...diagnostic.headers }
            failure = streamError('sse', diagnostic)
          } else if (failure instanceof ResponsesCallError) {
            options.onCallIdObservation?.({ stage: 'error', callIdState: failure.state, outputIndex: failure.outputIndex,
              itemId: failure.itemId, callId: failure.callId })
            report('sse', { message: failure.message, httpStatus: response.status, retryable: false })
          } else if (failure) {
            const diagnostic = await readApiDiagnostic(new Response(null, { headers: response.headers }), operation, { secrets: options.secrets })
            report('incomplete', { ...diagnostic, httpStatus: response.status, message: 'SSE ended without a complete response',
              readError: 'Invalid SSE frame, missing terminal event or frame limit exceeded' })
          }
        }
        if (queue.length) { controller.enqueue(encoder.encode(queue.shift()!)); return }
        if (failure) throw failure
        controller.close()
        release()
      } catch (error) {
        if (released) return
        controller.error(error)
        release()
      }
    },
    cancel() { release() },
  }, { highWaterMark: 0 })
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}
