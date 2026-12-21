import { createParser } from 'eventsource-parser'
import { errorRecord, errorStatuses } from '../../common/error-envelope'
import { readApiDiagnostic, safeApiDiagnostic } from '../../common/platform/api-diagnostic'
import type { ApiDiagnostic } from '../../../src/shared/api-diagnostic'
import { RUNTIME_FAILURE_MESSAGES } from '../../../src/shared/runtime-feedback'
import { gatewayDecision, gatewaySdkErrorBody, gatewaySdkStreamFailureMessage, type GatewayRetryMetadata } from '../../errors/gateway-response-error'
import { ResponsesCallError, ResponsesCallStream, type ResponsesCallObservation } from './responses-call-id'

const MAX_FRAME_BYTES = 8 * 1024 * 1024
const errorEvents = new Set(['error', 'response.failed', 'response.error', 'response.cancelled', 'response.canceled'])
const terminalEvents = new Set(['response.completed', 'response.incomplete', 'response.done'])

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
  secrets?: readonly string[]
  signal?: AbortSignal | null
  sdkOverflow: (message: string) => boolean
  onFailure: (failure: GatewayResponseFailure) => void
  onResponseEvent?: () => void
  onCallIdObservation?: (observation: ResponsesCallObservation) => void
}): Promise<Response> {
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
    const diagnostic = await readApiDiagnostic(response, 'gateway.responses', { secrets: options.secrets, signal: options.signal ?? undefined })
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
    const diagnostic = await readApiDiagnostic(response, 'gateway.responses', { secrets: options.secrets, signal: options.signal ?? undefined })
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
  const calls = new ResponsesCallStream(MAX_FRAME_BYTES, options.onCallIdObservation)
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
            if (!complete && !sawTrailer && failedFrame === undefined) failure = new Error(RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED)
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
            const diagnostic = await readApiDiagnostic(new Response(data, { headers: frameHeaders }), 'gateway.responses', { secrets: options.secrets })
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
            const diagnostic = await readApiDiagnostic(new Response(null, { headers: response.headers }), 'gateway.responses', { secrets: options.secrets })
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
