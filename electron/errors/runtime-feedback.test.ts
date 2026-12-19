import { it } from 'node:test'
import * as assert from 'node:assert/strict'
import { AuthApiError } from '../common/platform/platform-api'
import { runtimeFailureEvent, runtimeFeedback, sanitizeRuntimeErrorEvent } from './runtime-feedback'
import { RUNTIME_FAILURE_MESSAGES } from '../../src/shared/runtime-feedback'
import type { TaskExecutionEvent } from '../../src/shared/types'
import { AppError, appError } from './app-error'
import { apiDiagnosticSchema } from '../../src/shared/api-diagnostic'
import { ConversationRecoveryError } from '../runtime/conversation-recovery-error'
import { AuthenticationRequiredError } from '../common/platform/authentication-required-error'
import { ArrangementMediaRecoveryError } from '../domain/arrangement-media-runtime'

it('distinguishes media submission, tracking, generation, expiry and download failures', () => {
  for (const [phase, code] of [
    ['submission', 'MEDIA_SUBMISSION_UNKNOWN'], ['query', 'MEDIA_QUERY_UNAVAILABLE'],
    ['generation', 'MEDIA_GENERATION_FAILED'], ['expired', 'MEDIA_RESULT_EXPIRED'],
    ['download', 'MEDIA_DOWNLOAD_FAILED'], ['copy', 'MEDIA_DELIVERY_FAILED'],
  ] as const) {
    const result = runtimeFeedback(new ArrangementMediaRecoveryError(phase, new Error('private platform response')))
    assert.equal(result.code, code)
    assert.equal(runtimeFeedback(new Error(result.message)).code, code)
    assert.doesNotMatch(result.message, /private platform response/)
    if (phase === 'submission' || phase === 'query') {
      assert.match(result.message, /原任务.*勿重复生成/)
      assert.doesNotMatch(result.message, /下载失败|已生成/)
    }
  }
})

it('upgrades historical query interruption warnings without changing their failure category', () => {
  const historical = '图片或视频任务跟踪已中断，尚未确认生成结果，请恢复原任务跟踪；持续失败请联系平台管理员，勿重复生成。'
  const result = runtimeFeedback(new Error(historical))
  assert.equal(result.code, 'MEDIA_QUERY_UNAVAILABLE')
  assert.match(result.message, /查询.*中断.*任务详情/)
  assert.doesNotMatch(result.message, /尚未确认生成结果|可能继续生成|可能继续计费/)
})

it('keeps the vision restriction visible after SDK error flattening', () => {
  const message = '所选模型不支持图片输入，请选择支持图片的模型，或新建不含图片的对话。'
  for (const error of [new AppError('MODEL_NOT_ALLOWED', { message }), new Error(message)]) {
    assert.deepEqual(runtimeFeedback(error), { code: 'MODEL_VISION_UNSUPPORTED', message })
  }
  const event: TaskExecutionEvent = { taskId: 't', runId: 'r', subscriptionId: 's', sequence: 1, occurredAt: 1,
    type: 'session_error', data: { error: message } }
  assert.deepEqual(sanitizeRuntimeErrorEvent(event).data, { message })
})

it('asks to reattach unavailable local inputs instead of showing a generic run failure', () => {
  for (const reason of ['ATTACHMENT_ORIGINAL_MISSING', 'ATTACHMENT_SOURCE_CHANGED']) {
    const result = runtimeFeedback(new Error(reason))
    assert.equal(result.code, 'ATTACHMENT_SOURCE_UNAVAILABLE')
    assert.match(result.message, /重新添加/)
    assert.equal(runtimeFeedback(new Error(result.message)).code, result.code)
  }
})

it('recognizes the SDK timeout after its error class has been flattened', () => {
  for (const error of [new Error('Request timed out.'), Object.assign(new Error('private'), { name: 'APIConnectionTimeoutError' }),
    new Error('fetch failed', { cause: Object.assign(new Error('private'), { code: 'UND_ERR_BODY_TIMEOUT' }) })]) {
    assert.deepEqual(runtimeFeedback(error), { code: 'MODEL_TIMEOUT', message: '模型请求超时，请稍后重试' })
  }
  assert.equal(runtimeFeedback(new Error('some unrelated Request timed out. text')).code, 'INTERNAL_ERROR')
})

it('distinguishes transport, HTTP and unknown failures without guessing authentication or expiry', () => {
  assert.equal(runtimeFeedback(new Error('Connection error.')).code, 'NETWORK_ERROR')
  assert.equal(runtimeFeedback(Object.assign(new Error('private'), { code: 'ECONNRESET' })).code, 'NETWORK_ERROR')
  for (const [status, code] of [[401, 'AUTH_REQUIRED'], [403, 'REQUEST_DENIED'], [429, 'RATE_LIMITED'], [503, 'SERVICE_UNAVAILABLE']] as const) {
    const result = runtimeFeedback(new AuthApiError({ statusCode: status, message: 'private upstream response' }))
    assert.equal(result.code, code)
    assert.doesNotMatch(result.message, /private|过期|停用/)
  }
  assert.equal(runtimeFeedback(new Error('private stack /secret')).message, '工作运行失败，客户端没有取得更具体的原因，请重试并保留发生时间，便于排查。')
})

it('keeps live SDK errors, platform diagnostics and serialized HTTP failures consistent', () => {
  for (const [status, detail, code] of [
    [402, { code: 'PAYMENT_REQUIRED' }, 'MODEL_PAYMENT_REQUIRED'],
    [502, { code: 'provider_payment_required', message: '额度不足' }, 'MODEL_QUOTA_EXCEEDED'],
    [429, { code: 'GATEWAY_AUTH_RATE_LIMIT_EXCEEDED' }, 'MODEL_AUTH_RATE_LIMITED'],
    [429, { rule: 'member-concurrency' }, 'MODEL_CONCURRENCY_LIMIT'],
    [502, { status: 413, message: 'maximum context length exceeded' }, 'MODEL_REQUEST_TOO_LARGE'],
    [503, { status: 504, code: 'context_length_exceeded' }, 'MODEL_TIMEOUT'],
    [400, { code: 'unsupported_parameter' }, 'MODEL_UNSUPPORTED_PARAMETER'],
    [502, { request: { status: 402 }, message: 'private' }, 'SERVICE_UNAVAILABLE'],
    [503, { request: { message: 'Invalid tool schema' } }, 'SERVICE_UNAVAILABLE'],
    [429, { request: { message: '余额不足' } }, 'RATE_LIMITED'],
  ] as const) {
    const body = { error: detail }
    for (const error of [Object.assign(new Error('private'), { status, ...body }),
      Object.assign(new Error('private'), { statusCode: String(status), body }),
      new AuthApiError({ statusCode: status, message: 'private', diagnostic: apiDiagnosticSchema.parse({ body }) }),
      new Error(`HTTP ${status}: ${JSON.stringify(body)}`)]) {
      assert.deepEqual(runtimeFeedback(error), { code, message: RUNTIME_FAILURE_MESSAGES[code] })
    }
  }
  assert.equal(runtimeFeedback(new Error('402')).code, 'MODEL_PAYMENT_REQUIRED')
  assert.equal(runtimeFeedback(Object.assign(new Error('private'), { status: 429, code: 'GATEWAY_AUTH_RATE_LIMIT_EXCEEDED' })).code, 'MODEL_AUTH_RATE_LIMITED')
  assert.equal(runtimeFeedback(Object.assign(new Error('private'), { status: 403, error: { status: 402 } })).code, 'REQUEST_DENIED')
  assert.equal(runtimeFeedback(new Error('private', { cause: { status: 402 } })).code, 'INTERNAL_ERROR')
})

it('maps Responses SDK status prefixes and only forwards controlled validation feedback', () => {
  for (const [status, code] of [
    [401, 'AUTH_REQUIRED'], [403, 'REQUEST_DENIED'], [404, 'SERVICE_UNAVAILABLE'], [413, 'MODEL_REQUEST_TOO_LARGE'],
    [429, 'RATE_LIMITED'], [503, 'SERVICE_UNAVAILABLE'],
  ] as const) {
    const error = new Error('OpenAI API error (' + status + '): {"message":"private upstream response"}')
    assert.deepEqual(runtimeFeedback(error), { code, message: RUNTIME_FAILURE_MESSAGES[code] })
  }
  const message = '模型请求参数无效：工具定义不符合要求'
  const error = new Error('OpenAI API error (400): ' + JSON.stringify({ message }))
  assert.deepEqual(runtimeFeedback(error), { code: 'MODEL_INVALID_REQUEST', message: RUNTIME_FAILURE_MESSAGES.MODEL_INVALID_REQUEST })
  const wrapped = new Error('OpenAI API error (400): 400 {"error":{"message":"Invalid schema for function privateTool"}}')
  assert.deepEqual(runtimeFeedback(wrapped), { code: 'MODEL_TOOL_SCHEMA_INCOMPATIBLE', message: RUNTIME_FAILURE_MESSAGES.MODEL_TOOL_SCHEMA_INCOMPATIBLE })
})

const streamTerminations = ['terminated', 'OpenAI Responses stream ended before a terminal response event']

it('recognizes a flattened response termination without guessing unrelated failures', () => {
  for (const message of streamTerminations) {
    assert.deepEqual(runtimeFeedback(new Error(message)), {
      code: 'MODEL_RESPONSE_INTERRUPTED', message: '模型响应中断，请稍后重试',
    })
  }
  assert.equal(runtimeFeedback(new Error('模型响应中断，请稍后重试')).code, 'MODEL_RESPONSE_INTERRUPTED')
  for (const message of ['process terminated with exit code 1', 'unterminated string', 'Request was aborted',
    '404 local file missing', 'Other stream ended before a terminal response event']) {
    assert.equal(runtimeFeedback(new Error(message)).code, 'INTERNAL_ERROR')
  }
})

it('preserves controlled gateway feedback after SDK serializes an upstream 401 error body', () => {
  for (const code of ['MODEL_PROVIDER_AUTH_FAILED', 'SERVICE_UNAVAILABLE'] as const) {
    const message = RUNTIME_FAILURE_MESSAGES[code]
    assert.equal(runtimeFeedback(new Error(`401: ${JSON.stringify({ message })}`)).code, code)
    assert.equal(runtimeFeedback(new Error(`401 ${message}`)).code, code)
  }
  assert.equal(runtimeFeedback(new Error('401: {"message":"Invalid token"}')).code, 'AUTH_REQUIRED')
  assert.equal(runtimeFeedback(new Error('401 maximum context length exceeded')).code, 'AUTH_REQUIRED')
  assert.equal(runtimeFeedback(new Error('403 maximum context length exceeded')).code, 'REQUEST_DENIED')
  assert.equal(runtimeFeedback(Object.assign(new Error('private'), { status: 502, computeStatus: 401 })).code, 'MODEL_PROVIDER_AUTH_FAILED')
})

it('turns a rejected model request body into actionable public feedback after SDK flattening', () => {
  const message = RUNTIME_FAILURE_MESSAGES.MODEL_REQUEST_TOO_LARGE
  const flattened = new Error('413: {"message":"request entity too large"}')
  for (const error of [flattened, new Error(message), new AuthApiError({ statusCode: 413, message: 'PRIVATE' }),
    Object.assign(new Error('PRIVATE'), { status: 413 })]) {
    assert.deepEqual(runtimeFeedback(error), { code: 'MODEL_REQUEST_TOO_LARGE', message })
  }
  assert.equal(runtimeFeedback(new Error('request entity too large')).code, 'INTERNAL_ERROR')
  const identity = { taskId: 't', runId: 'r', subscriptionId: 's' }
  const owner = { memberId: 'm', enterpriseId: 'e' }
  assert.deepEqual(runtimeFailureEvent({ ...identity, owner }, flattened).data, { owner, code: 'MODEL_REQUEST_TOO_LARGE' })
  const event: TaskExecutionEvent = { ...identity, sequence: 1, occurredAt: 1, type: 'session_error', data: { error: flattened.message } }
  assert.deepEqual(sanitizeRuntimeErrorEvent(event).data, { message })
})

it('translates model validation without exposing unrecognized parameter values or tool identities', () => {
  for (const [message, code] of [
    ['400 {"code":"context_length_exceeded","message":"private input"}', 'MODEL_CONTEXT_EXCEEDED'],
    ['400 {"error":{"code":"context_length_exceeded","message":"private input"}}', 'MODEL_CONTEXT_EXCEEDED'],
    ["400 This model's maximum context length is 8192 tokens.", 'MODEL_CONTEXT_EXCEEDED'],
    ['400 Invalid JSON schema for response_format privateName', 'MODEL_OUTPUT_SCHEMA_INVALID'],
    ['400 Invalid JSON schema: private message', 'MODEL_INVALID_REQUEST'],
    ['422 Unsupported parameter: privateTool', 'MODEL_UNSUPPORTED_PARAMETER'],
    ['503 模型请求参数无效：Invalid schema for function privateTool', 'MODEL_TOOL_SCHEMA_INCOMPATIBLE'],
    ['503 模型请求参数无效：private diagnostic token', 'MODEL_INVALID_REQUEST'],
  ] as const) {
    assert.deepEqual(runtimeFeedback(new Error(message)), { code, message: RUNTIME_FAILURE_MESSAGES[code] })
  }
  assert.equal(runtimeFeedback(new Error('private log mentioning unsupported parameter')).code, 'INTERNAL_ERROR')
  const upstream = new AuthApiError({ statusCode: 403, message: 'private diagnostic', diagnostic: { source: 'upstream' } })
  assert.equal(runtimeFeedback(upstream).code, 'MODEL_PROVIDER_AUTH_FAILED')
})

for (const error of streamTerminations) it(`uses the interrupted response message for retry and session events after "${error}"`, () => {
  for (const type of ['session_error', 'auto_retry_start', 'auto_retry_end', 'retry_budget_exhausted']) {
    const event: TaskExecutionEvent = { taskId: 't', runId: 'r', subscriptionId: 's', sequence: 1, occurredAt: 1,
      type, data: { error, attempt: 3, success: false } }
    const safe = sanitizeRuntimeErrorEvent(event)
    assert.deepEqual(safe.data, {
      attempt: 3, success: false,
      ...(type === 'auto_retry_start' ? { reasonCode: 'MODEL_RESPONSE_INTERRUPTED' } : {}),
      ...(type === 'session_error' ? { message: '模型响应中断，请稍后重试' } : { error: '模型响应中断，请稍后重试' }),
    })
    assert.equal((event.data as { error: string }).error, error)
  }
})

it('preserves verified SDK HTTP prefixes and typed application reasons after worker normalization', () => {
  for (const [status, code] of [[401, 'AUTH_REQUIRED'], [403, 'REQUEST_DENIED'], [429, 'RATE_LIMITED'], [503, 'SERVICE_UNAVAILABLE']] as const) {
    assert.equal(runtimeFeedback(new Error(`${status} private provider body`)).code, code)
    assert.equal(runtimeFeedback(new Error(`${status}: private provider body`)).code, code)
  }
  assert.equal(runtimeFeedback(new Error('index 503 is out of bounds')).code, 'INTERNAL_ERROR')
  assert.equal(runtimeFeedback(appError('NETWORK_ERROR')).code, 'NETWORK_ERROR')
  assert.equal(runtimeFeedback(appError('RATE_LIMITED')).code, 'RATE_LIMITED')
})

it('keeps safe persisted messages stable and removes intermediate SDK diagnostics', () => {
  assert.equal(runtimeFeedback(new Error('模型请求超时，请稍后重试')).code, 'MODEL_TIMEOUT')
  for (const type of ['session_error', 'auto_retry_start', 'auto_retry_end', 'retry_budget_exhausted']) {
    const event: TaskExecutionEvent = { taskId: 't', runId: 'r', subscriptionId: 's', sequence: 1, occurredAt: 1,
      type, data: { error: 'private response', message: 'private response', attempt: 1, success: false } }
    const safe = sanitizeRuntimeErrorEvent(event)
    assert.doesNotMatch(JSON.stringify(safe), /private/)
    assert.equal((safe.data as { attempt: number }).attempt, 1)
  }
})

it('recognizes previous public failure messages when reading existing work records', () => {
  for (const [message, code] of [
    ['模型请求被拒绝，请联系平台管理员', 'REQUEST_DENIED'],
    ['工作运行结果保存失败，请联系平台管理员', 'STORAGE_FAILED'],
    ['工作历史会话无法恢复，请联系平台管理员', 'SESSION_UNRECOVERABLE'],
    ['图片或视频已生成，但保存到交付目录失败，请联系平台管理员', 'MEDIA_DELIVERY_FAILED'],
  ] as const) {
    const result = runtimeFeedback(new Error(message))
    assert.equal(result.code, code)
    assert.notEqual(result.message, message)
    assert.equal(runtimeFeedback(new Error(result.message)).code, code)
  }
})

it('uses safe reasons for recovery, authorization and service failures', () => {
  for (const [error, code] of [
    [new AuthenticationRequiredError(), 'AUTH_REQUIRED'],
    [new AuthApiError({ statusCode: 0, message: 'private' }), 'NETWORK_ERROR'],
    [Object.assign(new Error('private'), { status: 504 }), 'MODEL_TIMEOUT'],
    [appError('PERMISSION_DENIED'), 'REQUEST_DENIED'],
    [appError('SERVICE_UNAVAILABLE'), 'SERVICE_UNAVAILABLE'],
    [appError('EMPLOYEE_UNAVAILABLE'), 'EMPLOYEE_UNAVAILABLE'],
    [appError('MODEL_NOT_ALLOWED'), 'MODEL_NOT_ALLOWED'],
    [appError('SESSION_UNRECOVERABLE'), 'SESSION_UNRECOVERABLE'],
    [new ConversationRecoveryError('SESSION_UNRECOVERABLE', 'private'), 'SESSION_UNRECOVERABLE'],
    [new Error('The selected employee is no longer available.'), 'EMPLOYEE_UNAVAILABLE'],
    [new Error('失败节点的历史会话记录丢失，无法继续已有上下文。'), 'SESSION_UNRECOVERABLE'],
    [new Error('中断时有工具操作未保存执行结果，请先核实该操作，避免重试时重复写入或提交。'), 'SIDE_EFFECT_UNCONFIRMED'],
    [new Error('编排媒体资产流转和最终交付尚未接通，当前节点暂不可执行。请保留已保存的媒体资产，待接入后继续，不要重新提交生成请求。'), 'MEDIA_UNAVAILABLE'],
    [null, 'INTERNAL_ERROR'],
    [{ message: 'Request timed out.' }, 'INTERNAL_ERROR'],
  ] as const) assert.equal(runtimeFeedback(error).code, code)
})

it('replaces internal SDK message error diagnostics without mutating the event', () => {
  const event: TaskExecutionEvent = { taskId: 't', runId: 'r', subscriptionId: 's', sequence: 1, occurredAt: 1,
    type: 'turn_end', data: { message: { role: 'assistant', errorMessage: 'private' } } }
  assert.doesNotMatch(JSON.stringify(sanitizeRuntimeErrorEvent(event)), /private/)
  assert.match(JSON.stringify(event), /private/)
  assert.equal(sanitizeRuntimeErrorEvent({ ...event, data: null }).data, null)
  const textEvent = { ...event, type: 'text_delta', data: { text: 'normal response' } }
  assert.equal(sanitizeRuntimeErrorEvent(textEvent), textEvent)
})
