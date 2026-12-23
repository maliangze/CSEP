import { endResponse, fixtureTranscript, writeResponseDelta } from '../../../scripts/responses-test-fixture'
import { afterEach, describe, it, type TestContext } from 'node:test'
import * as assert from 'node:assert/strict'
import { createServer, type ServerResponse } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { PiCodingAgentAdapter, sessionContextUsage } from './pi-coding-agent-adapter'
import type { PiAgentSession, PiAgentSessionConfig } from './pi-agent-runtime'
import { advanceModelRequestProgress, type ModelRequestKind, type ModelRequestProgress } from '../../domain/model-request-progress'
import { setLogLevel, setLogSink, type LogRecord } from '../../common/logger'
import type { ModelTraceEntry } from '../../domain/model-trace'
import { redactModelTraceText } from '../../common/redact'
import { AppError } from '../../errors/app-error'
import { runtimeFeedback } from '../../errors/runtime-feedback'
import { RUNTIME_FAILURE_MESSAGES } from '../../../src/shared/runtime-feedback'
import { MediaStore } from '../../data/media-store'
import { MOCK_MEDIA_CAPABILITIES, MockMediaGateway } from '../../data/mock-media-gateway'
import { MediaService } from '../../service/media-service'
import { IMAGE_MISSING_TARGET_MESSAGE } from '../../../src/shared/media-failure'
import type { MediaToolName } from '../../domain/media-tools'
import type { VideoToolName } from '../../domain/video-tools'

import { translatePiNativeSystemPrompt } from './pi-native-system-prompt'
import type { ContextUsage } from '../../../src/shared/context-usage'

let restoreLog: (() => void) | undefined
afterEach(() => { restoreLog?.(); restoreLog = undefined; setLogLevel('debug') })

interface RequestBody {
  messages: Array<{ role: string; content: string }>
  tools?: Array<{ function: { name: string; description?: string; parameters: { properties: Record<string, { properties: Record<string, unknown> }> } } }>
  max_tokens?: number
  max_completion_tokens?: number
}

const gatewayRequestSchema = z.object({ model: z.string(), input: z.array(z.object({}).passthrough()), stream: z.literal(true), store: z.literal(false),
  temperature: z.number().optional(), tools: z.array(z.object({ type: z.literal('function'), name: z.string(), parameters: z.object({}).passthrough() }).passthrough()).optional() }).strict()

function answer(response: ServerResponse, text: string, promptTokens = 10): void {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  chunk(response, { role: 'assistant', content: text })
  chunk(response, {}, 'stop')
  endResponse(response, promptTokens, 1)
}

const chunk = writeResponseDelta

function callMediaTool(response: ServerResponse, id: string, name: MediaToolName | VideoToolName, input: unknown): void {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  chunk(response, { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(input) } }] })
  chunk(response, {}, 'tool_calls')
  endResponse(response)
}

async function fixture(t: TestContext, handle: (body: RequestBody, response: ServerResponse, root: string) => void,
  persist?: PiAgentSessionConfig['onModelRequest'], overrides: Partial<PiAgentSessionConfig> = {}) {
  const logs: LogRecord[] = []
  const traces: ModelTraceEntry[] = []
  restoreLog = setLogSink(record => { logs.push(record) })
  const root = await mkdtemp(join(tmpdir(), 'sep-model-awareness-'))
  const requests: RequestBody[] = []
  const payloadErrors: string[] = []
  const kinds: ModelRequestKind[] = []
  let progress: ModelRequestProgress | undefined
  const resources: { session?: PiAgentSession } = {}
  const server = createServer((request, response) => {
    request.setEncoding('utf8')
    let body = ''
    request.on('data', data => { body += String(data) })
    request.on('end', () => {
      const parsed = fixtureTranscript(JSON.parse(body)) as RequestBody
      requests.push(parsed)
      response.setHeader('x-request-id', `platform-test-${requests.length}`)
      const validated = gatewayRequestSchema.safeParse(JSON.parse(body))
      if (!validated.success) {
        payloadErrors.push(validated.error.message)
        response.writeHead(400, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'Invalid gateway parameters', code: 'INVALID_PARAMETER' } }))
        return
      }
      handle(parsed, response, root)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await resources.session?.dispose()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const config: PiAgentSessionConfig = {
    runId: 'run', modelId: 'model', gatewayUrl: `http://127.0.0.1:${address.port}/v1`, workspaceDir: root,
    agentDir: join(root, 'agent'), sessionDir: join(root, 'sessions'), mcpServers: [],
    fixedSystemPrompt: 'Fixed node contract: finish all required work before final JSON.',
    modelTrace: async entry => { traces.push({ ...entry, text: redactModelTraceText(entry.text) }) },
    getAccessToken: async () => 'test-token', authorizeTool: async () => true,
    onModelRequest: async kind => {
      kinds.push(kind)
      progress = persist ? await persist(kind) : advanceModelRequestProgress(progress, kind)
      return progress
    },
    ...overrides,
  }
  let session = await new PiCodingAgentAdapter().createSession(config)
  resources.session = session
  return { root, get session() { return session }, requests, payloadErrors, kinds, logs, progress: () => progress,
    traces, reopen: async () => {
      const sessionFile = session.sessionFile!
      await session.dispose()
      session = await new PiCodingAgentAdapter().createSession({ ...config, resumeSessionFile: sessionFile })
      resources.session = session
    },
  }
}

describe('real SDK model request awareness', () => {
  for (const mode of ['http', 'sse', 'repeat', 'partial', 'blocked'] as const) {
    it(`handles stale Responses history after a tool result (${mode})`, async t => {
      let calls = 0
      let executions = 0
      const f = await fixture(t, (_body, response) => {
        if (++calls === 1) {
          response.writeHead(200, { 'Content-Type': 'text/event-stream' })
          chunk(response, { reasoning_content: 'read the input' })
          chunk(response, { tool_calls: [{ index: 0, id: 'call_read', type: 'function',
            function: { name: 'read', arguments: JSON.stringify({ path: 'input.txt' }) } }] })
          chunk(response, {}, 'tool_calls')
          endResponse(response)
        } else if (calls === 2 || mode === 'repeat') {
          const error = { type: 'invalid_request_error', message: '模型请求参数无效：会话上下文引用已失效，请开启新会话后重试' }
          if (mode === 'sse' || mode === 'partial') {
            response.writeHead(200, { 'Content-Type': 'text/event-stream' })
            if (mode === 'partial') chunk(response, { content: 'partial' })
            response.end(`event: error\ndata: ${JSON.stringify({ error })}\n\n`)
          } else {
            if (mode === 'blocked') response.setHeader('x-should-retry', 'false')
            response.writeHead(502, { 'Content-Type': 'application/json' })
            response.end(JSON.stringify({ error }))
          }
        } else answer(response, 'Recovered')
      })
      await writeFile(join(f.root, 'input.txt'), 'retained result')
      const failures: string[] = []
      f.session.subscribe(event => {
        if (event.type === 'tool_execution_start') executions++
        if (event.failure) failures.push(event.failure)
      })
      await f.session.prompt('Read input')
      const blocked = mode === 'partial' || mode === 'blocked'
      assert.equal(calls, blocked ? 2 : 3)
      assert.equal(executions, 1)
      assert.equal(failures.length > 0, blocked || mode === 'repeat')
      assert.deepEqual(f.payloadErrors, [])
      if (blocked) return
      assert.deepEqual(f.kinds, ['execution', 'execution', 'recovery'])
      const inputs = f.requests.map(request => gatewayRequestSchema.shape.input.parse(Reflect.get(request, 'input')))
      assert.ok(inputs[1].some(item => item.type === 'reasoning'))
      assert.ok(inputs[1].some(item => item.type === 'function_call' && item.id))
      assert.ok(!inputs[2].some(item => item.type === 'reasoning' || item.id))
      assert.deepEqual(inputs[2].filter(item => item.call_id).map(item => item.call_id), ['call_read', 'call_read'])
      assert.match(JSON.stringify(inputs[2].find(item => item.type === 'function_call_output')), /retained result/)
      assert.ok(f.traces.some(trace => trace.text.includes('已重建请求副本')))
    })
  }

  for (const [input, expected] of [
    [{ creativeBrief: 'x'.repeat(20001) }, /图片创作提示过长.*20000/],
    [{ creativeBrief: 'sample', localAssetIds: ['private-id', 'private-id'] }, /参考图不能重复选择/],
    [{ creativeBrief: 'sample', localAssetIds: Array.from({ length: 33 }, (_, i) => `asset-${i}`) }, /最多选择 32 张/],
  ] as const) it('returns actionable image validation before dispatch: ' + expected, async t => {
    let calls = 0
    const f = await fixture(t, (body, response) => {
      if (body.messages.some(message => message.role === 'tool')) return answer(response, 'Done')
      callMediaTool(response, 'image-1', 'media_generate_image', input)
    }, undefined, { mediaTools: { names: ['media_generate_image'], execute: async () => { calls++; throw new Error('Unexpected dispatch') } } })
    await f.session.prompt('Create an image')
    const result = f.requests[1]?.messages.find(message => message.role === 'tool')?.content ?? ''
    assert.match(result, expected)
    assert.match(result, /not_submitted/)
    assert.doesNotMatch(result, /Received arguments|xxxx|private-id|Validation failed|查看原任务/)
    assert.equal(calls, 0)
  })

  for (const count of [17, 32]) it(`reports the V1 reference limit for ${count} images before quoting`, async t => {
    const gateway = new MockMediaGateway()
    const binding = { taskId: 'task-a', runId: 'run', subscriptionId: 'employee-test' }
    const employee = { subscriptionId: binding.subscriptionId, modelId: 'model', gatewayUrl: 'mock://no-network', media: structuredClone(MOCK_MEDIA_CAPABILITIES) }
    const f = await fixture(t, (body, response) => {
      if (body.messages.some(message => message.role === 'tool')) return answer(response, 'Done')
      callMediaTool(response, 'image-1', 'media_generate_image', { creativeBrief: 'Edit', operation: 'edit',
        localAssetIds: Array.from({ length: count }, (_, i) => `private-asset-${i}`), parameters: { aspectRatio: '1:1', count: 1 } })
    }, undefined, { mediaTools: { names: ['media_generate_image'], async execute(name, raw, signal) {
      assert.ok(host)
      return host.execute(name, raw, signal)
    } } })
    const requestApproval = async () => true
    const service = new MediaService({ scope: { currentScope: () => ({ memberId: 'member', enterpriseId: 'enterprise' }) },
      store: new MediaStore(join(f.root, 'media-state')), gateway, getTask: async () => ({ subscriptionId: binding.subscriptionId }),
      authorize: async () => employee, requestApproval })
    t.after(() => service.stopAll())
    const host = await service.prepareRun({ ...binding, employee, requestApproval })
    await f.session.prompt('Edit an image')
    const result = f.requests[1]?.messages.find(message => message.role === 'tool')?.content ?? ''
    assert.match(result, /最多支持 16 张参考图/)
    assert.match(result, /not_submitted/)
    assert.match(result, /not_reserved/)
    assert.doesNotMatch(result, /private-asset|Media tool request failed/)
    assert.equal(gateway.calls.quote.length, 0)
    assert.equal(gateway.calls.submit.length, 0)
  })

  it('reports image receipt evidence to the model without exposing raw execution and billing errors', async t => {
    const f = await fixture(t, (body, response) => {
      if (body.messages.some(message => message.role === 'tool')) return answer(response, 'Done')
      callMediaTool(response, 'image-1', 'media_get_job', { jobId: 'job-a' })
    }, undefined, { mediaTools: { names: ['media_get_job'], execute: async () => ({
      jobId: 'job-a', taskId: 'task-a', runId: 'run', profileId: 'p', operation: 'generate', parameters: { aspectRatio: '1:1', count: 1 },
      generationStatus: 'FAILED', trackingStatus: 'ACTIVE', saveStatus: 'PENDING', billingStatus: 'RECONCILING',
      error: null, createdAt: 1, updatedAt: 2, assets: [], canCancelUpstream: false, receiptVersion: 2, fileStatus: 'unavailable',
      clientActions: { submissionFinished: true, generationFinished: true, shouldPoll: true, pollPurpose: 'billing', canStartNewRequest: false, canRetryDownload: false },
      execution: { requestId: 'private-request', taskId: null, submissionStatus: 'failed', generationStatus: null, isFinal: null,
        observedAt: null, statusSource: null, billing: { status: 'not_charged', actualCostUsd: '0' }, taskError: { message: 'Reference subject rejected' } },
      billingError: { status: 503, body: { message: 'Refund pending' } },
    }) } })
    await f.session.prompt('Read image status')
    const result = f.requests[1]?.messages.find(message => message.role === 'tool')?.content ?? ''
    assert.match(result, /参考内容被生成服务拒绝.*上游确认不扣费，平台预留金额尚待核对/)
    assert.doesNotMatch(result, /private-request|Reference subject rejected|Refund pending|billingError|尚无可展示/)
  })

  for (const name of ['video_generate', 'video_from_image', 'video_from_video'] as const) {
    it('reports excessive creativeBrief before SDK dispatch: ' + name, async t => {
      let calls = 0
      const f = await fixture(t, (body, response) => {
        if (body.messages.some(message => message.role === 'tool')) return answer(response, 'Done')
        callMediaTool(response, 'video-1', name, { creativeBrief: 'x'.repeat(4001),
          ...(name === 'video_from_image' ? { localAssetIds: ['asset-a'] } : name === 'video_from_video' ? { localVideoAssetIds: ['vref_1'] } : {}) })
      }, undefined, { videoTools: { names: [name, 'video_get_job'], execute: async () => { calls++; throw new Error('Unexpected dispatch') } } })
      await f.session.prompt('Create a video')
      const result = f.requests[1]?.messages.find(message => message.role === 'tool')?.content ?? ''
      assert.match(result, /视频创作提示过长.*缩短正文/)
      assert.match(result, /not_submitted/)
      assert.doesNotMatch(result, /Received arguments|xxxx|Validation failed/)
      assert.equal(calls, 0)
    })
  }

  for (const [status, error, expected, seconds] of [
    [429, { code: 'GATEWAY_AUTH_RATE_LIMIT_EXCEEDED' }, 'MODEL_AUTH_RATE_LIMITED', '0'],
    [502, { status: 429, code: 'GATEWAY_AUTH_RATE_LIMIT_EXCEEDED' }, 'MODEL_AUTH_RATE_LIMITED', '0'],
    [502, { status: 402, message: 'Insufficient balance' }, 'MODEL_INSUFFICIENT_FUNDS', '0'],
    [402, { code: 'PAYMENT_REQUIRED', message: 'private' }, 'MODEL_PAYMENT_REQUIRED', '0'],
    [502, { code: 'PAYMENT_REQUIRED', message: '额度不足' }, 'MODEL_QUOTA_EXCEEDED', '0'],
    [502, { status: 402, message: '额度不足' }, 'MODEL_QUOTA_EXCEEDED', '305'],
    [200, { status: 402, message: 'Insufficient balance' }, 'MODEL_INSUFFICIENT_FUNDS', '0'],
    [200, { status: 413, message: 'maximum context length exceeded' }, 'MODEL_REQUEST_TOO_LARGE', '0'],
    [200, { status: 504, message: 'Too many tokens' }, 'MODEL_TIMEOUT', '0'],
    [200, { status: 504, message: 'Too many tokens', retryable: true }, 'MODEL_TIMEOUT_WAIT_EXCEEDED', '301'],
    [200, { status: 429, code: 'GATEWAY_AUTH_RATE_LIMIT_EXCEEDED' }, 'MODEL_AUTH_RATE_LIMITED', '0'],
    [200, { code: 'context_length_exceeded', retryable: false }, 'MODEL_CONTEXT_EXCEEDED', '0'],
    [502, { status: 413, message: 'maximum context length exceeded' }, 'MODEL_REQUEST_TOO_LARGE', '305'],
    [502, { status: 504, message: 'maximum context length exceeded', retryable: false }, 'MODEL_TIMEOUT', '305'],
    [502, { source: 'upstream', upstream_status: 400, type: 'invalid_request_error', message: '会话上下文引用已失效，请开启新会话后重试', retryable: false }, 'MODEL_SESSION_CONTEXT_EXPIRED', '0'],
    [404, { code: 'previous_response_not_found' }, 'MODEL_SESSION_CONTEXT_EXPIRED', '0'],
    [200, { code: 'session_context_expired', retryable: true }, 'MODEL_SESSION_CONTEXT_EXPIRED', '305'],
    [200, { status: 429, rule: 'member-concurrency', retryable: false }, 'MODEL_CONCURRENCY_LIMIT', '0'],
    [504, { message: 'private' }, 'MODEL_TIMEOUT_WAIT_EXCEEDED', '301'],
    [503, { message: 'private' }, 'MODEL_SERVICE_WAIT_EXCEEDED', '305'],
    [429, { message: 'private' }, 'MODEL_RATE_WAIT_INVALID', '9'.repeat(400)],
  ] as const) it(`stops after one real request for ${status} ${expected}`, { timeout: 8000 }, async t => {
    let first = true
    const f = await fixture(t, (_body, response) => {
      if (!first) return answer(response, 'unexpected retry')
      first = false
      response.writeHead(status, { 'Content-Type': 'application/json', 'Retry-After': seconds })
      response.end(JSON.stringify({ error }))
    })
    const failures: string[] = []
    const retries: unknown[] = []
    f.session.subscribe(event => {
      if (event.failure) failures.push(event.failure)
      if (event.type === 'auto_retry_start') { retries.push(event.data); void f.session.abort() }
    })
    await f.session.prompt('Start work.')
    assert.deepEqual(retries, [])
    assert.equal(f.requests.length, 1)
    assert.deepEqual(f.kinds, ['execution'])
    assert.deepEqual(failures.map(message => runtimeFeedback(new Error(message))), [{ code: expected, message: RUNTIME_FAILURE_MESSAGES[expected] }])
    assert.doesNotMatch(failures.join(' '), /private|Gateway recovery requires/)
  })

  it('honors a JSON member cooldown before the second real request', { timeout: 8000 }, async t => {
    const times: number[] = []
    const f = await fixture(t, (_body, response) => {
      times.push(Date.now())
      if (times.length > 1) return answer(response, 'done')
      response.writeHead(200, { 'Content-Type': 'application/json', 'Retry-After': '0.08' })
      response.end(JSON.stringify({ error: { status: 429, rule: 'member-concurrency', count: 4, limit: 4, retryAfterMs: 5 } }))
    })
    const retries: unknown[] = []
    f.session.subscribe(event => { if (event.type === 'auto_retry_start') retries.push(event.data) })
    await f.session.prompt('Start work.')
    assert.equal(times.length, 2)
    assert.ok(times[1] - times[0] >= 80)
    assert.equal(retries.length, 1)
    assert.partialDeepStrictEqual(retries[0], { delayMs: 80, reasonCode: 'MODEL_CONCURRENCY_LIMIT', rateLimited: true,
      retryInfo: { rule: 'member-concurrency', dimension: 'member', count: 4, limit: 4 } })
  })

  it('schedules the full wrapped 429 cooldown and allows cancellation before another request', { timeout: 10000 }, async t => {
    const f = await fixture(t, (_body, response) => {
      response.writeHead(502, { 'Content-Type': 'application/json', 'Retry-After': '301' })
      response.end(JSON.stringify({ error: { body: { error: { status: 429, message: 'Please wait.' } } } }))
    })
    const waits: unknown[] = []
    f.session.subscribe(event => {
      if (event.type !== 'auto_retry_start') return
      waits.push(event.data)
      void f.session.abort()
    })
    await f.session.prompt('Start work.')
    assert.equal(waits.length, 1)
    assert.partialDeepStrictEqual(waits[0], { delayMs: 301000, rateLimited: true })
    assert.deepEqual(f.kinds, ['execution'])
  })

  for (const seconds of [300, 301]) it(`keeps wrapped quota rejection with a ${seconds}s cooldown`, { timeout: 5000 }, async t => {
    const f = await fixture(t, (_body, response) => {
      response.writeHead(502, { 'Content-Type': 'application/json', 'Retry-After': String(seconds) })
      response.end(JSON.stringify({ error: { body: { error: { status: 429, code: 'insufficient_quota' } } } }))
    })
    const failures: string[] = []
    f.session.subscribe(event => { if (event.failure) failures.push(event.failure) })
    await f.session.prompt('Start work.')
    assert.deepEqual(f.kinds, ['execution'])
    assert.deepEqual(failures.map(message => runtimeFeedback(new Error(message)).code), ['MODEL_QUOTA_EXCEEDED'])
  })

  for (const [status, error, expected] of [
    [429, { message: 'Too many tokens' }, 'retry'],
    [400, { code: 'rate_limit_exceeded', message: 'Too many tokens' }, 'retry'],
    [502, { code: 'UPSTREAM_ERROR', message: 'Rate limit', body: { error: { status: 429, message: 'Too many tokens' } } }, 'retry'],
    [400, { code: 'UPSTREAM_ERROR', message: 'Rejected', body: { error: { status: 429, retryable: false, message: 'Too many tokens' } } }, 'RATE_LIMITED'],
    [200, { code: 'UPSTREAM_ERROR', message: 'Rejected', retryable: true, body: JSON.stringify({ error: { status: 429, retryable: false } }) }, 'RATE_LIMITED'],
    [400, { code: 'UPSTREAM_ERROR', message: 'Rejected', body: { error: { status: 429, code: 'insufficient_quota' } } }, 'MODEL_QUOTA_EXCEEDED'],
    [502, { code: 'UPSTREAM_ERROR', message: 'Rejected', body: { error: { status: 429, code: 'insufficient_funds' } } }, 'MODEL_INSUFFICIENT_FUNDS'],
    [400, { type: 'invalid_request_error', message: 'Too many tokens', errors: [{ param: 'max_tokens', code: 'unsupported_parameter' }] }, 'MODEL_UNSUPPORTED_PARAMETER'],
    [403, { message: 'Too many tokens' }, 'REQUEST_DENIED'],
    [400, { message: 'Too many tokens', response: { cause: { status: 413 } } }, 'MODEL_REQUEST_TOO_LARGE'],
    [400, { message: 'Too many tokens', response: JSON.stringify({ cause: { statusCode: 504 } }) }, 'MODEL_TIMEOUT'],
    [400, { code: 'UPSTREAM_ERROR', message: 'Too many tokens', body: { error: { status: 403, message: 'Permission denied' } } }, 'REQUEST_DENIED'],
    [502, { code: 'UPSTREAM_ERROR', message: 'Too many tokens', body: JSON.stringify({ error: { statusCode: 401 } }) }, 'MODEL_PROVIDER_AUTH_FAILED'],
    [200, { message: 'Too many tokens', errors: [{ httpStatus: 403 }] }, 'REQUEST_DENIED'],
    [400, { code: 'invalid_tool_schema', message: 'Prompt is too long for the field description' }, 'MODEL_TOOL_SCHEMA_INCOMPATIBLE'],
    [400, { code: 'unsupported_parameter', param: 'max_tokens', message: 'Maximum context length must be set explicitly' }, 'MODEL_UNSUPPORTED_PARAMETER'],
    [502, { type: 'invalid_request_error', message: '会话上下文引用已失效，请开启新会话后重试' }, 'MODEL_SESSION_CONTEXT_EXPIRED'],
    [200, { code: 'previous_response_not_found', message: "Previous response with id 'resp_test' not found.", retryable: true }, 'MODEL_SESSION_CONTEXT_EXPIRED'],
  ] as const) it('does not compact ' + status + ' ' + expected + ' ' + error.message, { timeout: 30_000 }, async t => {
    let attempts = 0
    const rejectedHistory = expected === 'MODEL_SESSION_CONTEXT_EXPIRED'
    const f = await fixture(t, (_body, response) => {
      if (++attempts === 1) return answer(response, 'Earlier useful findings. '.repeat(5000))
      if (attempts > 2 && !rejectedHistory) return answer(response, 'Done')
      response.writeHead(status, { 'Content-Type': status === 200 ? 'text/event-stream' : 'application/json', 'Retry-After': '0' })
      response.end(status === 200 ? `event: error\ndata: ${JSON.stringify({ error })}\n\n` : JSON.stringify({ error }))
    })
    const failures: string[] = []
    f.session.subscribe(event => { if (event.failure) failures.push(event.failure) })
    await f.session.prompt('Gather findings.')
    await f.session.prompt('Finish the work.')
    const expectedKinds = ['execution', 'execution']
    if (expected === 'retry') expectedKinds.push('retry')
    if (rejectedHistory) expectedKinds.push('recovery')
    assert.deepEqual(f.kinds, expectedKinds)
    if (expected !== 'retry') assert.ok(failures.some(message => runtimeFeedback(new Error(message)).code === expected))
  })
  for (const status of [200, 400, 422, 502, 503]) it(`does not retry provider invalid_request_error wrapped in HTTP ${status}`, { timeout: 5000 }, async t => {
    const f = await fixture(t, (_body, response) => {
      const error = { code: 'UPSTREAM_ERROR', message: 'Invalid JSON schema: regex lookaround is not supported.',
        body: { error: { type: 'invalid_request_error' } } }
      response.writeHead(status, { 'Content-Type': status === 200 ? 'text/event-stream' : 'application/json', 'Retry-After': '0' })
      response.end(status === 200 ? `event: error\ndata: ${JSON.stringify({ error })}\n\n` : JSON.stringify({ error }))
    })
    const failures: string[] = []
    f.session.subscribe(event => { if (event.failure) failures.push(event.failure) })
    await f.session.prompt('hello')
    assert.equal(f.requests.length, 1)
    assert.deepEqual(f.kinds, ['execution'])
    assert.ok(failures.some(message => runtimeFeedback(new Error(message)).code === 'MODEL_INVALID_REQUEST'))
    assert.doesNotMatch(failures.join(' '), /regex lookaround/)
  })

  for (const status of [200, 502]) it('preserves output-format failures through the SDK: ' + status, { timeout: 5000 }, async t => {
    const f = await fixture(t, (_body, response) => {
      const error = { code: 'UPSTREAM_ERROR', body: { error: {
        code: 'invalid_json_schema', param: 'response_format.json_schema', message: 'Invalid schema for private output schema',
      } } }
      response.writeHead(status, { 'Content-Type': status === 200 ? 'text/event-stream' : 'application/json', 'Retry-After': '0' })
      const body = JSON.stringify({ error })
      response.end(status === 200 ? 'event: error\ndata: ' + body + '\n\n' : body)
    })
    const failures: string[] = []
    f.session.subscribe(event => { if (event.failure) failures.push(event.failure) })
    await f.session.prompt('hello')
    assert.equal(f.requests.length, 1)
    assert.ok(failures.some(message => runtimeFeedback(new Error(message)).code === 'MODEL_OUTPUT_SCHEMA_INVALID'))
    assert.doesNotMatch(failures.join(' '), /private output schema|response_format/)
  })

  it('reports the latest context rather than cumulative billing and restores it without a provider request', async t => {
    const f = await fixture(t, (_body, response) => answer(response, 'Result', 32000))
    await f.session.prompt('First question')
    await f.session.prompt('Second question')
    const usage = f.session.getContextUsage?.()
    assert.ok(usage && usage.tokens !== null && usage.tokens >= 32000 && usage.tokens < 64000)
    const { breakdown, ...total } = usage
    assert.ok(breakdown && breakdown.system > 0 && breakdown.tools > 0)
    assert.equal(breakdown.system + breakdown.tools + breakdown.messages, total.tokens)
    assert.deepEqual(sessionContextUsage(await readFile(f.session.sessionFile!, 'utf8'), f.session.sessionId), total)
    assert.equal(sessionContextUsage(await readFile(f.session.sessionFile!, 'utf8'), 'other-session'), null)
    const count = f.requests.length
    await f.reopen()
    assert.deepEqual(f.session.getContextUsage?.(), total)
    assert.equal(f.requests.length, count)
  })
  it('retains the native Chinese system and node contract on start, tool continuation, retry, correction and resume', { timeout: 30_000 }, async t => {
    let calls = 0
    const f = await fixture(t, (_body, response) => {
      if (++calls === 1) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        chunk(response, { role: 'assistant', tool_calls: [{ index: 0, id: 'read-input', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'input.txt' }) } }] })
        chunk(response, {}, 'tool_calls')
        endResponse(response)
      } else if (calls === 2) {
        response.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '0' })
        response.end(JSON.stringify({ error: { message: 'Try again', type: 'server_error' } }))
      } else answer(response, 'Result')
    }, undefined, {
      systemPrompt: 'OLD_EMPLOYEE_OVERRIDE', employeeProfile: { name: '研究员工', description: '研究职责' }, additionalSkillPaths: [],
      useNativeSystemPrompt: true, modelRequestAwareness: false,
      transformSystemPrompt: translatePiNativeSystemPrompt,
      fixedSystemPrompt: '# 硅基员工节点执行要求\n员工：研究员工\n节点：node-a\n知识库：实际检索片段',
    })
    await writeFile(join(f.root, 'input.txt'), 'Actual data')
    await f.session.prompt('请开始执行当前节点。')
    await f.session.prompt('交付校验失败，请修正。')
    await writeFile(join(f.root, 'agent', 'SYSTEM.md'), 'OLD_DISCOVERED_OVERRIDE')
    await f.reopen()
    await f.session.prompt('继续完成未完成工作。')
    assert.deepEqual(f.kinds, ['execution', 'execution', 'retry', 'execution', 'execution'])
    assert.equal(f.progress()?.requestAttempts, 5)
    assert.equal(f.progress()?.executionRetries, 1)
    for (const request of f.requests) {
      const system = request.messages.find(message => message.role === 'system')!.content
      assert.ok(system.startsWith('你运行在 Pi 中。你通过读取文件、执行命令、编辑代码和创建新文件来帮助用户。'))
      assert.equal(system.split('# 硅基员工节点执行要求').length, 2)
      for (const text of ['可用工具：', '主要文档：', '附加文档：', '示例：', '当前工作目录：', f.root.replace(/\\/g, '/'), '研究员工', 'node-a', '实际检索片段']) assert.ok(system.includes(text), text)
      assert.doesNotMatch(system, /OLD_EMPLOYEE_OVERRIDE|OLD_DISCOVERED_OVERRIDE|employee_profile|responsibility_judgment|当前节点执行情况|自动编排规划 Agent|expert coding assistant/)
    }
    assert.deepEqual(f.payloadErrors, [])
  })

  for (const arrangement of [false, true]) {
    it(`sends the video voiceover rules to ${arrangement ? 'an arrangement node' : 'an employee conversation'}`, async t => {
      const f = await fixture(t, (_body, response) => answer(response, 'done'), undefined, {
        ...(arrangement ? { useNativeSystemPrompt: true, arrangementNodeId: 'video-node', transformSystemPrompt: translatePiNativeSystemPrompt } : {}),
        videoTools: { names: ['video_generate', 'video_from_image', 'video_from_video'], async execute() {
          assert.fail('this test only reads the model request')
        } },
      })
      await f.session.prompt('做带口播的视频，分两段生成并保留台词和字幕。')
      const request = f.requests[0]!
      const checkPatterns = (value: unknown): void => {
        if (!value || typeof value !== 'object') return
        for (const [key, child] of Object.entries(value)) {
          if (key === 'pattern' && typeof child === 'string') {
            for (const operator of ['(?!', '(?=', '(?<=', '(?<!']) assert.ok(!child.includes(operator), child)
          } else checkPatterns(child)
        }
      }
      checkPatterns(request.tools)

      const system = request.messages.find(message => message.role === 'system')!.content
      assert.equal(system.split('【视频口播与音频】').length, 2)
      assert.match(system, /图片或视频生成成功后.*不主动提及报价、费用金额、扣费或结算状态/)
      assert.match(system, /仅在用户明确询问费用时按已核实的信息回答/)
      assert.match(system, /把已录好的旁白加到已有画面时，应本地合成，不能因提到口播就发起生成或报价/)
      assert.match(system, /requestedSpec\.audio: true 和 parameterSources\.audio: 'user'/)
      assert.match(system, /明确要求成片无声时填 false/)
      assert.match(system, /只要求字幕不等于要求或禁止音频/)
      assert.match(system, /先请用户确认，不报价、不提交/)
      assert.match(system, /creativeBrief 只写该段对应的台词和字幕.*从 00:00 起算/)
      for (const name of ['video_generate', 'video_from_image', 'video_from_video']) {
        const tool = request.tools?.find(tool => tool.function.name === name)?.function
        assert.match(tool?.description ?? '', /validates the quote and permissions/)
        assert.doesNotMatch(tool?.description ?? '', /[Rr]eport[^.]*billing/)
        const spec = tool?.parameters.properties
        assert.partialDeepStrictEqual(spec?.requestedSpec.properties.audio, { type: 'boolean' })
        assert.ok(spec?.parameterSources.properties.audio)
      }
      assert.deepEqual(f.payloadErrors, [])
    })

    it(`sends the same image contract and permits a corrected poster call in ${arrangement ? 'a structured node' : 'an employee conversation'}`, async t => {
      const poster = { operation: 'generate', localAssetIds: [], creativeBrief: '龙道集团二十周年海报，主题为数智向新',
        protocolVersion: 3, specRevision: 1, requestedSpec: { size: '1024x1536', count: 1, quality: 'high' },
        parameterSources: { size: 'model', count: 'model', quality: 'model' } }
      const executions: unknown[] = []
      let steps = 0
      const f = await fixture(t, (_body, response) => {
        if (++steps > 2) { answer(response, 'done'); return }
        const input = steps === 1 ? { ...poster, parameterSources: { ...poster.parameterSources, height: 'model' } } : poster
        callMediaTool(response, `poster-${steps}`, 'media_generate_image', input)
      }, undefined, {
        ...(arrangement ? { useNativeSystemPrompt: true, arrangementNodeId: 'poster-node', transformSystemPrompt: translatePiNativeSystemPrompt,
          fixedSystemPrompt: '交付清单：deliverables/longdao-20th-anniversary-poster.png' } : { systemPrompt: '员工职责：设计海报。' }),
        mediaTools: { names: ['media_generate_image'], async execute(_name, input) {
          executions.push(input)
          return { jobId: 'job-a', taskId: 'task-a', runId: 'run', profileId: 'profile-a', operation: 'generate',
            parameters: poster.requestedSpec, generationStatus: 'QUEUED', trackingStatus: 'ACTIVE', saveStatus: 'PENDING',
            billingStatus: 'pending', error: null, createdAt: 1, updatedAt: 1, assets: [], canCancelUpstream: false }
        } },
      })
      await f.session.prompt('生成海报，交付文件为 longdao-20th-anniversary-poster.png。')
      assert.deepEqual(executions, [poster])
      assert.equal(f.requests.length, 3)
      for (const request of f.requests) {
        const system = request.messages.find(message => message.role === 'system')!.content
        assert.equal(system.split('【图片生成与交付】').length, 2)
        assert.match(system, /图片或视频生成成功后.*不主动提及报价、费用金额、扣费或结算状态/)
        assert.match(system, /仍须说明实际生成与保存状态、可用成果和实际规格，并如实说明影响生成或交付的问题/)
        assert.doesNotMatch(system, /【视频口播与音频】/)
        assert.match(system, /最终交付格式和上游生成规格是两件事/)
        assert.equal(system.includes('【后续对话中的重新生成】'), !arrangement)
        const spec = request.tools?.find(tool => tool.function.name === 'media_generate_image')?.function.parameters.properties
        assert.ok(spec)
        assert.deepEqual(Object.keys(spec.requestedSpec.properties).sort(), Object.keys(spec.parameterSources.properties).sort())
        assert.equal(Object.hasOwn(spec.requestedSpec.properties, 'outputFormat'), false)
      }
      const rejection = JSON.parse(f.requests[1].messages.find(message => message.role === 'tool')!.content)
      assert.equal(rejection.error.field, 'parameterSources.height')
      assert.equal(rejection.error.submissionState, 'not_submitted')
      assert.equal(rejection.error.recovery, 'revise_request')
      assert.deepEqual(f.payloadErrors, [])
      t.diagnostic('scripted generation attempts=2 host generation calls=1; rejected input never reaches the host')
    })

    for (const scenario of ['recoverable-unknown', 'unqueryable-unknown', 'missing-reference'] as const) {
      it(`carries ${scenario} through the real Pi loop in ${arrangement ? 'a structured node' : 'an employee conversation'}`, { timeout: 15_000 }, async t => {
        const scope = { memberId: 'member-test', enterpriseId: 'enterprise-test' }
        const binding = { taskId: 'task-a', runId: 'run', subscriptionId: 'employee-test' }
        const recoverable = scenario === 'recoverable-unknown'
        const missingReference = scenario === 'missing-reference'
        const gateway = new MockMediaGateway({ submitResponseLost: !missingReference, initialStatus: 'SUCCEEDED' })
        if (missingReference) t.mock.method(gateway, 'submit', async (...args: Parameters<typeof gateway.submit>) => {
          gateway.calls.submit.push({ subscriptionId: args[0], request: args[1] })
          throw new AppError('SERVICE_UNAVAILABLE', { details: { statusCode: 400, source: 'upstream' },
            diagnostic: { code: 'upstream_missing_image_target', message: 'private simulated rejection' } })
        })
        const capabilities = structuredClone(MOCK_MEDIA_CAPABILITIES)
        capabilities.profiles[0]!.capabilities.recoverByRequestId = scenario !== 'unqueryable-unknown'
        const employee = { subscriptionId: binding.subscriptionId, modelId: 'model', gatewayUrl: 'mock://no-network', media: capabilities }
        const input = { operation: 'generate', localAssetIds: [], creativeBrief: 'Original product concept',
          parameters: { aspectRatio: '1:1', size: 'small', count: 1, quality: 'standard' } }
        const attempted: MediaToolName[] = [], executed: MediaToolName[] = []
        const mediaOutcome = z.object({ jobId: z.string(), generationStatus: z.string(), saveStatus: z.string(),
          billingStatus: z.string(), canResumeTracking: z.boolean().optional(), issue: z.string().optional(), assets: z.array(z.unknown()) })
        const readResult = (body: RequestBody) => {
          const content = body.messages.filter(message => message.role === 'tool').at(-1)?.content
          try { return content ? mediaOutcome.parse(JSON.parse(content)) : undefined } catch { return undefined }
        }
        const finalTexts: string[] = []
        let step = 0
        const f = await fixture(t, (body, response) => {
          step++
          if (step === 1) {
            attempted.push('media_generate_image')
            callMediaTool(response, 'original-image', 'media_generate_image', input)
            return
          }
          const result = readResult(body)
          if (step === 2 && result?.generationStatus === 'SUBMISSION_UNKNOWN' && result.canResumeTracking) {
            attempted.push('media_get_job')
            callMediaTool(response, 'read-original', 'media_get_job', { jobId: result.jobId })
            return
          }
          const text = result?.generationStatus === 'SUCCEEDED' && result.saveStatus === 'SAVED' && result.assets.length === 1
            ? '原任务的 PNG 已保存。' : result?.issue ?? '未取得可交付图片。'
          finalTexts.push(text)
          answer(response, text)
        }, undefined, {
          ...(arrangement ? { useNativeSystemPrompt: true, arrangementNodeId: 'image-node', transformSystemPrompt: translatePiNativeSystemPrompt,
            fixedSystemPrompt: '交付清单：deliverables/picture.png' } : { systemPrompt: '员工职责：生成商品图片。' }),
          mediaTools: { names: ['media_generate_image', 'media_get_job', ...(!arrangement ? ['media_replace_images' as const] : [])],
            async execute(name, raw, signal) {
              assert.ok(host)
              executed.push(name)
              // The model reads local state once, after the client tracker has settled.
              if (name === 'media_get_job') await service.waitForRun(binding.taskId, binding.runId)
              return host.execute(name, raw, signal)
            },
          },
        })
        const store = new MediaStore(join(f.root, 'media-state'))
        const approve = async () => true
        const service = new MediaService({ scope: { currentScope: () => scope }, store, gateway,
          getTask: async () => ({ subscriptionId: binding.subscriptionId }), authorize: async () => employee,
          requestApproval: approve, pollFloorMs: 1, maxAttempts: 1 })
        t.after(() => service.stopAll())
        const host = await service.prepareRun({ ...binding, employee, requestApproval: approve, allowImageReplacement: !arrangement })

        await f.session.prompt('生成一张商品概念图，最终交付 PNG。')
        assert.deepEqual(f.payloadErrors, [])
        const system = f.requests[0]!.messages.find(message => message.role === 'system')!.content
        assert.match(system, /parameterSources.*requestedSpec.*实际存在/)
        assert.match(system, /不得.*width.*height/)
        assert.match(system, /提交状态.*未知.*原任务/)
        const expectedCalls = recoverable ? ['media_generate_image', 'media_get_job'] : ['media_generate_image']
        assert.deepEqual(attempted, expectedCalls)
        assert.deepEqual(executed, expectedCalls)
        assert.equal(gateway.calls.quote.length, 1)
        const [submission] = gateway.calls.submit
        assert.equal(gateway.calls.submit.length, 1)
        assert.deepEqual(gateway.calls.findReceipt.map(call => call.clientRequestId), recoverable ? [submission!.request.clientRequestId] : [])
        assert.equal(gateway.calls.getReceipt.length, 0)
        assert.equal(gateway.calls.content.length, recoverable ? 1 : 0)
        assert.equal(gateway.calls.uploadReference.length, 0)
        assert.equal(gateway.calls.cancel.length, 0)
        const initial = readResult(f.requests[1]!)
        assert.equal(initial?.generationStatus, missingReference ? 'FAILED' : 'SUBMISSION_UNKNOWN')
        assert.equal(initial?.saveStatus, 'PENDING')
        assert.equal(initial?.billingStatus, 'UNKNOWN')
        assert.equal(initial?.canResumeTracking, recoverable)

        if (recoverable) {
          const saved = readResult(f.requests[2]!)
          assert.equal(saved?.jobId, initial?.jobId)
          assert.equal(saved?.saveStatus, 'SAVED')
          const assets = await store.listAssets(scope, binding.taskId)
          assert.deepEqual(assets.map(asset => asset.mime), ['image/png'])
          assert.deepEqual(finalTexts, ['原任务的 PNG 已保存。'])
        } else {
          assert.equal((await store.listAssets(scope, binding.taskId)).length, 0)
          assert.deepEqual(finalTexts, [initial?.issue])
          if (missingReference) {
            assert.equal(initial?.issue, IMAGE_MISSING_TARGET_MESSAGE)
            assert.doesNotMatch(JSON.stringify(f.requests[1]!.messages), /private simulated rejection/)
          } else {
            assert.match(initial?.issue ?? '', /提交结果尚未确认/)
            assert.match(initial?.issue ?? '', /无法查询原任务|勿重复提交/)
          }
        }
        t.diagnostic(`model=${attempted.join(',')} quotes=1 submits=1 original-lookups=${gateway.calls.findReceipt.length} saved=${gateway.calls.content.length}`)
      })
    }
  }

  it('does not inject generation guidance for a read-only media tool set', async t => {
    const f = await fixture(t, (_body, response) => answer(response, 'done'), undefined, {
      mediaTools: { names: ['media_get_job'], execute: async () => assert.fail('No tool call expected') },
    })
    await f.session.prompt('查看原海报的状态。')
    const request = f.requests[0]
    assert.ok(request.tools?.some(tool => tool.function.name === 'media_get_job'))
    const system = request.messages.find(message => message.role === 'system')!.content
    assert.doesNotMatch(system, /【图片生成与交付】|【媒体规格与执行规则】/)
  })

  it('passes recovered local text to the next model request without rerunning tools', { timeout: 30_000 }, async t => {
    let calls = 0
    const f = await fixture(t, (_body, response) => {
      if (++calls > 1) { answer(response, 'done'); return }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      chunk(response, { role: 'assistant', tool_calls: [{ index: 0, id: 'read-legacy', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'legacy.txt' }) } }] })
      chunk(response, {}, 'tool_calls')
      endResponse(response)
    })
    const text = '\u4e2d\u6587\u6d4b\u8bd5'.repeat(10)
    await writeFile(join(f.root, 'legacy.txt'), Buffer.from('d6d0cec4b2e2cad4'.repeat(10), 'hex'))
    await f.session.prompt('Read legacy.txt once.')
    assert.equal(calls, 2)
    assert.equal(f.requests[1].messages.find(message => message.role === 'tool')?.content, text)
    assert.deepEqual(f.payloadErrors, [])
  })

  it('keeps encoding overrides behind approvals and disables them for planners', { timeout: 30_000 }, async t => {
    let approvals = 0
    let calls = 0
    const f = await fixture(t, (_body, response) => {
      if (++calls > 1) { answer(response, 'denied'); return }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      chunk(response, { role: 'assistant', tool_calls: [{ index: 0, id: 'denied-bash', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'echo should-not-run' }) } }] })
      chunk(response, {}, 'tool_calls')
      endResponse(response)
    }, undefined, { authorizeTool: async () => { approvals++; return false } })
    await f.session.prompt('Run command.')
    assert.equal(approvals, 1)
    assert.match(f.requests[1].messages.find(message => message.role === 'tool')?.content ?? '', /denied/i)
    const planner = await fixture(t, (body, response) => {
      assert.equal('tools' in body, false)
      answer(response, 'plan')
    }, undefined, { disableTools: true })
    await planner.session.prompt('Plan only.')
  })

  for (const overflow of [false, true]) {
    it(`normalizes ${overflow ? 'overflow recovery' : 'threshold'} compaction requests for a strict gateway and continues execution`, { timeout: 30_000 }, async t => {
      let executionRequests = 0
      let summaryRequests = 0
      const compactions: Array<{ errorMessage?: string; result?: { summary: string } }> = []
      const usages: ContextUsage[] = []
      const f = await fixture(t, (body, response) => {
        const isExecution = body.messages.some(message => message.role === 'system' && message.content.includes('Fixed node contract'))
        if (!isExecution) {
          summaryRequests++
          answer(response, 'Summary: preserve the completed research and create the final document.')
        } else if (++executionRequests === 1) {
          answer(response, 'Earlier useful findings. '.repeat(5_000))
        } else if (executionRequests === 2 && overflow) {
          response.writeHead(400, { 'Content-Type': 'application/json' })
          response.end(JSON.stringify({ error: { message: 'maximum context length exceeded' } }))
        } else answer(response, '{"nodeId":"node-1","summary":"Done","finalDeliverables":[]}', executionRequests === 2 ? 120_000 : 10)
      })
      f.session.subscribe(event => {
        if (event.type === 'compaction_end') compactions.push(event.data as typeof compactions[number])
        if (event.type === 'context_usage') usages.push(event.data as ContextUsage)
      })
      await f.session.prompt('Gather useful findings.')
      await f.session.prompt('Complete the required document.')
      assert.equal(sessionContextUsage(await readFile(f.session.sessionFile!, 'utf8'), f.session.sessionId)?.tokens, f.session.getContextUsage?.()?.tokens)
      if (!overflow) await f.session.prompt('Continue after compaction.')
      assert.ok(usages.some(usage => usage.tokens === null), 'Compacted context stays unknown until fresh usage arrives')
      assert.deepEqual(usages.at(-1), f.session.getContextUsage?.())
      assert.equal(sessionContextUsage(await readFile(f.session.sessionFile!, 'utf8'), f.session.sessionId)?.tokens, f.session.getContextUsage?.()?.tokens)
      assert.deepEqual(f.payloadErrors, [], 'Every ordinary and compaction request must satisfy the gateway contract')
      assert.ok(summaryRequests > 0)
      assert.ok(compactions.length > 0)
      for (const outcome of compactions) {
        assert.equal(outcome.errorMessage, undefined)
        assert.match(outcome.result?.summary ?? '', /preserve the completed research/)
      }
      const finalRequest = f.requests.at(-1)!
      for (const request of f.requests) {
        assert.equal('max_tokens' in request, false, 'Execution and compaction must use the platform budget')
        assert.equal('max_completion_tokens' in request, false)
      }
      assert.match(finalRequest.messages.find(message => message.role === 'system')!.content, /Fixed node contract/)
      assert.ok(finalRequest.messages.some(message => message.content?.includes('preserve the completed research')))
      assert.equal(f.progress()?.executionRounds, overflow ? 2 : 3)
      assert.equal(f.progress()?.compactionAttempts, summaryRequests)
      assert.ok(f.traces.some(record => record.kind === 'output' && record.text.includes('"nodeId":"node-1"')))
    })
  }

  it('logs readable request and completed response records with matching IDs and safe usage values', { timeout: 30_000 }, async t => {
    const f = await fixture(t, (_body, response) => answer(response, 'First result\nSecond result\nBearer response-secret'))
    await f.session.prompt('First requirement\nSecond requirement\nBearer request-secret')
    const overview = f.logs.find(record => record.message === 'model request overview')!
    assert.equal(overview.level, 'info')
    assert.equal(overview.fields.runId, 'run')
    assert.equal(overview.fields.outputLimit, undefined)
    assert.equal(overview.fields.outputBudgetSource, 'platform')
    assert.equal(overview.fields.includeUsage, undefined)
    const requestId = overview.fields.requestId
    const user = f.traces.find(record => record.kind === 'input')!
    assert.ok(user.text.includes('First requirement\nSecond requirement\nBearer [redacted]'))
    const completed = f.logs.find(record => record.message === 'model response completed')!
    assert.equal(completed.fields.runId, 'run')
    assert.equal(completed.fields.requestId, requestId)
    assert.equal(completed.fields.stopReason, 'stop')
    assert.equal(completed.fields.platformRequestId, 'platform-test-1')
    assert.equal(completed.fields.providerStatus, 200)
    assert.deepEqual(completed.fields.usage, { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, total: 11 })
    const body = f.traces.filter(record => record.kind === 'output').at(-1)!
    assert.equal(body.text, 'First result\nSecond result\nBearer [redacted]')
    assert.equal(body.requestId, user.requestId)
    assert.equal(f.requests[0]!.messages.at(-1)!.content, 'First requirement\nSecond requirement\nBearer request-secret')
    assert.equal(f.logs.some(record => 'context' in record.fields), false)
    assert.doesNotMatch(JSON.stringify(f.logs), /request-secret|response-secret/)
    assert.equal(f.logs.some(record => record.message === 'provider response received'), false)
    assert.equal(f.logs.some(record => record.message === 'model request tool list'), false)
  })

  it('keeps all model bodies in detailed traces even at trace log level', { timeout: 30_000 }, async t => {
    setLogLevel('trace')
    const f = await fixture(t, (_body, response) => answer(response, 'Visible response'))
    await f.session.prompt('New requirement')
    assert.ok(f.traces.some(record => record.kind === 'input' && record.text.includes('New requirement')))
    assert.ok(f.traces.some(record => record.kind === 'output' && record.text === 'Visible response'))
    assert.doesNotMatch(JSON.stringify(f.logs), /New requirement|Visible response/)
  })

  it('logs assembled thinking once per response without accumulating history', { timeout: 30_000 }, async t => {
    let attempt = 0
    const f = await fixture(t, (_body, response) => {
      if (++attempt > 1) return answer(response, 'Final response')
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      chunk(response, { role: 'assistant', reasoning_content: '中文' })
      chunk(response, { reasoning_content: 'private-thinking-marker' })
      chunk(response, {}, 'stop')
      endResponse(response, 10, 4096)
    })
    await f.session.prompt('First requirement')
    await f.session.prompt('Continue the work')
    const completed = f.logs.filter(record => record.message === 'model response completed')
    assert.equal(completed.length, 2)
    assert.equal(completed[0]!.fields.thinkingLength, 25)
    assert.equal(completed[0]!.fields.estimatedThinkingTokens, 9)
    assert.equal(completed[0]!.fields.contentLength, 0)
    assert.equal(completed[0]!.fields.toolCount, 0)
    assert.equal(completed[0]!.fields.stopReason, 'stop')
    assert.deepEqual(completed[0]!.fields.usage, { input: 10, output: 4096, cacheRead: 0, cacheWrite: 0, total: 4106 })
    assert.equal(completed[1]!.fields.thinkingLength, 0)
    assert.equal(completed[1]!.fields.estimatedThinkingTokens, 0)
    assert.equal(completed[1]!.fields.contentLength, 'Final response'.length)
    assert.equal(f.logs.some(record => record.message === 'model response content'), false)
    for (const [index, record] of completed.entries()) {
      assert.equal(record.fields.outputLimit, f.requests[index]!.max_tokens)
      const overview = f.logs.find(log => log.message === 'model request overview' && log.fields.requestId === record.fields.requestId)
      assert.equal(record.fields.outputLimit, overview?.fields.outputLimit)
    }
    const thinking = f.traces.filter(record => record.kind === 'thinking')
    assert.equal(thinking.at(-1)!.text, '中文private-thinking-marker')
    assert.ok(thinking.every(record => record.requestId === thinking[0].requestId))
    assert.doesNotMatch(JSON.stringify(f.logs), /private-thinking-marker/)
    assert.ok(f.requests.every(request => !('max_tokens' in request) && !('max_completion_tokens' in request)))
  })

  for (const finishReason of ['stop', 'length']) {
    it(`accepts output beyond 4096 and preserves the platform ${finishReason} reason`, { timeout: 30_000 }, async t => {
      const text = 'Full output. '.repeat(500)
      const f = await fixture(t, (_body, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        chunk(response, { role: 'assistant', content: text })
        chunk(response, {}, finishReason)
        endResponse(response, 10, 6000)
      })
      await f.session.prompt('Produce the complete result.')
      assert.deepEqual(f.payloadErrors, [])
      const completed = f.logs.find(record => record.message === 'model response completed')!
      assert.equal(completed.fields.contentLength, text.length)
      assert.equal(completed.fields.stopReason, finishReason)
      assert.equal((completed.fields.usage as { output: number }).output, 6000)
      assert.equal(f.traces.filter(record => record.kind === 'output').at(-1)!.text, text)
    })
  }

  it('records the actual full context of each request without sending bodies to ordinary logs', { timeout: 30_000 }, async t => {
    let turn = 0
    const f = await fixture(t, (_body, response) => answer(response, `Reply ${++turn}`))
    await f.session.prompt('First requirement')
    await f.session.prompt('New delivery correction')
    const inputs = f.traces.filter(record => record.kind === 'input')
    assert.equal(inputs.length, 2)
    assert.ok(inputs[0].text.includes('First requirement'))
    assert.ok(inputs[1].text.includes('Reply 1'))
    assert.ok(inputs[1].text.includes('New delivery correction'))
    assert.doesNotMatch(JSON.stringify(f.logs), /First requirement|New delivery correction|Reply 1|Reply 2/)
    assert.deepEqual(f.logs.filter(record => record.message === 'model request overview').map(record => record.fields.requestNumber), [1, 2])
    assert.equal(f.logs.some(record => record.message.startsWith('model request message')), false)
    assert.equal(f.logs.some(record => record.fields.role === 'system'), false)
    assert.ok(f.requests[1]!.messages.some(message => message.content === 'First requirement'))
    assert.ok(f.requests[1]!.messages.some(message => message.content === 'Reply 1'))
    assert.ok(f.requests[1]!.messages.some(message => message.content === 'New delivery correction'))
  })

  it('does not replay saved history into logs after reopening a session', { timeout: 30_000 }, async t => {
    const f = await fixture(t, (_body, response) => answer(response, 'Saved response'))
    await f.session.prompt('Saved requirement')
    await f.reopen()
    f.logs.length = 0
    f.traces.length = 0
    await f.session.prompt('Resume with this new requirement')
    assert.equal(f.logs.filter(record => record.message === 'model input added: user').length, 0)
    assert.ok(f.traces.find(record => record.kind === 'input')!.text.includes('Resume with this new requirement'))
    assert.doesNotMatch(JSON.stringify(f.logs.filter(record => record.message.startsWith('model input'))), /Saved requirement|Saved response/)
    assert.ok(f.requests[1]!.messages.some(message => message.content === 'Saved requirement'))
  })

  it('keeps only metadata at info level', { timeout: 30_000 }, async t => {
    setLogLevel('info')
    const f = await fixture(t, (_body, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      chunk(response, { role: 'assistant', reasoning_content: 'Private thinking body' })
      chunk(response, { content: 'Private response body' })
      chunk(response, {}, 'stop')
      endResponse(response)
    })
    await f.session.prompt('Private request body')
    assert.ok(f.logs.some(record => record.message === 'model request overview'))
    assert.ok(f.logs.some(record => record.message === 'model response completed'))
    assert.doesNotMatch(JSON.stringify(f.logs), /Private request body|Private response body|Private thinking body/)
  })

  for (const legacy of [false, true]) {
    it(`starts a new round after reopening a failed overflow compaction with ${legacy ? 'missing legacy' : 'existing'} counts`, { timeout: 30_000 }, async t => {
      let normalAttempts = 0
      let summaryAttempts = 0
      let restoredLegacy = false
      let progress: ModelRequestProgress | undefined
      const f = await fixture(t, (body, response) => {
        const isSummary = !body.messages.some(message => message.role === 'system' && message.content.includes('Fixed node contract'))
        if (isSummary) {
          if (++summaryAttempts === 1) {
            response.writeHead(400, { 'Content-Type': 'application/json' })
            response.end(JSON.stringify({ error: { message: 'Invalid summary request' } }))
          } else answer(response, 'Summary of prior findings and outstanding work.')
        } else if (++normalAttempts === 1) answer(response, 'Earlier findings. '.repeat(5_000))
        else if (normalAttempts === 2) {
          response.writeHead(400, { 'Content-Type': 'application/json' })
          response.end(JSON.stringify({ error: { message: 'maximum context length exceeded' } }))
        } else answer(response, 'Done')
      }, async kind => {
        progress = advanceModelRequestProgress(progress, kind, restoredLegacy ? 'since-resume' : undefined)
        return progress
      })
      await f.session.prompt('Gather findings.')
      await f.session.prompt('Complete the node.')
      assert.deepEqual(f.kinds, ['execution', 'execution', 'compaction'])
      if (legacy) { progress = undefined; restoredLegacy = true }
      await f.reopen()
      await f.session.prompt('Continue interrupted work.')
      await f.session.prompt('Apply the delivery correction.')
      assert.deepEqual(f.kinds, ['execution', 'execution', 'compaction', 'compaction', 'execution', 'execution'])
      assert.equal(f.progress()?.executionRounds, legacy ? 2 : 4)
      for (const [index, round] of (legacy ? [1, 2] : [3, 4]).entries()) {
        const system = f.requests[index + 4]!.messages.find(message => message.role === 'system')!.content
        assert.ok(system.includes(`第 ${round} 次执行模型请求`))
        assert.equal(system.split('【当前节点执行情况】').length, 2)
        assert.match(system, /Fixed node contract/)
        assert.match(system, /不得因为请求次数增加/)
        if (legacy) {
          assert.match(system, /自恢复统计起点以来/)
          assert.match(system, /此前执行次数未记录/)
        } else assert.doesNotMatch(system, /此前执行次数未记录/)
      }
      for (const index of [2, 3]) assert.doesNotMatch(f.requests[index]!.messages.find(message => message.role === 'system')!.content, /【当前节点执行情况】/)
    })
  }

  for (const status of [429, 503]) {
    it(`reuses the execution round after ${status} and advances after the next tool result`, { timeout: 30_000 }, async t => {
      let attempt = 0
      const f = await fixture(t, (_body, response, root) => {
        attempt++
        if (attempt === 2) {
          response.writeHead(status, { 'Content-Type': 'application/json', 'Retry-After': '0' })
          response.end(JSON.stringify({ error: { message: 'Try again', type: 'server_error' } }))
        } else if (attempt === 1 || attempt === 3) {
          response.writeHead(200, { 'Content-Type': 'text/event-stream' })
          chunk(response, { role: 'assistant', tool_calls: [{ index: 0, id: `read-${attempt}`, type: 'function',
            function: { name: 'read', arguments: JSON.stringify({ path: join(root, `${attempt}.txt`) }) } }] })
          chunk(response, {}, 'tool_calls')
          endResponse(response)
        } else answer(response, 'Done')
      })
      await writeFile(join(f.root, '1.txt'), 'First result')
      await writeFile(join(f.root, '3.txt'), 'New useful result')
      await f.session.prompt('Read both files and complete the node.')
      assert.deepEqual(f.kinds, ['execution', 'execution', 'retry', 'execution'])
      assert.deepEqual(f.progress(), { executionRounds: 3, requestAttempts: 4, executionRetries: 1, compactionAttempts: 0 })
      const inputs = f.traces.filter(record => record.kind === 'input')
      assert.equal(inputs.length, 4)
      assert.match(inputs[1].text, /First result/)
      assert.match(inputs[3].text, /New useful result/)
      assert.deepEqual(f.logs.filter(record => record.message === 'model request overview').map(record => record.fields.requestNumber), [1, 2, 3, 4])
      for (const [index, round] of [1, 2, 2, 3].entries()) {
        const system = f.requests[index]!.messages.find(message => message.role === 'system')!.content
        assert.ok(system.includes(`第 ${round} 次执行模型请求`))
        assert.equal(system.split('【当前节点执行情况】').length, 2)
        assert.match(system, /不得因为请求次数增加/)
      }
    })
  }

  it('retries an interrupted response stream using the persisted execution count', { timeout: 30_000 }, async t => {
    const f = await fixture(t, (_body, response) => {
      if (f.requests.length === 1) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        chunk(response, { role: 'assistant' })
        setTimeout(() => response.destroy(), 10)
      } else answer(response, 'Recovered result')
    })
    await f.session.prompt('Complete the node.')
    assert.equal(f.requests.length, 2)
    assert.deepEqual(f.kinds, ['execution', 'retry'])
    assert.deepEqual(f.progress(), { executionRounds: 1, requestAttempts: 2, executionRetries: 1, compactionAttempts: 0 })
  })

  it('waits for persisted counters before sending a request', { timeout: 30_000 }, async t => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    t.after(release)
    const f = await fixture(t, (_body, response) => answer(response, 'Done'), async () => {
      entered()
      await gate
      return advanceModelRequestProgress(undefined, 'execution')
    })
    const pending = f.session.prompt('Complete the node.')
    await started
    assert.equal(f.requests.length, 0)
    release()
    await pending
    assert.equal(f.requests.length, 1)
  })

  it('does not send after cancellation while counters are being saved', { timeout: 30_000 }, async t => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    t.after(release)
    const f = await fixture(t, (_body, response) => answer(response, 'Must not happen'), async () => {
      entered()
      await gate
      return advanceModelRequestProgress(undefined, 'execution')
    })
    const pending = f.session.prompt('Complete the node.')
    await started
    const cancelling = f.session.abort()
    release()
    await cancelling
    await pending
    assert.equal(f.requests.length, 0)
    assert.equal(f.progress()?.executionRounds, 1)
  })

  it('never sends a request or retries after counter storage fails', { timeout: 30_000 }, async t => {
    const f = await fixture(t, (_body, response) => answer(response, 'Must not happen'), async () => { throw new Error('ENOSPC') })
    await assert.rejects(f.session.prompt('Complete the node.'), /计数保存失败/)
    assert.equal(f.requests.length, 0)
    assert.deepEqual(f.kinds, ['execution'])
    await assert.rejects(f.session.prompt('Continue'), /计数保存失败/)
    assert.deepEqual(f.kinds, ['execution'])
    assert.ok(f.logs.some(record => record.message === 'model request preparation failed'
      && record.fields.errorCode === 'PERSISTENCE_ERROR' && record.fields.stage === 'persist'))
  })

  it('reports invalid counter state separately without provider I/O or repair retries', { timeout: 30_000 }, async t => {
    const f = await fixture(t, (_body, response) => answer(response, 'Must not happen'), async () => {
      throw new AppError('INVALID_STATE', { message: 'private diagnostic body' })
    })
    await assert.rejects(f.session.prompt('Complete the node.'), /计数状态无效/)
    await assert.rejects(f.session.prompt('Continue'), /计数状态无效/)
    assert.equal(f.requests.length, 0)
    assert.deepEqual(f.kinds, ['execution'])
    assert.ok(f.logs.some(record => record.message === 'model request preparation failed'
      && record.fields.errorCode === 'INVALID_STATE' && record.fields.requestKind === 'execution'))
    assert.doesNotMatch(JSON.stringify(f.logs), /private diagnostic body/)
  })

  for (const overflow of [
    undefined,
    "Requested token count exceeds the model's maximum context length of 8192 tokens.",
    'Your input exceeds the context window of this model.',
    'The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)',
    'The input token count (1196265) exceeds the maximum number of tokens allowed (1048575). Reduce max_tokens.',
    'Prompt has 9350 tokens, but the configured context size is 8192 tokens',
    'the request exceeds the available context size, try increasing it',
    'prompt too long; exceeded max context length by 105 tokens',
    'Your request exceeded model token limit: 8192 (requested: 9000)',
  ]) {
    it(`counts compaction retries separately ${overflow ? 'and preserves the overflowed round: ' + overflow : 'before a new execution round'}`, { timeout: 45_000 }, async t => {
      let normalAttempts = 0
      let compactionAttempts = 0
      const f = await fixture(t, (body, response) => {
        const isSummary = !body.messages.some(message => message.role === 'system' && message.content.includes('Fixed node contract'))
        if (isSummary) {
          if (++compactionAttempts === 1) {
            response.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '0' })
            response.end(JSON.stringify({ error: { message: 'Service unavailable' } }))
          } else answer(response, 'Summary: preserve the node goal, useful findings and required final files.')
        } else if (++normalAttempts === 1) {
          answer(response, 'Earlier useful findings. '.repeat(5_000))
        } else if (normalAttempts === 2 && overflow) {
          response.writeHead(400, { 'Content-Type': 'application/json' })
          response.end(JSON.stringify({ error: { message: overflow } }))
        } else answer(response, 'Node work is complete.', normalAttempts === 2 ? 120_000 : 10)
      })
      await f.session.prompt('Gather useful findings.')
      await f.session.prompt('Complete the required node work.')
      if (!overflow) await f.session.prompt('Continue after the saved checkpoint.')
      assert.ok(compactionAttempts >= (overflow ? 1 : 2))
      assert.equal(f.progress()?.executionRounds, overflow ? 2 : 3)
      assert.equal(f.progress()?.compactionAttempts, compactionAttempts)
      assert.equal(f.kinds.filter(kind => kind === 'recovery').length, overflow ? 1 : 0)
      for (const [index, kind] of f.kinds.entries()) {
        const system = f.requests[index]!.messages.find(message => message.role === 'system')!.content
        if (kind === 'compaction') assert.doesNotMatch(system, /【当前节点执行情况】/)
        else assert.equal(system.split('【当前节点执行情况】').length, 2)
      }
    })
  }
})
