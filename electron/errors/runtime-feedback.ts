import { RUNTIME_FAILURE_EVENT, RUNTIME_FAILURE_MESSAGES, selectRuntimeRetryData, type RuntimeFailure, type RuntimeFailureCode } from '../../src/shared/runtime-feedback'
import type { TaskExecutionEvent } from '../../src/shared/types'
import type { TaskOwnerScope } from '../data/scope-path'
import { AuthenticationRequiredError } from '../common/platform/authentication-required-error'
import { AuthApiError } from '../common/platform/platform-api'
import { AppError } from './app-error'
import { transportKind } from '../common/transport-error'
import { httpFailureStatus } from '../common/error-envelope'
import { ConversationRecoveryError } from '../runtime/conversation-recovery-error'
import { ArrangementMediaRecoveryError, ImageDownloadDeferredError } from '../domain/arrangement-media-runtime'
import { LEGACY_MODEL_VALIDATION_PREFIX, SDK_CONTEXT_OVERFLOW, modelRequestFailure } from './gateway-response-error'

function failure(code: RuntimeFailureCode): RuntimeFailure { return { code, message: RUNTIME_FAILURE_MESSAGES[code] } }

// Older work records contain the former public copy. Recognize only these fixed
// messages so opening history does not turn a known failure into an unknown one.
const legacyFailures: Readonly<Record<string, RuntimeFailureCode>> = {
  '雇佣令牌认证失败次数过多，请恢复有效授权后再试。': 'MODEL_AUTH_RATE_LIMITED',
  '模型请求被拒绝，请联系平台管理员': 'REQUEST_DENIED',
  '模型服务暂时不可用，请联系平台管理员': 'SERVICE_UNAVAILABLE',
  '所选模型不可用，请联系平台管理员': 'MODEL_NOT_ALLOWED',
  '工作成果校验未通过，请联系平台管理员': 'DELIVERY_FAILED',
  '当前媒体交付暂不可用，请联系平台管理员': 'MEDIA_UNAVAILABLE',
  '图片或视频生成未成功完成，请查看原任务的具体原因；原因不明时请联系平台管理员。': 'MEDIA_GENERATION_FAILED',
  '图片或视频下载失败，自动恢复未成功，请联系平台管理员': 'MEDIA_DOWNLOAD_FAILED',
  '图片或视频任务跟踪已中断，尚未确认生成结果，请恢复原任务跟踪；持续失败请联系平台管理员，勿重复生成。': 'MEDIA_QUERY_UNAVAILABLE',
  '图片或视频已生成，但保存到交付目录失败，请联系平台管理员': 'MEDIA_DELIVERY_FAILED',
  '工作运行结果保存失败，请联系平台管理员': 'STORAGE_FAILED',
  '工作历史会话无法恢复，请联系平台管理员': 'SESSION_UNRECOVERABLE',
  '工作运行失败，请联系平台管理员': 'INTERNAL_ERROR',
}

const unrecoverableSessionMessages = new Set([
  '失败节点的历史会话记录丢失，无法继续已有上下文。',
  '失败节点的历史运行记录丢失，无法定位已有会话。',
  '失败节点的历史会话记录不完整，无法继续已有上下文。',
  '失败节点的历史会话与当前节点或工作目录不一致，无法恢复。',
  '失败节点的历史会话文件丢失、损坏或不属于当前任务，无法继续已有上下文。',
])

export function runtimeFeedback(error: unknown): RuntimeFailure {
  if (error instanceof Error) {
    if (error.message === 'ATTACHMENT_SOURCE_UNREADABLE') return failure('ATTACHMENT_SOURCE_UNREADABLE')
    if (error.message === 'ATTACHMENT_ORIGINAL_MISSING' || error.message === 'ATTACHMENT_SOURCE_CHANGED') return failure('ATTACHMENT_SOURCE_UNAVAILABLE')
    if ((error instanceof ConversationRecoveryError || error instanceof AppError) && error.code === 'SESSION_UNRECOVERABLE') return failure(error.code)
    if (error instanceof ImageDownloadDeferredError) return failure('IMAGE_DOWNLOAD_DEFERRED')
    if (error instanceof ArrangementMediaRecoveryError) {
      const codes: Record<ArrangementMediaRecoveryError['phase'], RuntimeFailureCode> = {
        submission: 'MEDIA_SUBMISSION_UNKNOWN', 'submission-rejected': 'MEDIA_SUBMISSION_REJECTED', 'image-missing-target': 'IMAGE_MISSING_TARGET',
        query: 'MEDIA_QUERY_UNAVAILABLE', generation: 'MEDIA_GENERATION_FAILED',
        expired: 'MEDIA_RESULT_EXPIRED', download: 'MEDIA_DOWNLOAD_FAILED', copy: 'MEDIA_DELIVERY_FAILED',
      }
      return failure(codes[error.phase])
    }
    // Responses wraps the OpenAI error, which may already include its HTTP status.
    const providerPrefix = /^OpenAI API error \(([45]\d{2})\):\s*/.exec(error.message)
    const providerMessage = error.message.slice(providerPrefix?.[0].length ?? 0)
    const statusPrefix = /^(?:HTTP\s+)?([45]\d{2})(?:\s+|:\s*|$)/i.exec(providerMessage)
    let publicMessage = providerMessage.slice(statusPrefix?.[0].length ?? 0)
    let sdkBody: unknown
    try {
      sdkBody = JSON.parse(publicMessage)
      if (sdkBody && typeof sdkBody === 'object' && !Array.isArray(sdkBody)) {
        const payload = 'error' in sdkBody && sdkBody.error && typeof sdkBody.error === 'object' ? sdkBody.error : sdkBody
        if ('message' in payload && typeof payload.message === 'string') publicMessage = payload.message
      }
    } catch { /* SDK errors may contain either plain text or a serialized error object. */ }
    const known = (Object.keys(RUNTIME_FAILURE_MESSAGES) as RuntimeFailureCode[]).find(code => RUNTIME_FAILURE_MESSAGES[code] === publicMessage)
    if (known) return failure(known)
    const prefix = providerPrefix ?? statusPrefix
    const status = error instanceof AuthApiError ? error.statusCode : httpFailureStatus(error) ?? (prefix ? Number(prefix[1]) : undefined)
    if ((status === 401 || status === 403) && error instanceof AuthApiError && error.error.diagnostic?.source === 'upstream') return failure('MODEL_PROVIDER_AUTH_FAILED')
    if (status === 401) return failure('AUTH_REQUIRED')
    if (status === 403) return failure('REQUEST_DENIED')
    const validation = publicMessage.startsWith(LEGACY_MODEL_VALIDATION_PREFIX)
    // Live SDK errors carry their evidence on the error object; history may only retain the serialized body.
    if (validation || error.name === 'BadRequestError' || status !== undefined && status >= 400 && status < 600) {
      // Don't match the raw HTTP-prefixed JSON again as plain text once its envelope has been decoded.
      const evidence = prefix ? { ...error, message: undefined, cause: error.cause } : error
      const request = modelRequestFailure({ httpStatus: status, body: sdkBody ?? publicMessage, error: evidence })
      if (request) return failure(request)
      if (validation || error.name === 'BadRequestError') return failure('MODEL_INVALID_REQUEST')
    }
    // The client gateway uses this fixed SDK-compatible overflow message even when a proxy wraps the status.
    if (publicMessage === SDK_CONTEXT_OVERFLOW) return failure('MODEL_CONTEXT_EXCEEDED')
    if (Object.hasOwn(legacyFailures, error.message)) return failure(legacyFailures[error.message])
    const transport = transportKind(error)
    if (transport === 'timeout') return failure('MODEL_TIMEOUT')
    if (transport === 'network' || error.name === 'APIConnectionError' || error.message === 'Connection error.') return failure('NETWORK_ERROR')
    // Pi can flatten a response-stream failure to this message without its transport cause.
    if (error.message === 'terminated' || error.message === 'OpenAI Responses stream ended before a terminal response event') {
      return failure('MODEL_RESPONSE_INTERRUPTED')
    }
    if (error instanceof AuthenticationRequiredError || error instanceof AppError && error.code === 'AUTH_REQUIRED') return failure('AUTH_REQUIRED')
    if (status === 404 && providerPrefix) return failure('SERVICE_UNAVAILABLE')
    if (typeof status === 'number' && status >= 500 && status <= 599) return failure('SERVICE_UNAVAILABLE')
    if (error instanceof AuthApiError && status === 0) return failure('NETWORK_ERROR')
    if (error instanceof AppError) {
      if (error.code === 'NETWORK_ERROR') return failure('NETWORK_ERROR')
      if (error.code === 'RATE_LIMITED') return failure('RATE_LIMITED')
      if (error.code === 'SERVICE_UNAVAILABLE') return failure('SERVICE_UNAVAILABLE')
      if (error.code === 'PERMISSION_DENIED') return failure('REQUEST_DENIED')
    }
    if ((error instanceof AppError && error.code === 'EMPLOYEE_UNAVAILABLE') ||
      ['The selected employee is no longer available.', 'Selected employee is unavailable.'].includes(error.message)) return failure('EMPLOYEE_UNAVAILABLE')
    if (error instanceof AppError && error.code === 'MODEL_NOT_ALLOWED') return failure('MODEL_NOT_ALLOWED')
    if (unrecoverableSessionMessages.has(error.message)) return failure('SESSION_UNRECOVERABLE')
    if (error.message === RUNTIME_FAILURE_MESSAGES.TOOL_LOOP_STOPPED) return failure('TOOL_LOOP_STOPPED')
    if (error.message === RUNTIME_FAILURE_MESSAGES.SIDE_EFFECT_UNCONFIRMED) return failure('SIDE_EFFECT_UNCONFIRMED')
    if (error.message === '中断时有工具操作未保存执行结果，请先核实该操作，避免重试时重复写入或提交。') return failure('SIDE_EFFECT_UNCONFIRMED')
    if (error.message === '编排媒体资产流转和最终交付尚未接通，当前节点暂不可执行。请保留已保存的媒体资产，待接入后继续，不要重新提交生成请求。') return failure('MEDIA_UNAVAILABLE')
  }
  return failure('INTERNAL_ERROR')
}

export function runtimeFailureEvent(input: { taskId: string; runId: string; subscriptionId: string; owner: TaskOwnerScope }, error: unknown): TaskExecutionEvent {
  const { owner, ...identity } = input
  return { ...identity, sequence: 0, type: RUNTIME_FAILURE_EVENT, occurredAt: Date.now(), data: { owner: { ...owner }, code: runtimeFeedback(error).code } }
}

/** Model diagnostics stay in the main-process log, including while Pi retries. */
export function sanitizeRuntimeErrorEvent(event: TaskExecutionEvent): TaskExecutionEvent {
  if (!event.data || typeof event.data !== 'object' || Array.isArray(event.data)) return event
  const data = event.data as Record<string, unknown>
  if (['session_error', 'auto_retry_start', 'auto_retry_end', 'retry_budget_exhausted'].includes(event.type)) {
    const message = runtimeFeedback(new Error(typeof data.error === 'string' ? data.error : typeof data.message === 'string' ? data.message : '')).message
    const retry = event.type === 'auto_retry_start' ? selectRuntimeRetryData({ ...data, error: message }) : undefined
    return { ...event, data: {
      ...(typeof data.attempt === 'number' ? { attempt: data.attempt } : {}),
      ...(typeof data.maxAttempts === 'number' ? { maxAttempts: data.maxAttempts } : {}),
      ...(typeof data.delayMs === 'number' && Number.isSafeInteger(data.delayMs) && data.delayMs >= 0 ? { delayMs: data.delayMs } : {}),
      ...(typeof data.success === 'boolean' ? { success: data.success } : {}),
      ...(event.type === 'session_error' ? { message } : { error: message }),
      ...retry,
    } }
  }
  if (['turn_end', 'message_end'].includes(event.type) && data.message && typeof data.message === 'object') {
    const message = data.message as Record<string, unknown>
    if (typeof message.errorMessage === 'string') return { ...event, data: { ...data,
      message: { ...message, errorMessage: runtimeFeedback(new Error(message.errorMessage)).message } } }
  }
  return event
}
