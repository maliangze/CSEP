import { endResponse, writeResponseDelta } from '../../../scripts/responses-test-fixture'
import { createServer, type ServerResponse } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import * as assert from 'node:assert/strict'
import { PiCodingAgentAdapter } from './pi-coding-agent-adapter'
import type { PiAgentEvent } from './pi-agent-runtime'
import { setLogSink } from '../../common/logger'
import { sanitizeRuntimeErrorEvent } from '../../errors/runtime-feedback'
import { applyRuntimeEvent } from '../../../src/shared/work-activity'

function success(response: ServerResponse, toolPath?: string): void {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  writeResponseDelta(response, toolPath ? { tool_calls: [{ index: 0, id: 'read-recovery', function: { name: 'read', arguments: JSON.stringify({ path: toolPath }) } }] } : { content: 'ok' }, toolPath ? 'tool_calls' : 'stop')
  endResponse(response, 20, 2)
}

for (const scenario of [500, 502, 503, 504, 524, 'server-15-seconds', 'backoff-reset'] as const) {
  it(`real gateway: server wait and recovery (${scenario})`, { timeout: 30000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-gateway-server-wait-'))
    const toolPath = join(root, 'retained.txt')
    await writeFile(toolPath, 'successful tool result')
    const requests: number[] = []
    const retries: Array<{ delayMs: number; attempt: number }> = []
    const restoreLog = setLogSink(() => {})
    const server = createServer((request, response) => {
      request.resume()
      request.on('end', () => {
        requests.push(Date.now())
        const count = requests.length
        if (count === 1 || (scenario === 'backoff-reset' && count === 3)) {
          response.writeHead(typeof scenario === 'number' ? scenario : 503, {
            'Content-Type': 'application/json',
            ...(scenario !== 'backoff-reset' ? { 'Retry-After': scenario === 'server-15-seconds' ? '15' : '0.05' } : {}),
          })
          response.end(JSON.stringify({ error: { message: 'Service unavailable' } }))
          return
        }
        success(response, scenario === 'backoff-reset' && count === 2 ? toolPath : undefined)
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const session = await new PiCodingAgentAdapter().createSession({
      runId: 'run-a', modelId: 'model-a', gatewayUrl: `http://127.0.0.1:${address.port}/v1`,
      workspaceDir: root, agentDir: join(root, 'agent'), sessionDir: join(root, 'sessions'),
      getAccessToken: async () => 'test-token', authorizeTool: async () => true,
      disableTools: scenario !== 'backoff-reset', mcpServers: [],
    })
    session.subscribe(event => {
      if (event.type === 'auto_retry_start') retries.push(event.data as { delayMs: number; attempt: number })
    })
    try {
      await session.prompt('Read the file and finish.')
      const reset = scenario === 'backoff-reset'
      const expectedDelay = reset ? 2000 : scenario === 'server-15-seconds' ? 15000 : 50
      assert.equal(requests.length, reset ? 4 : 2)
      assert.deepEqual(retries.map(event => event.delayMs), reset ? [2000, 2000] : [expectedDelay])
      assert.deepEqual(retries.map(event => event.attempt), reset ? [1, 1] : [1])
      assert.ok(requests[1]! - requests[0]! >= expectedDelay)
      if (reset) assert.ok(requests[3]! - requests[2]! >= 2000)
    } finally {
      await session.dispose()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
      restoreLog()
    }
  })
}

const recoverScenarios = ['recover', 'body-hint', 'sse-rate-limit', 'sse-rate-limit-code', 'token-rotation', 'nested-hint']
const cancelScenarios = ['cancel', 'long-wait-cancel', 'member-admission']
for (const scenario of ['recover', 'body-hint', 'sse-rate-limit', 'sse-rate-limit-code', 'token-rotation', 'cancel', 'long-wait-cancel', 'non-retryable', 'beyond-five', 'next-turn', 'nested-hint', 'member-admission'] as const) {
  it(`real gateway: ${scenario}`, { timeout: 10000 }, async () => {
    const recoversOnRetry = ['recover', 'body-hint', 'sse-rate-limit', 'sse-rate-limit-code', 'token-rotation'].includes(scenario)
    const root = await mkdtemp(join(tmpdir(), 'sep-gateway-retry-'))
    const requests: Array<{ time: number; payload: Record<string, unknown>; authorization: string | undefined }> = []
    let token = 'test-token'
    let tokenRotation: ReturnType<typeof setTimeout> | undefined
    const events: PiAgentEvent[] = []
    const restoreLog = setLogSink(() => {})
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', chunk => { body += String(chunk) })
      request.on('end', () => {
        requests.push({ time: Date.now(), payload: JSON.parse(body) as Record<string, unknown>, authorization: request.headers.authorization })
        const count = requests.length
        if ((recoverScenarios.includes(scenario) && count === 2) || (scenario === 'next-turn' && count >= 2)
          || scenario === 'beyond-five' && count === 8) {
          success(response)
          return
        }
        if (scenario === 'sse-rate-limit') {
          response.writeHead(200, { 'Content-Type': 'text/event-stream' })
          response.end('event: error\ndata: {"httpStatus":429,"message":"Too many requests","retryAfterSeconds":0.05}\n\n')
          return
        }
        if (scenario === 'nested-hint') {
          response.writeHead(502, { 'Content-Type': 'application/json' })
          response.end(JSON.stringify({ error: { message: 'Too many tokens', response: JSON.stringify({ cause: { status: 429, headers: { 'Retry-After-Ms': '80', 'Retry-After': '8' } } }) } }))
          return
        }
        if (scenario === 'member-admission') {
          response.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '710' })
          response.end(JSON.stringify({ error: { code: 'PLATFORM_ADMISSION_REJECTED', rule: 'member-concurrency', count: 4, limit: 4, message: 'private reason', rateLimit: { retryAfterSeconds: 1 } } }))
          return
        }
        if (scenario === 'sse-rate-limit-code') {
          response.writeHead(200, { 'Content-Type': 'text/event-stream' })
          response.end('event: response.failed\ndata: {"response":{"status":"failed","error":{"code":"rate_limit_exceeded","message":"Too many requests"}}}\n\n')
          return
        }
        response.writeHead(429, {
          'Content-Type': 'application/json',
          ...(scenario === 'body-hint' ? {} : { 'Retry-After': scenario === 'cancel' ? '90' : scenario === 'long-wait-cancel' ? '600' : scenario === 'token-rotation' ? '0.3' : '0.05' }),
          ...(scenario === 'non-retryable' ? { 'x-should-retry': 'false' } : {}),
        })
        response.end(JSON.stringify({ error: { message: 'Too many requests', type: 'rate_limit_error', rateLimit: { retryAfterSeconds: 0.05 } } }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const session = await new PiCodingAgentAdapter().createSession({
      runId: 'run-a', modelId: 'model-a', gatewayUrl: `http://127.0.0.1:${address.port}/v1`,
      workspaceDir: root, agentDir: join(root, 'agent'), sessionDir: join(root, 'sessions'),
      getAccessToken: async () => token, authorizeTool: async () => false,
      disableTools: true, mcpServers: [],
    })
    let cancellation: ReturnType<typeof setTimeout> | undefined
    session.subscribe(event => {
      events.push(event)
      if (cancelScenarios.includes(scenario) && event.type === 'auto_retry_start') {
        cancellation = setTimeout(() => { void session.abort() }, 20)
      }
      if (scenario === 'token-rotation' && event.type === 'auto_retry_start') {
        tokenRotation = setTimeout(() => { token = 'rotated-token' }, 100)
      }
    })
    try {
      const started = Date.now()
      await session.prompt('Hello')
      if (scenario === 'next-turn') await session.prompt('Try again')
      assert.ok(Date.now() - started < 5000, 'must not add a second 2/4/8-second wait')
      const expected = recoverScenarios.includes(scenario) ? 2 : scenario === 'beyond-five' ? 8 : scenario === 'next-turn' ? 3 : 1
      assert.equal(requests.length, expected)
      for (const { payload } of requests) {
        assert.equal('max_tokens' in payload, false)
        assert.equal('max_completion_tokens' in payload, false)
        assert.equal('stream_options' in payload || 'max_output_tokens' in payload, false)
      }
      const retries = events.filter(event => event.type === 'auto_retry_start')
      assert.equal(retries.length, scenario === 'beyond-five' ? 7 : [...recoverScenarios, ...cancelScenarios, 'next-turn'].includes(scenario) ? 1 : 0)
      if (scenario === 'nested-hint') {
        assert.partialDeepStrictEqual(retries[0]?.data, { delayMs: 80, rateLimited: true, reasonCode: 'RATE_LIMITED' })
        assert.ok(requests[1]!.time - requests[0]!.time >= 80)
      }
      if (scenario === 'member-admission') {
        const event = sanitizeRuntimeErrorEvent({ taskId: 'task', runId: 'run-a', subscriptionId: 'employee', sequence: 1, occurredAt: 1,
          type: 'auto_retry_start', data: retries[0]?.data })
        assert.partialDeepStrictEqual(event.data, { delayMs: 710000, reasonCode: 'MODEL_CONCURRENCY_LIMIT', retryInfo: { rule: 'member-concurrency', dimension: 'member', count: 4, limit: 4 } })
        assert.doesNotMatch(JSON.stringify(event), /private/)
        const activity = applyRuntimeEvent([], event)[0]
        assert.equal(activity?.state, 'waiting-retry')
        assert.equal(activity?.text, '当前成员的模型请求并发已满（4/4），预计 11 分 50 秒后自动重试')
      }
      if (scenario === 'token-rotation') {
        assert.equal(requests[0]!.authorization, 'Bearer test-token')
        assert.equal(requests[1]!.authorization, 'Bearer rotated-token')
        assert.ok(requests[1]!.time - requests[0]!.time >= 300)
        assert.equal(events.filter(event => event.type === 'agent_end').at(-1)?.failure, undefined)
      }
      if ((recoversOnRetry && scenario !== 'token-rotation') || scenario === 'next-turn') {
        const expectedDelay = scenario === 'sse-rate-limit-code' ? 2000 : 50
        assert.ok(requests[1]!.time - requests[0]!.time >= expectedDelay)
        assert.equal((retries[0]!.data as { delayMs: number }).delayMs, expectedDelay)
        const endings = events.filter(event => event.type === 'agent_end')
        assert.equal(endings.at(-1)?.failure, undefined)
        const finalMessage = events.filter(event => event.type === 'message_end').at(-1)?.data as { message: { usage: { input: number; output: number } } }
        assert.equal(finalMessage.message.usage.input, 20)
        assert.equal(finalMessage.message.usage.output, 2)
      }
      if (scenario === 'long-wait-cancel') {
        assert.equal((retries[0]!.data as { delayMs: number }).delayMs, 600000)
      }
      if (scenario === 'cancel') {
        assert.equal((retries[0]!.data as { delayMs: number }).delayMs, 90000)
      }
    } finally {
      clearTimeout(cancellation)
      clearTimeout(tokenRotation)
      await session.dispose()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
      restoreLog()
    }
  })
}
