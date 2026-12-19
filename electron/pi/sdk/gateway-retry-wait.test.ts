import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { GatewayRetryWait, waitForGatewayRetry } from './gateway-retry-wait'
import { RUNTIME_FAILURE_MESSAGES } from '../../../src/shared/runtime-feedback'

it('keeps a more specific rejection ahead of wait limits and resets terminal copy', () => {
  const retry = new GatewayRetryWait()
  for (const [httpStatus, expected] of [[504, 'MODEL_TIMEOUT_WAIT_EXCEEDED'], [503, 'MODEL_SERVICE_WAIT_EXCEEDED'], [429, 'MODEL_RATE_WAIT_INVALID']] as const) {
    const headers = { 'retry-after': httpStatus === 429 ? '9'.repeat(400) : '301' }
    retry.inspect(new Response(null, { status: httpStatus, headers }))
    assert.equal(retry.inspectDiagnostic({ httpStatus, headers }), false)
    assert.equal(retry.terminalFailure, RUNTIME_FAILURE_MESSAGES[expected])
    retry.reset()
    assert.equal(retry.terminalFailure, undefined)
  }
  assert.equal(retry.inspectDiagnostic({ httpStatus: 502, headers: { 'retry-after': '301' }, body: { error: { status: 429, code: 'GATEWAY_AUTH_RATE_LIMIT_EXCEEDED' } } }), false)
  assert.equal(retry.isRateLimited, false)
  assert.equal(retry.terminalFailure, undefined)
})

function response(headers: Record<string, string> = {}, status = 429): Response {
  return new Response(null, { status, headers })
}

describe('gateway retry wait', () => {
  it('uses seconds and HTTP dates from Retry-After, including zero', () => {
    for (const [header, expected] of [['3', 3000], ['0', 0], ['0.25', 250], ['0.0005', 1]]) {
      const retry = new GatewayRetryWait()
      assert.equal(retry.inspect(response({ 'Retry-After': String(header) }), 0), true)
      assert.equal(retry.schedule(), expected)
    }
    const retry = new GatewayRetryWait()
    retry.inspect(response({ 'Retry-After': new Date(5000).toUTCString() }), 1000)
    assert.equal(retry.schedule(), 4000)
  })

  it('uses Retry-After for retryable 5xx responses', () => {
    for (const status of [500, 502, 503, 504, 524]) {
      const retry = new GatewayRetryWait()
      assert.equal(retry.inspect(response({ 'Retry-After': '15' }, status)), true)
      assert.equal(retry.schedule(), 15000)
      retry.inspect(response({ 'Retry-After': new Date(5000).toUTCString() }, status), 1000)
      assert.equal(retry.schedule(), 4000)
      retry.inspect(response({ 'retry-after-ms': '150' }, status))
      assert.equal(retry.schedule(), 150)
    }
  })

  it('does not use Retry-After from successful or other client-error responses', () => {
    for (const status of [200, 400, 401, 403, 404]) {
      const retry = new GatewayRetryWait()
      retry.inspect(response({ 'Retry-After': '15' }, status))
      assert.equal(retry.schedule(), 2000)
    }
  })

  it('preserves wait limits and explicit retry denial for 5xx', async () => {
    const retry = new GatewayRetryWait()
    assert.equal(retry.inspect(response({ 'Retry-After': '301' }, 503)), false)
    await assert.rejects(retry.wait(), /300000/)
    retry.reset()
    assert.equal(retry.inspect(response({ 'Retry-After': '300' }, 500)), true)
    assert.equal(retry.schedule(), 300000)
    retry.reset()
    assert.equal(retry.inspect(response({ 'Retry-After': '15', 'x-should-retry': 'false' }, 503)), false)
    await assert.rejects(retry.wait(), /disabled automatic retry/)
  })

  it('applies the wait ceiling only after classifying a wrapped rejection or cooldown', async () => {
    const retry = new GatewayRetryWait()
    const headers = { 'retry-after': '301' }
    retry.inspect(response(headers, 502))
    assert.equal(retry.inspectDiagnostic({ httpStatus: 502, headers, retryable: false }), false)
    assert.equal(retry.terminalError, undefined)
    await assert.rejects(retry.wait(), /disabled automatic retry/)
    retry.inspect(response(headers, 502))
    assert.equal(retry.inspectDiagnostic({ httpStatus: 502, headers, computeStatus: 429 }), true)
    assert.equal(retry.terminalError, undefined)
    assert.equal(retry.schedule(), 301000)
    retry.reset()
    retry.inspect(response(headers, 502))
    assert.equal(retry.inspectDiagnostic({ httpStatus: 502, headers }), false)
    await assert.rejects(retry.wait(), /300000/)
    retry.inspect(response({ 'retry-after': '9'.repeat(400) }, 502))
    assert.equal(retry.inspectDiagnostic({ httpStatus: 502, computeStatus: 429 }), false)
  })

  it('resets exponential backoff after a successful round', () => {
    const retry = new GatewayRetryWait()
    retry.inspect(response({}, 503))
    assert.equal(retry.schedule(), 2000)
    retry.inspect(response({}, 503))
    assert.equal(retry.schedule(), 4000)
    retry.reset()
    retry.inspect(response({}, 503))
    assert.equal(retry.schedule(), 2000)
  })

  it('supports millisecond hints and falls back for absent or invalid hints', () => {
    for (const header of [undefined, 'invalid', '-2', 'Infinity']) {
      const retry = new GatewayRetryWait()
      retry.inspect(response(header === undefined ? {} : { 'Retry-After': header }))
      assert.equal(retry.schedule(), 2000)
      retry.inspect(response())
      assert.equal(retry.schedule(), 4000)
      retry.inspect(response())
      assert.equal(retry.schedule(), 8000)
      retry.inspect(response())
      assert.equal(retry.schedule(), 16000)
      retry.inspect(response())
      assert.equal(retry.schedule(), 32000)
    }
    const retry = new GatewayRetryWait()
    retry.inspect(response({ 'retry-after-ms': '150', 'Retry-After': '5' }))
    assert.equal(retry.schedule(), 150)
  })

  it('accepts long 429 waits while rejecting invalid numeric delays', async () => {
    const retry = new GatewayRetryWait()
    assert.equal(retry.inspect(response({ 'Retry-After': '600' })), true)
    assert.equal(retry.schedule(), 600000)
    retry.reset()
    assert.equal(retry.terminalError, undefined)
    assert.equal(retry.inspect(response({ 'Retry-After': '300' })), true)
    assert.equal(retry.schedule(), 300000)
    assert.equal(retry.inspect(response({ 'Retry-After': '9'.repeat(400) })), false)
  })

  it('accepts SSE 429 body hints without the ordinary model retry ceiling', () => {
    const retry = new GatewayRetryWait()
    retry.inspectDiagnostic({ httpStatus: 200, computeStatus: 429,
      body: { error: { rateLimit: { retryAfterSeconds: 600 } } } })
    assert.equal(retry.isRateLimited, true)
    assert.equal(retry.schedule(), 600000)
    retry.reset()
    assert.equal(retry.isRateLimited, false)
  })

  it('preserves the outer response hint when a failed SSE frame supplies a competing hint', () => {
    const retry = new GatewayRetryWait()
    retry.inspect(response({ 'Retry-After': '710' }, 200))
    assert.equal(retry.inspectDiagnostic({ httpStatus: 200, computeStatus: 429,
      headers: { 'retry-after-ms': '50' }, body: { error: { retryAfterSeconds: 0.1 } } }), true)
    assert.equal(retry.schedule(), 710000)
  })

  it('accepts a ninety-second server wait without shortening it', () => {
    const retry = new GatewayRetryWait()
    assert.equal(retry.inspect(response({ 'Retry-After': '90' })), true)
    assert.equal(retry.terminalError, undefined)
    assert.equal(retry.schedule(), 90000)
  })

  it('honors an explicit non-retryable response and clears stale header hints', async () => {
    const retry = new GatewayRetryWait()
    assert.equal(retry.inspect(response({ 'x-should-retry': 'false' })), false)
    await assert.rejects(retry.wait(), /disabled automatic retry/)
    retry.reset()
    retry.inspect(response({ 'Retry-After': '10' }))
    retry.schedule()
    retry.inspect(response({}, 200))
    assert.equal(retry.schedule(), 4000)
  })

  it('keeps concurrent sessions independent and consumes a scheduled wait only once', async () => {
    const first = new GatewayRetryWait()
    const second = new GatewayRetryWait()
    first.inspect(response({ 'Retry-After': '0.01' }))
    second.inspect(response({ 'Retry-After': '30' }))
    assert.equal(first.schedule(), 10)
    assert.equal(second.schedule(), 30000)
    await first.wait()
    await first.wait()
    second.reset()
    await second.wait()
    assert.equal(second.schedule(), 2000)
  })

  it('aborts waits immediately, including an already aborted signal', async () => {
    const controller = new AbortController()
    const waiting = waitForGatewayRetry(300000, controller.signal)
    controller.abort()
    await assert.rejects(waiting, { name: 'AbortError' })
    await assert.rejects(waitForGatewayRetry(1, controller.signal), { name: 'AbortError' })
    await waitForGatewayRetry(1)
  })
})
