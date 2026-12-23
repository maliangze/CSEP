import { it } from 'node:test'
import * as assert from 'node:assert/strict'
import { guardGatewayResponse as guardResponse, type GatewayResponseFailure } from './gateway-response'
import type { ResponsesCallObservation } from './responses-call-id'
import { sdkContextOverflow } from './pi-coding-agent-adapter'
import { runtimeFeedback } from '../../errors/runtime-feedback'
import { RUNTIME_FAILURE_MESSAGES } from '../../../src/shared/runtime-feedback'

const headers = { 'content-type': 'text/event-stream', 'x-request-id': 'sep-1', 'x-compute-request-id': 'compute-2',
  'x-upstream-request-id': 'upstream-3', 'x-sep-execution-id': 'execution-4' }

it('protects the expired-session terminal message while retaining the gateway diagnostic', async () => {
  const message = RUNTIME_FAILURE_MESSAGES.MODEL_SESSION_CONTEXT_EXPIRED
  const error = { message: '会话上下文引用已失效，请开启新会话后重试', source: 'upstream',
    type: 'invalid_request_error', upstream_status: 400, upstream_request_id: 'upstream-3', retryable: true }
  for (const [status, sse] of [[502, false], [400, false], [404, false], [200, false], [200, true]] as const) {
    const failures: GatewayResponseFailure[] = []
    const body = sse ? { response: { error } } : { error }
    const response = await guardGatewayResponse(new Response(sse
      ? 'event: response.failed\ndata: ' + JSON.stringify(body) + '\n\n' : JSON.stringify(body), {
      status, headers: { ...headers, 'content-type': sse ? 'text/event-stream' : 'application/json', 'retry-after': '305' },
    }), { onFailure: failure => failures.push(failure) })
    if (status === 200) await assert.rejects(response.text(), { message })
    else assert.deepEqual(await response.json(), { error: { message } })
    assert.equal(failures.length, 1)
    const failure = failures[0]
    assert.equal(failure.metadata.reasonCode, 'MODEL_SESSION_CONTEXT_EXPIRED')
    assert.equal(failure.disallowsRetry, true)
    assert.equal(failure.diagnostic.retryable, false)
    assert.equal(failure.diagnostic.httpStatus, status)
    assert.match(failure.diagnostic.message!, /会话上下文引用已失效/)
    assert.match(JSON.stringify(failure.diagnostic.body), /upstream-3/)
    assert.equal(failure.diagnostic.headers?.['x-request-id'], 'sep-1')
    assert.equal(failure.diagnostic.headers?.['x-upstream-request-id'], 'upstream-3')
  }
})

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
const text = 'data: {"type":"response.output_text.delta","delta":"partial text"}\n\n'

for (const status of ['completed', 'incomplete']) {
  it(`normalizes response.done with ${status} status and preserves usage without a DONE trailer`, async () => {
    const response = { object: 'response', status, output: [], usage: { input_tokens: 12, output_tokens: 3 } }
    for (const type of ['response.done', 'response.' + status]) {
      for (const body of [{ type, response }, { response }]) {
        const stream = await guardGatewayResponse(new Response(`event: ${type}\ndata: ${JSON.stringify(body)}\n\n`, { headers }),
          { onFailure: () => assert.fail('unexpected failure') })
        const wire = await stream.text()
        assert.deepEqual(JSON.parse(wire.slice(6)), { type: 'response.' + status, response })
      }
    }
  })
}

it('rejects missing, conflicting and duplicate function call IDs without disclosing them', async () => {
  const item = { type: 'function_call', id: 'fc_one', name: 'read', arguments: '{}' }
  const valid = { ...item, call_id: 'private-id' }
  const frame = (type: string, data: object) => 'data: ' + JSON.stringify({ type, ...data }) + '\n\n'
  const added = frame('response.output_item.added', { output_index: 0, item: valid })
  const end = frame('response.completed', { response: { status: 'completed', output: [] } })
  for (const [index, body] of [
    frame('response.output_item.done', { output_index: 0, item }),
    added + frame('response.output_item.done', { output_index: 0, item: { ...item, call_id: 'other' } }),
    added + frame('response.output_item.done', { output_index: 1, item: { ...valid, id: 'fc_two' } }),
  ].entries()) {
    const failures: GatewayResponseFailure[] = []
    const observations: ResponsesCallObservation[] = []
    const stream = await guardGatewayResponse(new Response(body + end, { headers }), {
      onFailure: f => failures.push(f), onCallIdObservation: o => observations.push(o),
    })
    await assert.rejects(stream.text(), (error: Error) => /call_id/.test(error.message) && !error.message.includes('private-id'))
    assert.equal(observations.at(-1)?.callIdState, ['missing', 'conflict', 'duplicate'][index])
    assert.equal(failures.length, 1)
    assert.doesNotMatch(JSON.stringify(failures), /private-id/)
  }
})

it('drops unresolved calls and their argument frames without dropping text or terminal usage', async () => {
  const observations: ResponsesCallObservation[] = []
  const bad = { type: 'function_call', id: 'fc_missing', name: 'read', arguments: '{}' }
  const message = { type: 'message', id: 'msg_one', content: [{ type: 'output_text', text: 'still useful' }] }
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: bad },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: 'discard me' },
    { type: 'response.output_item.added', output_index: 1, item: { ...message, content: [] } },
    { type: 'response.output_text.delta', output_index: 1, delta: 'still useful' },
    { type: 'response.function_call_arguments.done', item_id: bad.id, arguments: 'discard me' },
    { type: 'response.output_item.done', output_index: 0, item: bad },
    { type: 'response.output_item.done', output_index: 1, item: message },
    { type: 'response.completed', response: { status: 'completed', output: [bad, message], usage: { input_tokens: 10 } } },
  ]
  const stream = await guardGatewayResponse(new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''), { headers }),
    { onFailure() { assert.fail() }, onCallIdObservation: o => observations.push(o) })
  const wire = await stream.text()
  assert.doesNotMatch(wire, /fc_missing|function_call|discard me/)
  const frames = wire.trim().split('\n\n').map(frame => JSON.parse(frame.slice(6)))
  assert.deepEqual(frames.slice(0, 3), [events[2], events[3], events[6]])
  assert.deepEqual(frames[3].response, { status: 'completed', output: [message], usage: { input_tokens: 10 } })
  assert.deepEqual(observations.map(o => o.stage), ['added', 'done', 'terminal', 'skipped'])
})

it('reports redacted call_id observations for upstream diagnosis', async () => {
  const observations: ResponsesCallObservation[] = []
  const item = { type: 'function_call', id: 'fc_one', name: 'read', arguments: '{}' }
  const body = [
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item: { ...item, call_id: 'call_one' } },
    { type: 'response.completed', response: { status: 'completed', output: [{ ...item, call_id: 'call_one' }] } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
  const stream = await guardGatewayResponse(new Response(body, { headers }),
    { onFailure() {}, onCallIdObservation: observation => observations.push(observation) })
  await stream.text()
  assert.deepEqual(observations.map(item => item.callIdState), ['missing', 'present', 'present'])
  assert.equal(observations[1].callId, 'call_one')
  assert.equal(observations[1].recovered, true)
})

it('matches late IDs by item identity across sparse parallel output indexes', async () => {
  const first = { type: 'function_call', id: 'fc_first', name: 'read', arguments: '{}' }
  const second = { ...first, id: 'fc_second' }
  const events = [
    { type: 'response.output_item.added', output_index: 3, item: first },
    { type: 'response.output_item.added', output_index: 5, item: second },
    { type: 'response.output_item.done', output_index: 5, item: second },
    { type: 'response.output_item.done', output_index: 3, item: first },
    { type: 'response.completed', response: { status: 'completed', output: [
      { ...second, call_id: 'call_b' }, { ...first, call_id: 'call_a' },
    ] } },
  ]
  const body = events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('')
  const stream = await guardGatewayResponse(new Response(body, { headers }), { onFailure() {} })
  const frames = (await stream.text()).trim().split('\n\n').map(frame => JSON.parse(frame.slice(6)))
  assert.deepEqual(frames.slice(0, 4).map(frame => frame.item.call_id), ['call_a', 'call_b', 'call_b', 'call_a'])
})

it('uses the SSE name for missing delta types and preserves existing data types', async () => {
  const delta = 'event: response.output_text.delta\ndata: {"delta":"hello"}\n\n'
  const end = 'event: generic\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n'
  const stream = await guardGatewayResponse(new Response(delta + end, { headers }), { onFailure() {} })
  const events = (await stream.text()).trim().split('\n\n').map(frame => JSON.parse(frame.slice(6)))
  assert.deepEqual(events[0], { type: 'response.output_text.delta', delta: 'hello' })
  assert.equal(events[1].type, 'response.completed')
})

it('keeps nested response.done failures and late errors visible, including cancellation', async () => {
  const error = { code: 'UPSTREAM_BUSY', message: 'grant-secret', source: 'upstream' }
  const completed = 'data: {"type":"response.done","response":{"status":"completed"}}\n\n'
  for (const frame of [
    'event: response.done\ndata: ' + JSON.stringify({ response: { status: 'failed', error } }),
    'data: ' + JSON.stringify({ type: 'response.done', response: { status: 'completed', error } }),
    'event: response.cancelled\ndata: ' + JSON.stringify({ error }),
    'data: ' + JSON.stringify({ type: 'response.canceled', error }),
    completed + 'event: error\ndata: ' + JSON.stringify({ error }),
  ]) {
    const failures: GatewayResponseFailure[] = []
    const stream = await guardGatewayResponse(new Response(text + frame + '\n\ndata: [DONE]\n\n', { headers }),
      { secrets: ['grant-secret'], onFailure: failure => failures.push(failure) })
    await assert.rejects(stream.text(), { message: RUNTIME_FAILURE_MESSAGES.SERVICE_UNAVAILABLE })
    assert.deepEqual(failures.map(failure => [failure.kind, failure.diagnostic.code]), [['sse', 'UPSTREAM_BUSY']])
    assert.doesNotMatch(JSON.stringify(failures), /grant-secret/)
  }
})

it('rejects duplicate, mismatched and unknown terminal statuses', async () => {
  const end = 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n'
  for (const frame of [end + end, end.replace('"completed"', '"incomplete"'), 'event: response.done\ndata: {"response":{}}\n\n']) {
    const stream = await guardGatewayResponse(new Response(frame, { headers }), { onFailure() {} })
    await assert.rejects(stream.text(), { message: RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED })
  }
})

it('recognizes code-only and status-only Responses rate limits inside HTTP 200 streams', async () => {
  const error = { code: 'rate_limit_exceeded', message: 'Limited' }
  for (const [name, data] of [
    ['response.failed', { response: { status: 'failed', error } }],
    ['response.done', { type: 'response.done', response: { status: 'failed', error } }],
    ['error', error],
    ['error', { status: 429, message: 'Limited' }],
    ['error', { ...error, retryable: false }],
  ] as const) {
    const failures: GatewayResponseFailure[] = []
    const frame = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
    const stream = await guardGatewayResponse(new Response(frame, { headers }), { onFailure: failure => failures.push(failure) })
    await assert.rejects(stream.text(), { message: '429: ' + RUNTIME_FAILURE_MESSAGES.RATE_LIMITED })
    assert.equal(failures.length, 1)
    const { diagnostic } = failures[0]
    assert.equal(diagnostic.httpStatus, 200)
    assert.equal(diagnostic.computeStatus, 429)
    assert.equal(diagnostic.retryable, 'retryable' in data ? data.retryable : true)
  }
})

it('fails a damaged named Responses delta without exposing its data or losing earlier text', async () => {
  for (const data of ['{"delta":"PRIVATE', 'null', '[]', '"PRIVATE"']) {
    const failures: GatewayResponseFailure[] = []
    const frame = 'event: response.output_text.delta\ndata: ' + data + '\n\n'
    const end = 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n'
    const stream = await guardGatewayResponse(new Response(text + frame + end, { headers }), {
      onFailure: failure => failures.push(failure),
    })
    const reader = stream.body!.getReader()
    assert.match(new TextDecoder().decode((await reader.read()).value), /partial text/)
    await assert.rejects(reader.read(), { message: RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED })
    assert.deepEqual(failures.map(failure => failure.kind), ['incomplete'])
    assert.doesNotMatch(JSON.stringify(failures), /PRIVATE/)
  }
})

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

it('parses fragmented UTF-8 and CRLF/multiline SSE with a Responses terminal event', async () => {
  const failures: GatewayResponseFailure[] = []
  const bytes = Buffer.from('data: {"choices":\r\ndata: [{"delta":{"content":"你好"}}]}\r\n\r\ndata: {"type":"response.completed","response":{"status":"completed"}}\r\n\r\n')
  let index = 0
  const response = await guardGatewayResponse(new Response(new ReadableStream<Uint8Array>({
    pull(controller) { if (index < bytes.length) controller.enqueue(bytes.subarray(index, ++index)); else controller.close() },
  }), { headers }), { onFailure: failure => failures.push(failure) })
  assert.match(await response.text(), /你好/)
  assert.deepEqual(failures, [])
})

it('applies the SEP 8 MiB limit per raw UTF-8 frame across split CRLF and whole reads', async () => {
  const max = 8 * 1024 * 1024
  const start = 'event: response.output_text.delta\r\ndata: {"delta":"'
  const end = '"}\r\n\r\n'
  const bytes = max - start.length - end.length
  const content = '中'.repeat(Math.floor(bytes / 3)) + 'x'.repeat(bytes % 3)
  const frame = Buffer.from(start + content + end)
  const terminal = Buffer.from('data: {"type":"response.completed","response":{"status":"completed"}}\n\n')
  assert.equal(frame.length, max)
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < max - 1; offset += 65536) controller.enqueue(frame.subarray(offset, Math.min(offset + 65536, max - 1)))
      controller.enqueue(Buffer.concat([frame.subarray(-1), terminal]))
      controller.close()
    },
  })
  const valid = await guardGatewayResponse(new Response(source, { headers }), { onFailure() {} })
  const first = (await valid.text()).split('\n\n')[0]
  assert.equal(JSON.parse(first.slice(6)).delta, content)
  const oversized = Buffer.from(start + content + 'x' + end)
  const invalid = await guardGatewayResponse(new Response(Buffer.concat([oversized, terminal]), { headers }), { onFailure() {} })
  await assert.rejects(invalid.text(), { message: RUNTIME_FAILURE_MESSAGES.MODEL_RESPONSE_INTERRUPTED })
})

it('bounds oversized frames and cancellation never waits for a remote cancel acknowledgement', { timeout: 5000 }, async () => {
  let cancelled = false
  const failures: GatewayResponseFailure[] = []
  const response = await guardGatewayResponse(new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Buffer.from('data: ' + 'x'.repeat(8 * 1024 * 1024 + 1))) },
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
