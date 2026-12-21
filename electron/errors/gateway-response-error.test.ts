import { it } from 'node:test'
import * as assert from 'node:assert/strict'
import { readApiDiagnostic } from '../common/platform/api-diagnostic'
import { gatewayDisallowsRetry, gatewayFailureMessage, gatewayRetryMetadata, gatewaySdkErrorBody } from './gateway-response-error'
import { runtimeFailureEvent, runtimeFeedback } from './runtime-feedback'
import type { ApiDiagnostic } from '../../src/shared/api-diagnostic'
import { RUNTIME_FAILURE_MESSAGES, formatRuntimeRetryMessage, isRuntimeRetryCode, type RuntimeFailureCode } from '../../src/shared/runtime-feedback'

it('preserves an expired session context as a distinct non-retryable failure', async () => {
  const expected = 'MODEL_SESSION_CONTEXT_EXPIRED'
  const message = '会话上下文已失效，请开启新会话后重试。'
  const original = '会话上下文引用已失效，请开启新会话后重试'
  const error = { message: original, source: 'upstream', type: 'invalid_request_error',
    upstream_request_id: 'upstream-42', upstream_status: 400, retryable: false }
  const diagnostic = await readApiDiagnostic(Response.json({ error }, { status: 502 }))
  assert.equal(diagnostic.httpStatus, 502)
  assert.match(diagnostic.message!, /会话上下文引用已失效/)
  assert.deepEqual(diagnostic.body, { error })
  const cases: ApiDiagnostic[] = [diagnostic,
    { httpStatus: 404, body: { error: { code: 'PREVIOUS_RESPONSE_NOT_FOUND' } } },
    { httpStatus: 502, body: { error: { body: JSON.stringify({ error: { code: 'session_context_expired' } }) } } },
    { httpStatus: 400, message: 'The session context reference has expired.' },
    { httpStatus: 404, message: "Previous response with id 'resp_test' not found." },
  ]
  for (const evidence of cases) {
    assert.equal(gatewayFailureMessage(evidence), message)
    assert.equal(gatewayDisallowsRetry(evidence), true)
    assert.deepEqual(gatewayRetryMetadata(evidence), { reasonCode: expected })
    const publicBody = gatewaySdkErrorBody(evidence)
    assert.deepEqual(publicBody, { error: { message } })
    assert.deepEqual(runtimeFeedback(new Error('502: ' + JSON.stringify(publicBody))), { code: expected, message })
  }
  assert.deepEqual(runtimeFeedback(new Error(message)), { code: expected, message })
  assert.equal(isRuntimeRetryCode(expected), false)
})

it('keeps session expiry distinct from other failures and request echoes', () => {
  const expired = '会话上下文引用已失效，请开启新会话后重试'
  const cases: [NonNullable<ApiDiagnostic['body']>, RuntimeFailureCode][] = [
    [{ type: 'invalid_request_error', message: 'Invalid parameter' }, 'MODEL_INVALID_REQUEST'],
    [{ code: 'context_length_exceeded', message: 'maximum context length exceeded' }, 'MODEL_CONTEXT_EXCEEDED'],
    [{ status: 401, message: expired }, 'MODEL_PROVIDER_AUTH_FAILED'],
    [{ status: 403, message: expired }, 'REQUEST_DENIED'],
    [{ status: 402, message: '余额不足', cause: { message: expired } }, 'MODEL_INSUFFICIENT_FUNDS'],
    [{ status: 413, message: expired }, 'MODEL_REQUEST_TOO_LARGE'],
    [{ status: 504, message: expired }, 'MODEL_TIMEOUT'],
    [{ status: 429, message: expired }, 'RATE_LIMITED'],
    [{ code: 'session_context_expired', cause: { code: 'context_length_exceeded' } }, 'MODEL_INVALID_REQUEST'],
    [{ message: 'Rejected', request: { code: 'session_context_expired', message: expired }, input: expired }, 'SERVICE_UNAVAILABLE'],
    [{ message: 'Invalid input: ' + expired }, 'SERVICE_UNAVAILABLE'],
  ]
  for (const [error, expected] of cases) {
    const diagnostic = { httpStatus: 502, body: { error } }
    assert.equal(gatewayFailureMessage(diagnostic), RUNTIME_FAILURE_MESSAGES[expected])
    assert.notEqual(gatewayRetryMetadata(diagnostic).reasonCode, 'MODEL_SESSION_CONTEXT_EXPIRED')
  }
})

it('keeps explicit rejection evidence across proxy, array and serialized envelopes', () => {
  for (const [error, expected] of [
    [{ status: 429, code: 'GATEWAY_AUTH_RATE_LIMIT_EXCEEDED' }, 'MODEL_AUTH_RATE_LIMITED'],
    [{ status: 402, message: 'Insufficient balance' }, 'MODEL_INSUFFICIENT_FUNDS'],
    [{ statusCode: '402', message: '额度不足' }, 'MODEL_QUOTA_EXCEEDED'],
    [{ status: 402 }, 'MODEL_PAYMENT_REQUIRED'],
    [{ status: 413, message: 'maximum context length exceeded' }, 'MODEL_REQUEST_TOO_LARGE'],
    [{ status: 504, message: 'maximum context length exceeded', retryable: false }, 'MODEL_TIMEOUT'],
    [{ status: 400, code: 'unsupported_parameter' }, 'MODEL_UNSUPPORTED_PARAMETER'],
  ] as const) {
    const body = { error: { body: JSON.stringify({ errors: [{ cause: error }] }) } }
    const diagnostic = { httpStatus: 502, body }
    assert.equal(gatewayFailureMessage(diagnostic), RUNTIME_FAILURE_MESSAGES[expected])
    assert.equal(gatewayDisallowsRetry(diagnostic), true)
    assert.deepEqual(gatewayRetryMetadata(diagnostic), { reasonCode: expected })
    assert.equal(runtimeFeedback(new Error('502 ' + JSON.stringify(body))).code, expected)
  }
  assert.equal(gatewayDisallowsRetry({ httpStatus: 502, body: { message: 'Quota exhausted', request: { status: 402 } } }), false)
  const echo = JSON.stringify({ request: { message: 'Invalid tool schema', code: 'PAYMENT_REQUIRED' } })
  assert.equal(gatewayDisallowsRetry({ httpStatus: 502, message: echo }), false)
  assert.equal(gatewayFailureMessage({ httpStatus: 502, message: echo }), RUNTIME_FAILURE_MESSAGES.SERVICE_UNAVAILABLE)
})

it('classifies serialized error fields without matching echoed request content', async () => {
  for (const [status, message, fallback, actual] of [
    [429, '余额不足', 'RATE_LIMITED', 'MODEL_INSUFFICIENT_FUNDS'],
    [429, 'too many concurrent', 'RATE_LIMITED', 'MODEL_CONCURRENCY_LIMIT'],
    [502, 'Invalid tool schema', 'SERVICE_UNAVAILABLE', 'MODEL_TOOL_SCHEMA_INCOMPATIBLE'],
  ] as const) {
    const echo = { request: { message, retryable: false }, input: message, parameters: { message }, messages: [{ content: message }] }
    for (const body of [echo, JSON.stringify(echo), JSON.stringify({ body: echo })]) {
      const diagnostic = await readApiDiagnostic(Response.json({ message: 'Upstream error', body }, { status }))
      assert.equal(gatewayRetryMetadata(diagnostic).reasonCode, fallback)
      assert.equal(gatewayDisallowsRetry(diagnostic), false)
      assert.ok(!gatewaySdkErrorBody(diagnostic).error.message.includes(message))
    }
    const body = JSON.stringify({ ...echo, error: { message } })
    const diagnostic = await readApiDiagnostic(Response.json({ message: 'Upstream error', body }, { status }))
    assert.equal(gatewayRetryMetadata(diagnostic).reasonCode, actual)
  }
})

it('never borrows counts from another rule, scope or partial observation', () => {
  const rule = 'member-concurrency'
  const observations: Record<string, string | number>[] = [{ rule: 'enterprise-concurrency', count: 9, limit: 9 }, { rule, limit: 4 },
    { rule, dimension: 'enterprise', count: 4, limit: 4 }, { rule, count: 3, limit: 4 }, { count: 9, limit: 9 }]
  for (const rateLimit of observations) {
    const metadata = gatewayRetryMetadata({ httpStatus: 429, body: { error: { rule, count: 4, rateLimit } } })
    assert.deepEqual(metadata.retryInfo, { rule, dimension: 'member' })
    assert.equal(formatRuntimeRetryMessage({ ...metadata, delayMs: 710000 }), '当前成员的模型请求并发已满，预计 11 分 50 秒后自动重试')
  }
  const metadata = gatewayRetryMetadata({ httpStatus: 429, body: { error: { rule, rateLimit: { rule, count: 4, limit: 4 } } } })
  assert.equal(formatRuntimeRetryMessage({ ...metadata, delayMs: 710000 }), '当前成员的模型请求并发已满（4/4），预计 11 分 50 秒后自动重试')
  const conflict = gatewayRetryMetadata({ httpStatus: 429, body: { error: { rule, count: 4, limit: 4, rateLimit: { rule, count: 9, limit: 9 } } } })
  assert.deepEqual(conflict.retryInfo, { rule, dimension: 'member' })
})

it('distinguishes explicit input overflow wording from request validation and rate limiting', () => {
  for (const message of ["Requested token count exceeds the model's maximum context length of 8192 tokens.",
    'Your input exceeds the context window of this model. Please adjust your input and try again.',
    "Input length (265330) exceeds model's maximum context length (262144)."]) {
    for (const httpStatus of [400, 422, 502]) {
      const diagnostic = { httpStatus, body: { error: { message } } }
      assert.equal(gatewayFailureMessage(diagnostic), RUNTIME_FAILURE_MESSAGES.MODEL_CONTEXT_EXCEEDED)
      assert.equal(gatewayDisallowsRetry(diagnostic), false)
      assert.equal(gatewaySdkErrorBody(diagnostic).error.message, 'maximum context length exceeded')
    }
    assert.equal(gatewayFailureMessage({ httpStatus: 429, message }), RUNTIME_FAILURE_MESSAGES.RATE_LIMITED)
  }
  const invalid = { httpStatus: 400, message: 'Invalid max_output_tokens: token limit exceeded' }
  assert.equal(gatewayDisallowsRetry(invalid), true)
  assert.equal(gatewayFailureMessage(invalid), RUNTIME_FAILURE_MESSAGES.MODEL_INVALID_REQUEST)
})

for (const status of [400, 422, 502, 503]) {
  for (const serialized of [false, true]) it(`rejects wrapped request errors without retry: ${status}, serialized=${serialized}`, async () => {
    const error = { type: 'invalid_request_error', message: 'Invalid JSON schema: regex lookaround is not supported.' }
    const nested = { error }
    const diagnostic = await readApiDiagnostic(new Response(JSON.stringify({ error: { code: 'UPSTREAM_ERROR',
      message: 'Upstream failed', body: serialized ? JSON.stringify(nested) : nested } }), { status }))
    assert.equal(gatewayDisallowsRetry(diagnostic), true)
  })
}

it('classifies tool validation before the SDK flattens it without passing through the provider text', () => {
  const reason = 'Invalid schema for function query_scheduled_tasks: schema must have type object.'
  const diagnostic = { httpStatus: 503, message: `${reason} https://private.example token=private-secret` }
  const message = gatewayFailureMessage(diagnostic)
  assert.equal(message, RUNTIME_FAILURE_MESSAGES.MODEL_TOOL_SCHEMA_INCOMPATIBLE)
  assert.equal(gatewaySdkErrorBody(diagnostic).error.message, message)
  assert.deepEqual(runtimeFeedback(new Error(`503 ${JSON.stringify({ message })}`)), {
    code: 'MODEL_TOOL_SCHEMA_INCOMPATIBLE', message: RUNTIME_FAILURE_MESSAGES.MODEL_TOOL_SCHEMA_INCOMPATIBLE,
  })

  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  const notice = runtimeFailureEvent({ taskId: 'task', runId: 'run', subscriptionId: 'employee', owner }, new Error(message))
  assert.deepEqual(notice.data, { owner, code: 'MODEL_TOOL_SCHEMA_INCOMPATIBLE' })
})

for (const [error, code] of [
  [{ code: 'unsupported_parameter', message: 'Provider rejected an option' }, 'MODEL_UNSUPPORTED_PARAMETER'],
  [{ code: 'invalid_json_schema', param: 'response_format.json_schema', message: 'Invalid schema' }, 'MODEL_OUTPUT_SCHEMA_INVALID'],
  [{ code: 'invalid_json_schema', message: 'Invalid schema for response_format' }, 'MODEL_OUTPUT_SCHEMA_INVALID'],
  [{ code: 'invalid_json_schema', message: 'Invalid schema' }, 'MODEL_INVALID_REQUEST'],
  [{ code: 'invalid_json_schema', param: 'tools[0].function.parameters', message: 'Invalid schema' }, 'MODEL_TOOL_SCHEMA_INCOMPATIBLE'],
] as const) it('keeps ' + code + ' through a wrapped gateway failure', async () => {
  const body = { error: { code: 'UPSTREAM_ERROR', message: 'Opaque wrapper', body: JSON.stringify({ error }) } }
  const diagnostic = await readApiDiagnostic(new Response(JSON.stringify(body), { status: 503 }))
  const { error: sdk } = gatewaySdkErrorBody(diagnostic)
  assert.equal(gatewayDisallowsRetry(diagnostic), true)
  assert.equal(gatewayFailureMessage(diagnostic), RUNTIME_FAILURE_MESSAGES[code])
  assert.equal(runtimeFeedback(new Error('503 ' + JSON.stringify(sdk))).code, code)
})

it('recognizes schema validation failures and retains transient error retries', () => {
  for (const message of ['JSON Schema validation failed', 'invalid_json_schema', 'Invalid schema for function']) {
    assert.equal(gatewayDisallowsRetry({ httpStatus: 502, message }), true)
  }
  for (const httpStatus of [408, 429, 502, 503, 504]) {
    assert.equal(gatewayDisallowsRetry({ httpStatus, message: 'Temporarily unavailable' }), false)
  }
})

it('distinguishes nested gateway limits from unrelated text, request echoes and permission failures', () => {
  const nested = { httpStatus: 400, body: { error: { status: 429, message: 'Quota exhausted' } } }
  assert.equal(gatewayFailureMessage(nested), RUNTIME_FAILURE_MESSAGES.MODEL_QUOTA_EXCEEDED)
  assert.equal(gatewayDisallowsRetry(nested), true)
  assert.equal(gatewayDisallowsRetry({ httpStatus: 502, body: { message: 'Quota exhausted', request: { retryable: false } } }), false)
  assert.equal(gatewayDisallowsRetry({ httpStatus: 429, body: { error: { headers: { 'X-Should-Retry': 'false' } } } }), true)
  assert.equal(gatewayFailureMessage({ ...nested, httpStatus: 403 }), RUNTIME_FAILURE_MESSAGES.REQUEST_DENIED)
  assert.equal(gatewaySdkErrorBody({ httpStatus: 413, message: 'Too many tokens' }).error.message, RUNTIME_FAILURE_MESSAGES.MODEL_REQUEST_TOO_LARGE)
  assert.equal(gatewaySdkErrorBody({ httpStatus: 504, message: 'Too many tokens' }).error.message, RUNTIME_FAILURE_MESSAGES.MODEL_TIMEOUT)
})

it('preserves context overflow reasons for SDK compaction recovery', () => {
  const diagnostic = { httpStatus: 400, code: 'context_length_exceeded', message: 'maximum context length exceeded' }
  assert.equal(gatewayDisallowsRetry(diagnostic), false)
  assert.equal(gatewaySdkErrorBody(diagnostic).error.message, diagnostic.message)
  const wrapped = { httpStatus: 502, body: { error: { code: 'context_length_exceeded', message: 'Provider has no room' } } }
  assert.equal(gatewayDisallowsRetry(wrapped), false)
  const sdk = gatewaySdkErrorBody(wrapped).error
  assert.equal(sdk.message, diagnostic.message)
  assert.equal(runtimeFeedback(new Error('502 ' + JSON.stringify(sdk))).code, 'MODEL_CONTEXT_EXCEEDED')
  assert.equal(gatewayFailureMessage(wrapped), RUNTIME_FAILURE_MESSAGES.MODEL_CONTEXT_EXCEEDED)
})

it('keeps rate limits and structured validation ahead of broad token wording', () => {
  for (const diagnostic of [
    { httpStatus: 429, message: 'Too many tokens' },
    { httpStatus: 400, code: 'rate_limit_exceeded', message: 'Too many tokens' },
    { httpStatus: 502, code: 'UPSTREAM_ERROR', message: 'Rate limit; Too many tokens', body: { error: { type: 'rate_limit_error' } } },
  ]) {
    assert.equal(gatewayFailureMessage(diagnostic), RUNTIME_FAILURE_MESSAGES.RATE_LIMITED)
    assert.equal(gatewayDisallowsRetry(diagnostic), false)
    assert.notEqual(gatewaySdkErrorBody(diagnostic).error.message, 'maximum context length exceeded')
  }
  for (const diagnostic of [
    { httpStatus: 400, param: 'max_tokens', message: 'Too many tokens' },
    { httpStatus: 400, code: 'invalid_tool_schema', message: 'Prompt is too long for the field description' },
  ]) {
    assert.notEqual(gatewayFailureMessage(diagnostic), RUNTIME_FAILURE_MESSAGES.MODEL_CONTEXT_EXCEEDED)
    assert.equal(gatewayDisallowsRetry(diagnostic), true)
  }
})

it('classifies platform member admission and retains safe concurrency details', () => {
  const diagnostic = { httpStatus: 429, code: 'PLATFORM_ADMISSION_REJECTED', body: { error: {
    code: 'PLATFORM_ADMISSION_REJECTED', rule: 'member-concurrency', count: 4, limit: 4, dimension: 'member',
    rateLimit: { rule: 'member-concurrency', count: 4, limit: 4 },
  } } }
  assert.equal(gatewayFailureMessage(diagnostic), RUNTIME_FAILURE_MESSAGES.MODEL_CONCURRENCY_LIMIT)
  assert.equal(gatewayDisallowsRetry(diagnostic), false)
  assert.deepEqual(gatewayRetryMetadata(diagnostic), {
    reasonCode: 'MODEL_CONCURRENCY_LIMIT', retryInfo: { rule: 'member-concurrency', dimension: 'member', count: 4, limit: 4 },
  })
  assert.equal(gatewayFailureMessage({ httpStatus: 429, code: 'PLATFORM_ADMISSION_REJECTED', body: { error: { rule: 'unknown-rule', count: 4, limit: 4 } } }), RUNTIME_FAILURE_MESSAGES.RATE_LIMITED)
  assert.equal(gatewayFailureMessage({ httpStatus: 429, body: { error: { rateLimit: { rule: 'provider-rate' } } } }), RUNTIME_FAILURE_MESSAGES.RATE_LIMITED)
  assert.deepEqual(gatewayRetryMetadata({ httpStatus: 429, body: { error: { rateLimit: { rule: 'enterprise-concurrency', count: '4', limit: -2 } } } }), {
    reasonCode: 'MODEL_CONCURRENCY_LIMIT', retryInfo: { rule: 'enterprise-concurrency', dimension: 'enterprise' },
  })
  assert.equal(gatewaySdkErrorBody({ httpStatus: 400, headers: { 'X-Compute-Status': '413' }, message: 'Too many tokens' }).error.message, RUNTIME_FAILURE_MESSAGES.MODEL_REQUEST_TOO_LARGE)
})
