/**
 * electron/errors/error-mapper.ts — unknown -> IPC 信封的唯一映射点
 *
 * 所有跨边界错误都在这里统一为渲染进程可识别的错误信封，避免不同入口各自决定
 * 错误码、文案和状态码。
 *
 * 这里需要 instanceof 才能读到各错误类的字段（AuthApiError.statusCode、
 * ConversationRecoveryError.code），所以本模块显式依赖这些错误类；错误定义仍留在
 * 各自所属层，映射逻辑集中在这里。
 */
import { AuthApiError } from '../common/platform/platform-api'
import { LoginFeedbackError } from '../common/platform/login-error'
import { LOGIN_FEEDBACK, type LoginFeedbackReason } from '../../src/shared/login-feedback'
import { KnowledgeApiError } from '../common/platform/knowledge-api'
import { AuthenticationRequiredError } from '../common/platform/authentication-required-error'
import { ConversationRecoveryError } from '../runtime/conversation-recovery-error'
import {
  InvalidTaskTransitionError,
  TaskAdmissionError,
  TaskPersistenceError,
  TaskScopeError,
} from '../runtime/task-manager'
import { describeError } from '../common/redact'
import type { AuthError } from '../../src/shared/types'
import { AppError } from './app-error'
import { UploadLimitError } from './upload-limit-error'
import { ERROR_CODES, isErrorCode, type ErrorCode } from './error-codes'
import { operationFeedback } from './operation-feedback'
import type { FeedbackOperation } from '../../src/shared/arrangement-feedback'
import { isMediaSpecError, type MediaSpecFailureContext } from '../../src/shared/media-spec-contract'
import { mediaSpecToolFailureFrom } from './media-tool-error'
import { transportKind } from '../common/transport-error'
import { safeApiDiagnostic } from '../common/platform/api-diagnostic'
import type { ApiDiagnostic } from '../../src/shared/api-diagnostic'
import { ATTACHMENT_MAX_FILE_MIB } from '../../src/shared/attachment-contracts'
import { platformDiagnosticMessage } from './platform-diagnostic-feedback'

/** Popup copy stays separate from optional sanitized transport evidence. */
export interface IpcErrorEnvelope extends MediaSpecFailureContext {
  code: ErrorCode
  message: string
  statusCode: number
  retryable?: boolean
  platformCode?: string
  requestId?: string
  retryAfterMs?: number
  maxBytes?: number
  limitScope?: 'file' | 'request'
  reason?: LoginFeedbackReason
  diagnostic?: ApiDiagnostic
}

export interface IpcFailure {
  success: false
  error: IpcErrorEnvelope
}

const SAFE_STORAGE = /safeStorage|secure storage|persist credentials/i

const ATTACHMENT_ERRORS: Readonly<Record<string, readonly [ErrorCode, string]>> = {
  ATTACHMENT_TOO_LARGE: ['INVALID_ARGUMENT', `单个附件不能超过 ${ATTACHMENT_MAX_FILE_MIB} MiB。`],
  ATTACHMENT_TOTAL_TOO_LARGE: ['INVALID_ARGUMENT', '每条消息最多添加 128 个附件，需直接保存的附件合计不能超过 100 MiB。'],
  ATTACHMENT_EMPTY: ['INVALID_ARGUMENT', '附件为空，请重新选择文件。'],
  WECHAT_TRANSCRIPT_INVALID: ['INVALID_ARGUMENT', '无法读取微信聊天记录，请从微信重新分享。'],
  WECHAT_TRANSCRIPT_MISSING: ['INVALID_ARGUMENT', '未找到聊天正文，请从微信重新分享。'],
  WECHAT_TRANSCRIPT_EMPTY_ATTACHMENT: ['INVALID_ARGUMENT', '微信分享中包含空文件，未加入任何内容。请删除空文件后重新分享。'],
  WECHAT_TRANSCRIPT_TOO_LARGE: ['INVALID_ARGUMENT', '微信聊天记录超过导入上限，请分批分享。'],
  WECHAT_TRANSCRIPT_EXPIRED: ['INVALID_STATE', '微信聊天记录预览已失效，请从微信重新分享。'],
  ATTACHMENT_DISK_FULL: ['INVALID_STATE', '保存附件的磁盘空间不足，请释放空间后重试。'],
  ATTACHMENT_STORAGE_FULL: ['INVALID_STATE', '附件副本空间不足，请在设置的「文件与存储」中清理副本或调高容量上限。'],
  STORAGE_LAYOUT_INVALID: ['INVALID_STATE', '存储配置格式异常或版本不兼容，请更新客户端或联系平台管理员。'],
  STORAGE_LAYOUT_UNAVAILABLE: ['INVALID_STATE', '无法读取存储配置，请检查目录权限后重试。'],
  STORAGE_DIRECTORY_INVALID: ['INVALID_STATE', '存储位置不可用，请选择可读写的本地文件夹。'],
  STORAGE_OVERRIDE_UNAVAILABLE: ['INVALID_STATE', '自定义位置不可用，请恢复连接，或取消勾选「保留自定义位置」后重新确认。'],
  STORAGE_LAYOUT_ACTIVE: ['INVALID_STATE', '已启用统一存储位置，请在高级设置中更改目录。'],
  ATTACHMENT_STORAGE_UNAVAILABLE: ['INVALID_STATE', '附件存储不可用，请检查存储目录和读写权限。'],
  ATTACHMENT_INDEX_INVALID: ['INVALID_STATE', '附件副本索引格式异常或版本不兼容，请更新客户端或联系平台管理员。'],
  ATTACHMENT_MANIFEST_INVALID: ['INVALID_STATE', '无法完整读取历史附件清单，已保留原文件和备份。请检查存储目录或联系平台管理员。'],
  ATTACHMENT_ORIGINAL_MISSING: ['NOT_FOUND', '原文件已变化、移动、删除或暂时不可用，请检查文件后重新添加。'],
  ATTACHMENT_SOURCE_UNREADABLE: ['PERMISSION_DENIED', '无法读取附件，请检查文件访问权限，或关闭占用文件的程序后重试。'],
  ATTACHMENT_FOLDER_UNAVAILABLE: ['INVALID_ARGUMENT', '找不到或无法读取该文件夹，请检查路径和访问权限。'],
  ATTACHMENT_FOLDER_CHANGED: ['CONFLICT', '文件夹或选中的素材已变化，请重新查看并选择。'],
  ATTACHMENT_FOLDER_PREVIEW_EXPIRED: ['INVALID_STATE', '素材清单已失效，请重新查看并选择。'],
  ATTACHMENT_SOURCE_CHANGED: ['CONFLICT', '附件在读取时发生变化，请重新选择。'],
  ATTACHMENT_NOT_REGULAR_FILE: ['INVALID_ARGUMENT', '请选择本地普通文件，目录和链接不能作为附件。'],
  ATTACHMENT_IMAGE_SIGNATURE_INVALID: ['INVALID_ARGUMENT', '图片内容无效，请重新保存图片后添加。'],
  ATTACHMENT_MEDIA_TYPE_MISMATCH: ['INVALID_ARGUMENT', '图片格式与内容不符，请重新选择。'],
  ATTACHMENT_SESSION_EXPIRED: ['INVALID_STATE', '附件导入会话已过期，请重新添加附件。'],
  ATTACHMENT_SESSION_NOT_FOUND: ['NOT_FOUND', '附件导入会话不可用，请重新添加附件。'],
  ATTACHMENT_NOT_FOUND: ['NOT_FOUND', '附件已移除，请重新添加。'],
  ATTACHMENT_REVISION_CONFLICT: ['CONFLICT', '附件列表已更新，请刷新后重试。'],
  ATTACHMENT_REFERENCE_INVALID: ['INVALID_STATE', '附件引用已失效，请重新添加并绑定附件。'],
  ATTACHMENT_TARGET_MISMATCH: ['INVALID_STATE', '附件属于其他输入，请在当前输入中重新添加。'],
  ATTACHMENT_INTEGRITY_MISMATCH: ['INVALID_STATE', '附件快照已损坏，请重新添加附件。'],
  ATTACHMENT_PREVIEW_UNSUPPORTED: ['INVALID_ARGUMENT', '该附件格式不支持预览。'],
  ATTACHMENT_TASK_SNAPSHOT_CONFLICT: ['CONFLICT', '本轮附件已确认，请重新提交当前输入。'],
}

function envelope(code: ErrorCode, message?: string): IpcErrorEnvelope {
  const spec = ERROR_CODES[code]
  return {
    code,
    message: message ?? spec.message,
    statusCode: spec.status,
    ...(spec.retryable ? { retryable: true } : {}),
  }
}

function mapAuthApiError(error: AuthApiError): IpcErrorEnvelope {
  if (error.isNetworkError && error.statusCode === 0) return envelope('NETWORK_ERROR', transportKind(error) === 'timeout' ? '网络连接超时，请稍后重试。' : undefined)
  if (error.statusCode === 408) return envelope('NETWORK_ERROR', '网络连接超时，请稍后重试。')
  if (error.resource === 'skills' && error.statusCode === 409 && error.error.diagnostic?.source !== 'upstream'
    && error.error.diagnostic?.code === 'SKILL_ARTIFACT_BLOCKED') {
    const body = error.error.diagnostic.body
    const top = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
    const nested = top.error && typeof top.error === 'object' && !Array.isArray(top.error) ? top.error : top
    const reasons: Record<string, string> = { INVALID_ENTRY: '技能入口文件无效', PACKAGE_REQUIRED: '此技能需要完整技能包',
      PACKAGE_UNAVAILABLE: '技能包暂不可用', PACKAGE_CONTENT_MISMATCH: '技能包内容与批准版本不一致' }
    const reason = typeof nested.reason === 'string' && Object.hasOwn(reasons, nested.reason) ? reasons[nested.reason] : '技能包暂不允许安装'
    return envelope('INVALID_STATE', `${reason}，请联系平台管理员。`)
  }
  // 技能缺失要与"伙伴不存在"区分开：前者管理员发布一下就能好，后者不能。
  if ([401, 403].includes(error.statusCode) && error.error.diagnostic?.source === 'upstream') {
    return envelope('SERVICE_UNAVAILABLE', '上游服务拒绝了访问凭据或授权，请联系平台管理员。')
  }
  if (error.isUnauthorized) return envelope('INVALID_CREDENTIALS')
  if (error.statusCode === 403) return envelope('PERMISSION_DENIED', '当前操作请求被拒绝，请检查账号权限；如需帮助，请联系平台管理员。')
  if (error.statusCode === 404) return envelope('NOT_FOUND')
  if (error.statusCode === 429) return { ...envelope('RATE_LIMITED'), ...(error.error.retryAfterMs ? { retryAfterMs: error.error.retryAfterMs } : {}) }
  if (error.statusCode >= 500) return envelope('SERVICE_UNAVAILABLE')
  if (error.statusCode === 400 || error.statusCode === 422) return envelope('INVALID_ARGUMENT')
  if (error.statusCode === 409) return envelope('CONFLICT', '当前操作与平台状态冲突，请刷新后重试。')
  return envelope('INTERNAL_ERROR')
}

/**
 * 唯一映射点。任何 handler 的 catch 都只调它，不再手写 `{ success: false, error: {...} }`。
 *
 * `authenticated` 区分同一个 401 的两种含义：登录接口需要按明确响应识别验证失败，
 * 已登录之后是"会话过期，请重新登录"。原来 authError / taskError 各自处理，
 * 结果是同一个错误在两条路径上给出不同的码。
 */
export function toEnvelope(error: unknown, context: { authenticated?: boolean; feedbackOperation?: FeedbackOperation } = {}): IpcErrorEnvelope {
  if (error instanceof UploadLimitError) {
    return { code: error.code, message: error.userMessage, statusCode: error.statusCode,
      platformCode: error.businessCode, ...error.limit, diagnostic: safeApiDiagnostic(error.diagnostic) }
  }
  if (error instanceof Error && !(error instanceof AppError) && Object.hasOwn(ATTACHMENT_ERRORS, error.message)) {
    const [code, message] = ATTACHMENT_ERRORS[error.message]
    return envelope(code, message)
  }
  const result = mapEnvelope(error, context)
  const diagnostic = safeApiDiagnostic(error instanceof AuthApiError ? error.error.diagnostic
    : error instanceof AppError || error instanceof KnowledgeApiError ? error.diagnostic : undefined)
  if (diagnostic) {
    result.diagnostic = diagnostic
    if (diagnostic.sepRequestId) result.requestId = diagnostic.sepRequestId
    if (diagnostic.retryable !== undefined) result.retryable = diagnostic.retryable
  }
  if (error instanceof AuthApiError) {
    result.statusCode = error.statusCode
    if (error.error.retryAfterMs !== undefined) result.retryAfterMs = error.error.retryAfterMs
  }
  const publicResult = context.feedbackOperation ? { ...result, ...operationFeedback(error, context.feedbackOperation, result) } : result
  if (error instanceof KnowledgeApiError || error instanceof AuthApiError && error.resource !== 'login') {
    const message = platformDiagnosticMessage(diagnostic, error.statusCode)
    if (message) return { ...publicResult, message }
    if (error instanceof KnowledgeApiError && error.platformMessage) return { ...publicResult, message: error.platformMessage }
  }
  return publicResult
}

function mapEnvelope(error: unknown, context: { authenticated?: boolean }): IpcErrorEnvelope {
  if (error instanceof LoginFeedbackError) return { ...LOGIN_FEEDBACK[error.reason], reason: error.reason }
  if (error instanceof KnowledgeApiError) {
    const status = error.statusCode
    const code: ErrorCode = error.diagnostic?.source === 'upstream' ? 'SERVICE_UNAVAILABLE' : status === 401 ? 'AUTH_REQUIRED' : status === 403 ? 'PERMISSION_DENIED'
      : status === 404 ? 'NOT_FOUND' : status === 429 ? 'RATE_LIMITED' : status === 0 || status === 408 ? 'NETWORK_ERROR'
      : status >= 500 ? 'SERVICE_UNAVAILABLE' : status === 400 || status === 413 || status === 415 || status === 422 ? 'INVALID_ARGUMENT'
      : status === 409 ? 'CONFLICT' : 'INVALID_STATE'
    return { ...envelope(code, error.message), statusCode: status, platformCode: error.platformCode, requestId: error.requestId, retryAfterMs: error.retryAfterMs }
  }
  if (error instanceof AppError) {
    if (isMediaSpecError(error.code)) {
      const { code: _code, message, ...context } = mediaSpecToolFailureFrom(error).error
      return { ...envelope(error.code, message), ...context }
    }
    return envelope(error.code, error.userMessage)
  }
  if (error instanceof AuthenticationRequiredError) return envelope('AUTH_REQUIRED')
  if (error instanceof AuthApiError) {
    if (error.resource === 'skills' && error.statusCode === 403 && /^Missing Origin or Referer header\.?$/i.test(error.message.trim())) {
      return envelope('INTERNAL_ERROR')
    }
    // Only 401 establishes an expired session; a business 403 does not require re-login.
    if (context.authenticated && error.isUnauthorized) {
      return envelope('AUTH_REQUIRED')
    }
    if (error.resource === 'login') {
      const reason: LoginFeedbackReason = error.statusCode === 401
        ? error.message === '邮箱或密码错误' ? 'credentials' : 'verification'
        : error.statusCode === 403 ? 'forbidden'
        : error.statusCode === 429 ? 'rate_limited'
        : error.statusCode === 0 ? 'network'
        : error.statusCode === 408 ? 'timeout'
        : error.statusCode >= 500 ? 'service' : 'request_rejected'
      return { ...LOGIN_FEEDBACK[reason], statusCode: error.statusCode, reason }
    }
    return mapAuthApiError(error)
  }
  if (error instanceof ConversationRecoveryError) {
    return isErrorCode(error.code) ? envelope(error.code) : envelope('INVALID_STATE')
  }
  if (error instanceof TaskAdmissionError) return envelope('INVALID_STATE')
  if (error instanceof InvalidTaskTransitionError) return envelope('INVALID_STATE')
  if (error instanceof TaskScopeError) return envelope('AUTH_REQUIRED')
  if (error instanceof TaskPersistenceError) return envelope('PERSISTENCE_ERROR')
  if (error instanceof Error && SAFE_STORAGE.test(error.message)) return envelope('STORAGE_UNAVAILABLE')
  const transport = transportKind(error)
  if (transport) return envelope('NETWORK_ERROR', transport === 'timeout' ? '网络连接超时，请稍后重试。' : undefined)
  return envelope('INTERNAL_ERROR')
}

/** 技术细节，只给日志。调用方不得把它塞进 IPC 载荷。 */
export function errorDetails(error: unknown): string {
  return describeError(error)
}

/**
 * 构造失败信封。文案默认取错误码表，只有需要指出具体是哪个参数时才覆写。
 * 业务代码里不该再出现手写的 `{ success: false, error: {...} }`。
 */
export function failure(code: ErrorCode, message?: string): IpcFailure {
  return { success: false, error: envelope(code, message) }
}

/** 由 unknown 错误构造失败信封。handler 的 catch 用它。 */
export function failureFrom(error: unknown, context?: { authenticated?: boolean }): IpcFailure {
  return { success: false, error: toEnvelope(error, context) }
}

/**
 * auth 通道专用的窄化投影。
 *
 * 渲染进程的 `AuthErrorCode` 只声明了 9 个码，而错误码表有 17 个——多出来的
 * EMPLOYEE_* / SESSION_* 只会从任务路径产生，不会出现在 auth 通道上。这里不是第二个
 * 映射点：仍然先走 toEnvelope，只是把结果投影回契约允许的集合，越界的收敛为
 * INTERNAL_ERROR，免得给渲染进程一个它 switch 不到的码。
 *
 * 诊断字段独立保留，分类窄化不能删除平台实际返回的状态和原因。
 */
const AUTH_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'AUTH_REQUIRED', 'INVALID_ARGUMENT', 'INVALID_CREDENTIALS', 'ACCOUNT_DISABLED',
  'STORAGE_UNAVAILABLE', 'NETWORK_ERROR', 'RATE_LIMITED', 'SERVICE_UNAVAILABLE', 'INTERNAL_ERROR',
  'PERMISSION_DENIED', 'NOT_FOUND', 'CONFLICT', 'INVALID_STATE',
])

export function toAuthEnvelope(error: unknown): AuthError {
  const result = toEnvelope(error)
  const code = AUTH_CODES.has(result.code) ? result.code : 'INTERNAL_ERROR'
  const spec = ERROR_CODES[code]
  return {
    code: code as AuthError['code'],
    message: code === result.code ? result.message : spec.message,
    statusCode: result.statusCode,
    ...(result.retryable === undefined ? {} : { retryable: result.retryable }),
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.retryAfterMs === undefined ? {} : { retryAfterMs: result.retryAfterMs }),
    ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}),
  }
}

export function authFailureFrom(error: unknown): { success: false; error: AuthError } {
  return { success: false, error: toAuthEnvelope(error) }
}

export function authFailure(code: AuthError['code'], message?: string): { success: false; error: AuthError } {
  const spec = ERROR_CODES[code]
  return {
    success: false,
    error: {
      code,
      message: message ?? spec.message,
      statusCode: spec.status,
      ...(spec.retryable ? { retryable: true } : {}),
    },
  }
}


