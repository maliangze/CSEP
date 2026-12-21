import { createParser } from 'eventsource-parser'
import { readApiDiagnostic, safeApiDiagnostic } from '../../common/platform/api-diagnostic'
import type { ApiDiagnostic } from '../../../src/shared/api-diagnostic'
import { RUNTIME_FAILURE_MESSAGES } from '../../../src/shared/runtime-feedback'
import { gatewayFailureMessage, gatewaySdkErrorBody } from '../../errors/gateway-response-error'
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
  kind: 'http' | 'sse' | 'incomplete'
  diagnostic: ApiDiagnostic
}

/** Keep gateway evidence before the SDK flattens errors, and never forward a failed stream's DONE. */
export async function guardGatewayResponse(response: Response, options: {
  secrets?: readonly string[]
  signal?: AbortSignal | null
  onFailure: (failure: GatewayResponseFailure) => void
  onResponseEvent?: () => void
  onCallIdObservation?: (observation: ResponsesCallObservation) => void
}): Promise<Response> {
  const report = (kind: GatewayResponseFailure['kind'], diagnostic: ApiDiagnostic): void => {
    try { options.onFailure({ kind, diagnostic }) } catch { /* Diagnostic observers do not own the stream. */ }
  }
  if (!response.ok) {
    const diagnostic = await readApiDiagnostic(response, 'gateway.responses', { secrets: options.secrets, signal: options.signal ?? undefined })
    report('http', diagnostic)
    const headers = new Headers(response.headers)
    headers.delete('content-length')
    headers.delete('content-encoding')
    headers.set('content-type', 'application/json')
    return new Response(JSON.stringify(gatewaySdkErrorBody(diagnostic)), {
      status: response.status, statusText: response.statusText, headers,
    })
  }
  if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream' || !response.body) {
    const diagnostic = await readApiDiagnostic(response, 'gateway.responses', { secrets: options.secrets, signal: options.signal ?? undefined })
    report('incomplete', diagnostic)
    return new Response(new ReadableStream({ start(controller) {
      controller.error(new Error(RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED))
    } }), { status: response.status, statusText: response.statusText, headers: response.headers })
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
      if (errorEvents.has(name) || errorEvents.has(type) || item.error != null ||
          terminal && (nested.error != null || ['failed', 'cancelled', 'canceled'].includes(String(nested.status)))) {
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
            const diagnostic = await readApiDiagnostic(new Response(data, { headers: response.headers }), 'gateway.responses', { secrets: options.secrets })
            diagnostic.httpStatus = response.status
            const rawError = item.error ?? nested.error
            const error = rawError && typeof rawError === 'object' ? rawError as Record<string, unknown> : {}
            if ([item.httpStatus, item.status, item.statusCode, error.status, error.statusCode, error.httpStatus].includes(429)
              || error.code === 'rate_limit_exceeded' || item.code === 'rate_limit_exceeded'
              || error.type === 'rate_limit_error' || item.type === 'rate_limit_error') {
              diagnostic.computeStatus = 429
              diagnostic.retryable ??= true
              const embedded = safeApiDiagnostic({ headers: item.diagnosticHeaders ?? error.headers })
              if (embedded?.headers) diagnostic.headers = { ...diagnostic.headers, ...embedded.headers }
            }
            report('sse', diagnostic)
            failure = new Error(`${diagnostic.computeStatus === 429 ? '429: ' : ''}${gatewayFailureMessage(diagnostic)}`)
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
