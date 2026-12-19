import { it } from 'node:test'
import * as assert from 'node:assert/strict'
import { guardGatewayResponse as guardResponse, type GatewayResponseFailure } from './gateway-response'
import { sdkContextOverflow } from './pi-coding-agent-adapter'
import { runtimeFeedback } from '../../errors/runtime-feedback'
import { RUNTIME_FAILURE_MESSAGES } from '../../../src/shared/runtime-feedback'

const headers = { 'content-type': 'text/event-stream', 'x-request-id': 'sep-1', 'x-compute-request-id': 'compute-2',
  'x-upstream-request-id': 'upstream-3', 'x-sep-execution-id': 'execution-4' }

it('uses identical controlled errors for JSON and SSE, including nested retry denial', async () => {
  for (const [error, expected] of [
    [{ status: 413, message: 'maximum context length exceeded' }, 'MODEL_REQUEST_TOO_LARGE'],
    [{ status: 504, message: 'Too many tokens' }, 'MODEL_TIMEOUT'],
    [{ status: 402, message: '余额不足' }, 'MODEL_INSUFFICIENT_FUNDS'],
    [{ status: 429, code: 'GATEWAY_AUTH_RATE_LIMIT_EXCEEDED' }, 'MODEL_AUTH_RATE_LIMITED'],
    [{ status: 429, rule: 'enterprise-concurrency' }, 'MODEL_CONCURRENCY_LIMIT'],
    [{ code: 'context_length_exceeded' }, 'MODEL_CONTEXT_EXCEEDED'],
  ] as const) {
    const data = JSON.stringify({ error: { retryable: true, body: JSON.stringify({ errors: [{ ...error, retryable: false }] }) } })
    for (const sse of [false, true]) {
      const failures: GatewayResponseFailure[] = []
      const frame = `data: ${data}\n\ndata: [DONE]\n\n`
      const guarded = await guardGatewayResponse(sse ? new Response(frame, { headers: { ...headers, 'content-length': String(Buffer.byteLength(frame)) } })
        : new Response(data, { headers: { 'content-type': 'application/json' } }), { onFailure: f => failures.push(f) })
      await assert.rejects(guarded.text(), { message: (expected === 'MODEL_CONCURRENCY_LIMIT' ? '429: ' : '') + RUNTIME_FAILURE_MESSAGES[expected] })
      assert.equal(failures.length, 1)
      assert.equal(failures[0].metadata.reasonCode, expected)
      assert.equal(failures[0].disallowsRetry, true)
    }
  }
})

it('does not treat successful content, unknown JSON or empty responses as retry instructions', async () => {
  for (const input of [new Response(null, { status: 204 }), new Response(null, { status: 205 }),
    new Response('{"error":{"message":"private diagnostic"}}'), new Response('{"message":"maximum context length exceeded"}'),
    new Response('{"success":true,"body":{"error":{"status":429}}}'), new Response('{"choices":[],"request":{"error":{"status":429}}}'),
    new Response('{"code":"OK","message":"maximum context length exceeded"}'), new Response('{"ok":true,"code":"rate_limit_error"}')]) {
    const failures: GatewayResponseFailure[] = []
    const guarded = await guardGatewayResponse(input, { onFailure: f => failures.push(f) })
    await assert.rejects(guarded.text(), { message: RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED })
    assert.equal(failures.length, 1)
    assert.deepEqual(failures[0].metadata, {})
    assert.equal(failures[0].disallowsRetry, true)
  }
})

it('accepts explicit machine errors without relying on message-only evidence', async () => {
  const input = new Response('{"code":"GATEWAY_AUTH_RATE_LIMIT_EXCEEDED","message":"private","retryable":true}')
  const failures: GatewayResponseFailure[] = []
  const guarded = await guardGatewayResponse(input, { onFailure: f => failures.push(f) })
  await assert.rejects(guarded.text(), { message: RUNTIME_FAILURE_MESSAGES.MODEL_AUTH_RATE_LIMITED })
  assert.equal(failures[0].disallowsRetry, true)
})
const text = 'data: {"choices":[{"delta":{"content":"partial text"},"finish_reason":null}]}\n\n'

function guardGatewayResponse(response: Response, options: Omit<Parameters<typeof guardResponse>[1], 'sdkOverflow'>): Promise<Response> {
  return guardResponse(response, { ...options, sdkOverflow: sdkContextOverflow })
}

it('preserves context overflow in a failed SSE frame without a provider error code', async () => {
  const frame = 'event: response.failed\ndata: {"response":{"error":{"message":"Prompt has 9350 tokens, but the configured context size is 8192 tokens"}}}\n\n'
  const failures: GatewayResponseFailure[] = []
  const response = await guardGatewayResponse(new Response(text + frame + 'data: [DONE]\n\n', { headers }), { onFailure: failure => failures.push(failure) })
  const reader = response.body!.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /partial text/)
  await assert.rejects(reader.read(), { message: 'maximum context length exceeded' })
  assert.equal(failures[0].disallowsRetry, false)
})

it('uses Pi overflow evidence inside wrapped errors but not for explicit validation failures', async () => {
  for (const [error, expected, blocked] of [
    [{ message: 'Your request exceeded model token limit: 8192 (requested: 9000)' }, 'maximum context length exceeded', false],
    [{ message: 'Invalid max_output_tokens: token limit exceeded' }, RUNTIME_FAILURE_MESSAGES.MODEL_INVALID_REQUEST, true],
    [{ message: 'Token limit exceeded for max_completion_tokens' }, RUNTIME_FAILURE_MESSAGES.MODEL_INVALID_REQUEST, true],
    [{ param: 'max_tokens', message: 'Too many tokens' }, RUNTIME_FAILURE_MESSAGES.MODEL_INVALID_REQUEST, true],
    [{ code: 'invalid_tool_schema', message: 'Too many tokens' }, RUNTIME_FAILURE_MESSAGES.MODEL_TOOL_SCHEMA_INCOMPATIBLE, true],
    [{ message: 'Rate limit: too many tokens' }, RUNTIME_FAILURE_MESSAGES.MODEL_INVALID_REQUEST, true],
  ] as const) {
    const failures: GatewayResponseFailure[] = []
    const body = { error: { type: 'invalid_request_error', message: 'Rejected', body: JSON.stringify({ error }) } }
    const response = await guardGatewayResponse(new Response(JSON.stringify(body), { status: 422 }), {
      onFailure: failure => failures.push(failure),
    })
    assert.deepEqual(await response.json(), { error: { message: expected } })
    assert.equal(failures[0].disallowsRetry, blocked)
  }
})

it('keeps structured parameter and schema errors ahead of flattened token wording', async () => {
  for (const [error, expected] of [
    [{ param: 'max_tokens', message: 'Too many tokens' }, RUNTIME_FAILURE_MESSAGES.MODEL_INVALID_REQUEST],
    [{ message: 'Too many tokens', body: { error: { param: 'max_completion_tokens' } } }, RUNTIME_FAILURE_MESSAGES.MODEL_INVALID_REQUEST],
    [{ message: 'Too many tokens', body: { error: { code: 'invalid_tool_schema' } } }, RUNTIME_FAILURE_MESSAGES.MODEL_TOOL_SCHEMA_INCOMPATIBLE],
    [{ message: 'Too many tokens', body: { error: { code: 'invalid_response_format_schema' } } }, RUNTIME_FAILURE_MESSAGES.MODEL_OUTPUT_SCHEMA_INVALID],
  ] as const) {
    const failures: GatewayResponseFailure[] = []
    const response = await guardGatewayResponse(new Response(JSON.stringify({ error }), { status: 502 }), {
      onFailure: failure => failures.push(failure),
    })
    assert.deepEqual(await response.json(), { error: { message: expected } })
    assert.equal(failures[0].disallowsRetry, true)
  }
})

it('prevents the SDK from compacting ambiguous token errors or explicit no-retry overflow', async () => {
  for (const [status, error, expected] of [
    [400, { message: 'Too many tokens' }, RUNTIME_FAILURE_MESSAGES.MODEL_INVALID_REQUEST],
    [502, { message: 'Too many tokens' }, RUNTIME_FAILURE_MESSAGES.SERVICE_UNAVAILABLE],
    [400, { code: 'context_length_exceeded', retryable: false }, RUNTIME_FAILURE_MESSAGES.MODEL_CONTEXT_EXCEEDED],
  ] as const) {
    const response = await guardGatewayResponse(new Response(JSON.stringify({ error }), { status }), { onFailure() {} })
    assert.deepEqual(await response.json(), { error: { message: expected } })
  }
})

it('does not infer output parameter rejection from an adjustment suggestion', async () => {
  for (const [message, expected, hint] of [
    ['Temporarily unavailable. Consider lowering max_completion_tokens.', 'SERVICE_UNAVAILABLE', { field: 'max_completion_tokens' }],
    ['Your input exceeds the context window. Try reducing max_completion_tokens.', 'MODEL_CONTEXT_EXCEEDED', {}],
  ] as const) {
    const failures: GatewayResponseFailure[] = []
    const body = { error: { message: 'Upstream failed', body: { error: { message, ...hint } } } }
    const response = await guardGatewayResponse(new Response(JSON.stringify(body), { status: 502 }), {
      onFailure: failure => failures.push(failure),
    })
    const sdk = await response.json()
    assert.equal(runtimeFeedback(new Error(`502 ${JSON.stringify(sdk)}`)).code, expected)
    assert.equal(failures[0].disallowsRetry, false)
  }
})

it('recognizes SSE 429 evidence without changing the outer HTTP success status', async () => {
  const failures: GatewayResponseFailure[] = []
  const response = await guardGatewayResponse(new Response('event: error\ndata: {"httpStatus":429,"message":"Too many requests","diagnosticHeaders":{"retry-after":"600"}}\n\n', { headers }), {
    onFailure: failure => failures.push(failure),
  })
  await assert.rejects(response.text(), /429/)
  assert.equal(failures[0]?.diagnostic.httpStatus, 200)
  assert.equal(failures[0]?.diagnostic.computeStatus, 429)
  assert.equal(failures[0]?.diagnostic.headers?.['retry-after'], '600')
  assert.equal(failures[0]?.diagnostic.retryable, true)
})

it('keeps nested denials ahead of retry defaults and outer retry hints', async () => {
  for (const status of [200, 400, 429, 502]) {
    const failures: GatewayResponseFailure[] = []
    const body = JSON.stringify({ error: { retryable: true, body: JSON.stringify({ errors: [
      { type: 'rate_limit_error', retryable: false, message: 'Too many tokens' },
    ] }) } })
    const response = await guardGatewayResponse(status === 200
      ? new Response(`event: error\ndata: ${body}\n\n`, { headers }) : new Response(body, { status }), {
      onFailure: failure => failures.push(failure),
    })
    if (status === 200) await assert.rejects(response.text(), { message: '429: ' + RUNTIME_FAILURE_MESSAGES.RATE_LIMITED })
    else assert.deepEqual(await response.json(), { error: { message: RUNTIME_FAILURE_MESSAGES.RATE_LIMITED } })
    assert.equal(failures[0].disallowsRetry, true)
    assert.equal(failures[0].diagnostic.retryable, false)
    assert.equal(failures[0].diagnostic.httpStatus, status)
  }
})

it('preserves explicit retry denial in a wrapped SSE rate limit', async () => {
  const failures: GatewayResponseFailure[] = []
  const error = { code: 'UPSTREAM_ERROR', retryable: false, body: JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Too many tokens' } }) }
  const response = await guardGatewayResponse(new Response('event: error\ndata: ' + JSON.stringify({ error }) + '\n\n', { headers }), {
    onFailure: failure => failures.push(failure),
  })
  await assert.rejects(response.text(), { message: '429: ' + RUNTIME_FAILURE_MESSAGES.RATE_LIMITED })
  assert.equal(failures[0].disallowsRetry, true)
  assert.equal(failures[0].diagnostic.httpStatus, 200)
})

it('does not pass rate-limit wording to Pi as a context-overflow signal', async () => {
  for (const [status, error] of [
    [429, { message: 'Too many tokens' }],
    [400, { code: 'rate_limit_exceeded', message: 'Too many tokens' }],
    [502, { code: 'UPSTREAM_ERROR', message: 'Rate limit; Too many tokens', body: { error: { type: 'rate_limit_error' } } }],
  ] as const) {
    const failures: GatewayResponseFailure[] = []
    const response = await guardGatewayResponse(new Response(JSON.stringify({ error }), { status }), {
      onFailure: failure => failures.push(failure),
    })
    assert.deepEqual(await response.json(), { error: { message: RUNTIME_FAILURE_MESSAGES.RATE_LIMITED } })
    assert.equal(response.status, 429)
    assert.equal(failures[0].diagnostic.httpStatus, status)
    assert.equal(failures[0].disallowsRetry, false)
  }
})

for (const event of ['error', 'response.failed', 'response.error', 'data-error', 'nested-response'] as const) {
  for (const ending of ['data: [DONE]\n\n', '']) {
    it(`keeps ${event} failed after ${ending ? 'DONE' : 'EOF'}, retaining text and actual diagnostic IDs`, async () => {
      const failures: GatewayResponseFailure[] = []
      const error = { code: 'UPSTREAM_BUSY', message: 'Capacity exhausted grant-secret', source: 'upstream' }
      const frame = event === 'data-error' ? `data: ${JSON.stringify({ error })}\n\n`
        : event === 'nested-response' ? `event: response.failed\ndata: ${JSON.stringify({ response: { error } })}\n\n`
        : `event: ${event}\ndata: ${JSON.stringify({ error })}\n\n`
      const response = await guardGatewayResponse(new Response(text + frame + ending, { headers }), {
        secrets: ['grant-secret'], onFailure: failure => failures.push(failure),
      })
      const reader = response.body!.getReader()
      assert.match(new TextDecoder().decode((await reader.read()).value), /partial text/)
      await assert.rejects(reader.read(), { message: RUNTIME_FAILURE_MESSAGES.SERVICE_UNAVAILABLE })
      assert.equal(failures.length, 1)
      const diagnostic = failures[0].diagnostic
      assert.equal(failures[0].kind, 'sse')
      assert.equal(diagnostic.code, 'UPSTREAM_BUSY')
      assert.match(diagnostic.message!, /Capacity exhausted/)
      assert.equal(diagnostic.httpStatus, 200)
      assert.equal(diagnostic.sepRequestId, 'sep-1')
      assert.equal(diagnostic.computeRequestId, 'compute-2')
      assert.equal(diagnostic.upstreamRequestId, 'upstream-3')
      assert.equal(diagnostic.executionId, 'execution-4')
      assert.doesNotMatch(JSON.stringify(failures), /grant-secret/)
    })
  }
}

it('detects EOF without inventing an upstream cause and keeps prior text', async () => {
  const failures: GatewayResponseFailure[] = []
  const response = await guardGatewayResponse(new Response(text, { headers }), { onFailure: failure => failures.push(failure) })
  const reader = response.body!.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /partial text/)
  await assert.rejects(reader.read(), { message: RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED })
  assert.equal(failures[0].kind, 'incomplete')
  assert.equal(failures[0].diagnostic.source, undefined)
  assert.equal(failures[0].diagnostic.code, undefined)
  assert.equal(failures[0].diagnostic.upstreamRequestId, 'upstream-3')
})

it('does not treat a finish_reason followed by EOF without DONE as a complete transport', async () => {
  const failures: GatewayResponseFailure[] = []
  const response = await guardGatewayResponse(new Response(text + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n', { headers }), {
    onFailure: failure => failures.push(failure),
  })
  const reader = response.body!.getReader()
  await reader.read()
  await reader.read()
  await assert.rejects(reader.read(), { message: RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED })
  assert.equal(failures[0].kind, 'incomplete')
})

it('parses fragmented UTF-8 and CRLF/multiline SSE with a successful DONE', async () => {
  const failures: GatewayResponseFailure[] = []
  const bytes = Buffer.from('data: {"choices":\r\ndata: [{"delta":{"content":"你好"}}]}\r\n\r\ndata: [DONE]\r\n\r\n')
  let index = 0
  const response = await guardGatewayResponse(new Response(new ReadableStream<Uint8Array>({
    pull(controller) { if (index < bytes.length) controller.enqueue(bytes.subarray(index, ++index)); else controller.close() },
  }), { headers }), { onFailure: failure => failures.push(failure) })
  assert.match(await response.text(), /你好/)
  assert.deepEqual(failures, [])
})

it('bounds oversized frames and cancellation never waits for a remote cancel acknowledgement', { timeout: 1000 }, async () => {
  let cancelled = false
  const failures: GatewayResponseFailure[] = []
  const response = await guardGatewayResponse(new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Buffer.from('data: ' + 'x'.repeat(1024 * 1024 + 1))) },
    cancel() { cancelled = true; return new Promise(() => {}) },
  }), { headers }), { onFailure: failure => failures.push(failure) })
  await assert.rejects(response.text(), { message: RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED })
  assert.equal(cancelled, true)
  assert.equal(failures[0].kind, 'incomplete')
})

it('aborts a stalled read and suppresses later diagnostics after consumer cancellation', { timeout: 1000 }, async () => {
  const abort = new AbortController()
  const failures: GatewayResponseFailure[] = []
  let cancelled = 0
  const source = () => new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled++ } }), { headers })
  const response = await guardGatewayResponse(source(), { signal: abort.signal, onFailure: failure => failures.push(failure) })
  const read = response.body!.getReader().read()
  abort.abort(new Error('cancelled by user'))
  await assert.rejects(read, /cancelled by user/)
  assert.equal(cancelled, 1)
  const next = await guardGatewayResponse(source(), { onFailure: failure => failures.push(failure) })
  const reader = next.body!.getReader()
  const pending = reader.read()
  await reader.cancel()
  assert.equal((await pending).done, true)
  assert.equal(cancelled, 2)
  assert.deepEqual(failures, [])
})

it('distinguishes upstream authentication from desktop login in controlled HTTP 401 feedback', async () => {
  for (const [body, expected, source] of [
    [{ error: { message: 'Invalid provider key key-secret', source: 'upstream', code: 7001 } }, RUNTIME_FAILURE_MESSAGES.MODEL_PROVIDER_AUTH_FAILED, 'upstream'],
    [{ message: 'Expired desktop token' }, RUNTIME_FAILURE_MESSAGES.AUTH_REQUIRED, undefined],
  ] as const) {
    const failures: GatewayResponseFailure[] = []
    const response = await guardGatewayResponse(new Response(JSON.stringify(body), { status: 401, headers }), {
      secrets: ['key-secret'], onFailure: failure => failures.push(failure),
    })
    assert.equal(response.status, 401)
    assert.deepEqual(await response.json(), { error: { message: expected } })
    assert.equal(failures[0].kind, 'http')
    assert.equal(failures[0].diagnostic.httpStatus, 401)
    assert.equal(failures[0].diagnostic.source, source)
    assert.doesNotMatch(JSON.stringify(failures), /key-secret/)
  }
})

it('retains malformed HTTP and non-SSE 200 bodies as evidence', async () => {
  for (const status of [200, 503]) {
    const failures: GatewayResponseFailure[] = []
    const response = await guardGatewayResponse(new Response('Gateway unavailable', { status }), { onFailure: failure => failures.push(failure) })
    if (status === 200) await assert.rejects(response.text())
    else assert.deepEqual(await response.json(), { error: { message: 'Gateway unavailable' } })
    assert.equal(failures[0].diagnostic.body, 'Gateway unavailable')
    assert.equal(failures[0].diagnostic.httpStatus, status)
  }
})
