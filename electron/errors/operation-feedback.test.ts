import * as assert from 'node:assert/strict'
import { it } from 'node:test'
import { AuthApiError, getSubscriptions, getEmploymentToken } from '../common/platform/platform-api'
import { RUNTIME_FAILURE_MESSAGES } from '../../src/shared/runtime-feedback'
import { runtimeFeedback } from './runtime-feedback'
import { appError } from './app-error'
import { toEnvelope } from './error-mapper'
import { operationFeedback } from './operation-feedback'
import { ResultFilePathError, resultFileSystemError } from './result-file-path-error'
import { planningFailure, planningContractFailure } from './planning-diagnostics'
import { VideoRequestError } from './video-request-error'
import { scheduledRetryMessages } from '../../src/shared/scheduled-task-state'
import { DOCUMENT_PREVIEW_FAILURES } from './document-preview-error'
import { operationFailure } from '../../src/shared/arrangement-feedback'
import { MEDIA_REPLAY_BLOCKED, MEDIA_RETRY_READ_FAILED } from '../../src/shared/media-retry'

it('keeps skill ZIP failure categories visible in runtime, history and retry feedback', () => {
  for (const code of ['SKILL_ZIP_FORMAT_INVALID', 'SKILL_ZIP_PATH_INVALID', 'SKILL_ZIP_INTEGRITY_INVALID'] as const) {
    const error = appError(code, { details: { reason: 'private ZIP entry details' } })
    const message = RUNTIME_FAILURE_MESSAGES[code]
    assert.deepEqual(runtimeFeedback(error), { code, message })
    assert.deepEqual(runtimeFeedback(new Error(message)), { code, message })
    assert.equal(toEnvelope(error).message, message)
    const retry = toEnvelope(error, { feedbackOperation: 'workRetry' })
    assert.equal(retry.code, code)
    assert.equal(retry.message, message)
    assert.doesNotMatch(JSON.stringify(retry), /private ZIP entry details/)
  }
})

it('keeps attachment capacity, permissions and storage failures actionable through IPC', () => {
  const feedback = (error: Error) => toEnvelope(error, { feedbackOperation: 'attachment' }).message
  assert.match(feedback(appError('INVALID_ARGUMENT', { feedback: { reason: 'attachment-capacity', existing: 127 } })), /还可添加 1 个/)
  assert.match(feedback(new Error('ATTACHMENT_ORIGINAL_MISSING')), /重新添加/)
  assert.match(feedback(new Error('ATTACHMENT_DISK_FULL')), /释放空间/)
  assert.match(feedback(new Error('ATTACHMENT_STORAGE_FULL')), /清理副本/)
  const unreadable = new Error('ATTACHMENT_SOURCE_UNREADABLE')
  assert.match(feedback(unreadable), /访问权限.*占用/)
  assert.equal(runtimeFeedback(unreadable).message, feedback(unreadable))
})

it('preserves fixed oversized and missing attachment messages through the document-preview IPC envelope', () => {
  for (const [code, message] of [['INVALID_ARGUMENT', DOCUMENT_PREVIEW_FAILURES.ATTACHMENT_TOO_LARGE], ['NOT_FOUND', DOCUMENT_PREVIEW_FAILURES.ATTACHMENT_UNAVAILABLE]] as const) {
    assert.equal(toEnvelope(appError(code, { message }), { feedbackOperation: 'documentPreview' }).message, message)
  }
  assert.doesNotMatch(toEnvelope(appError('INVALID_ARGUMENT', { message: 'internal input' }), { feedbackOperation: 'documentPreview' }).message, /internal input/)
})

it('keeps authentication throttling distinct from session expiry through platform, runtime and IPC', async t => {
  const auth = { code: 'GATEWAY_AUTH_RATE_LIMIT_EXCEEDED', retryable: true }
  const message = RUNTIME_FAILURE_MESSAGES.MODEL_AUTH_RATE_LIMITED
  const fetch = t.mock.method(globalThis, 'fetch')
  for (const body of [{ error: auth }, { body: { error: auth } }, { error: { body: JSON.stringify({ errors: [auth] }) } }]) {
    fetch.mock.mockImplementation(async () => Response.json(body, { status: 429, headers: { 'Retry-After': '0.001' } }))
    for (const call of [() => getSubscriptions('access'), () => getEmploymentToken({ refreshToken: 'refresh', subscriptionId: 'sub-1' })]) {
      fetch.mock.resetCalls()
      await assert.rejects(call(), error => {
        const result = toEnvelope(error, { feedbackOperation: 'workRetry' })
        assert.equal(result.code, 'AUTH_REQUIRED')
        assert.equal(result.retryable, false)
        assert.equal(result.message, message)
        assert.deepEqual(runtimeFeedback(error), { code: 'MODEL_AUTH_RATE_LIMITED', message })
        return true
      })
      assert.equal(fetch.mock.callCount(), 1)
    }
  }
  assert.match(operationFeedback(appError('AUTH_REQUIRED'), 'workRetry').message, /重新登录/)
  assert.equal(runtimeFeedback(new Error('雇佣令牌认证失败次数过多，请恢复有效授权后再试。')).message, message)
})

it('result file feedback distinguishes invalid paths, missing files and operating-system permissions', () => {
  for (const operation of ['documentPreview', 'workOpenDirectory'] as const) {
    for (const reason of ['outside', 'link', 'notFile', 'invalidPath', 'missing', 'workspaceUnavailable', 'access'] as const) {
      const error = new ResultFilePathError(reason)
      const result = toEnvelope(error, { feedbackOperation: operation })
      assert.equal(result.code, error.code)
      assert.equal(result.message, error.userMessage)
    }
  }
  for (const code of ['EACCES', 'EPERM']) {
    const error = resultFileSystemError(Object.assign(new Error('private path'), { code }))
    assert.equal(error?.reason, 'access')
    assert.doesNotMatch(error.userMessage, /private path/)
  }
  assert.equal(resultFileSystemError(Object.assign(new Error('private path'), { code: 'ENOENT' }))?.reason, 'missing')
})

it('keeps concrete media causes in Chinese through the operation envelope without exposing diagnostics', () => {
  for (const kind of ['image', 'video'] as const) {
    const error = appError('SERVICE_UNAVAILABLE', { message: 'Supplier account disabled', details: {
      source: 'upstream', stage: `${kind}-submit`, upstreamMessage: 'Supplier account disabled',
      requestId: 'req-secret', statusCode: 503, businessCode: 'PROVIDER_ACCOUNT_DISABLED',
    } })
    const result = toEnvelope(error, { feedbackOperation: kind === 'image' ? 'imageGenerate' : 'videoGenerate' })
    assert.match(result.message, /提交结果尚未确认.*供应商账号已停用.*勿重复提交/)
    assert.doesNotMatch(result.message, /Supplier|PROVIDER_|req-secret|503|重新登录|未扣费|重新发起/)
  }
  const response = toEnvelope(appError('SERVICE_UNAVAILABLE', { details: { gatewayCode: 'IMAGE_INVALID_RESPONSE', stage: 'image-query' } }), { feedbackOperation: 'imageRead' })
  assert.match(response.message, /图片查询.*数据不完整/)
  const rejected = toEnvelope(new VideoRequestError({ gatewayCode: 'VIDEO_HTTP_ERROR', statusCode: 402, stage: 'video-submit',
    businessCode: 'VIDEO_BUDGET_EXCEEDED', source: 'platform', requestId: 'req-rejected' }), { feedbackOperation: 'videoGenerate' })
  assert.match(rejected.message, /企业视频预算已达上限/)
  assert.doesNotMatch(rejected.message, /尚未确认|HTTP|req-rejected/)
  assert.match(toEnvelope(appError('SERVICE_UNAVAILABLE'), { feedbackOperation: 'imageGenerate' }).message, /图片提交.*生成服务暂时不可用/)
})

it('uses the same proven non-submission rule for image and video operation feedback', () => {
  for (const kind of ['image', 'video'] as const) {
    const result = toEnvelope(appError('INVALID_ARGUMENT', { details: { stage: `${kind}-submit`, businessCode: 'INVALID_PARAMETER',
      statusCode: 422, submissionState: 'not_submitted', billingState: 'not_reserved', submissionConfirmedNotSent: true },
      diagnostic: { body: { error: { message: 'private provider detail', submissionState: 'not_submitted' } } } }),
    { feedbackOperation: kind === 'image' ? 'imageGenerate' : 'videoGenerate' })
    assert.match(result.message, /未提交，本次请求已结束/)
    assert.doesNotMatch(result.message, /尚未确认|HTTP|private provider/)
  }
})

it('keeps actionable task, document and speech causes through the IPC envelope', () => {
  const cases = [
    ['workRetry', '这项工作有尚未结束的运行，请先结束后再重新执行。', '当前工作还有未结束的运行，请先结束当前运行后再重新执行。'],
    ['workRetry', '只有已确认计划的流程工作支持重新执行。', '只有已确认计划的流程工作支持重新执行，当前记录没有可复用的确认计划。'],
    ['workRetry', '无法复制已确认的输入附件。', '重新执行所需的原附件复制失败，请确认附件仍存在后重试。'],
    ['workDelete', '工作状态已变化，无法删除，请刷新后重试。', '工作状态已变化，暂时无法删除，请刷新工作记录后重试。'],
    ['documentPreview', '对话成果文件已更新，请重新打开预览。', '文件在预览期间发生变化，请重新打开预览。'],
    ['speech', '语音识别超时，请重试。', '语音识别超时，请缩短录音后重试。'],
    ['speech', '语音识别进程已退出，请重试。', '语音识别进程已退出，请重新录音后重试。'],
    ['planning', '知识库目录与用户选择不一致。', '知识库目录与当前选择不一致，请重新选择知识库后重试。'],
  ] as const
  for (const [feedbackOperation, message, expected] of cases) {
    const result = toEnvelope(appError('INVALID_STATE', { message, cause: new Error('private token /secret') }), { feedbackOperation })
    assert.equal(result.message, expected)
    assert.doesNotMatch(JSON.stringify(result), /private|token|secret/)
  }
})

it('preserves the scheduler retry restrictions when re-executing from the work list', () => {
  for (const [key, message] of Object.entries(scheduledRetryMessages)) {
    const code = key === 'notFound' ? 'NOT_FOUND' : 'INVALID_STATE'
    const result = toEnvelope(appError(code, { message, cause: new Error('private diagnostic') }), { feedbackOperation: 'workRetry' })
    assert.equal(result.code, code)
    assert.equal(result.message, message)
  }
})

it('uses operation-scoped reasons without exposing arbitrary reason strings', () => {
  assert.equal(operationFeedback(appError('INVALID_STATE', { details: { reason: 'settings-locked' } }), 'settings').message,
    '当前工作已经确认或正在规划，暂不能修改执行设置。')
  assert.equal(operationFeedback(appError('INVALID_STATE', { details: { reason: 'reference-task-archived' } }), 'imageImport').message,
    '当前工作已归档，不能再导入或选择参考图。')
  const unknown = operationFeedback(appError('INVALID_STATE', { details: { reason: 'private-token' }, message: 'private-token' }), 'settings')
  assert.doesNotMatch(unknown.message, /private-token/)
})

it('explains attachment, reference and cancellation restrictions without changing the error code', () => {
  const cases = [
    ['attachments', 'attachments-locked', /正在规划或已经确认/],
    ['attachments', 'attachment-session-unavailable', /导入会话不可用/],
    ['attachments', 'attachment-node-missing', /工作步骤已不存在/],
    ['settings', 'settings-node-invalid', /工作步骤已不存在或被重复设置/],
    ['imageSelection', 'reference-selection-limit', /最多选择 32 张/],
    ['imageSelection', 'reference-selection-missing', /不存在或尚未保存/],
    ['imageImport', 'reference-import-limit', /最多导入 10 张/],
    ['imageCancel', 'media-cancel-unavailable', /不支持取消.*任务已结束/],
    ['imageCancel', 'media-cancel-denied', /未批准取消/],
  ] as const
  for (const [operation, reason, expected] of cases) {
    const result = toEnvelope(appError('INVALID_STATE', { details: { reason, privatePath: '/secret' } }), { feedbackOperation: operation })
    assert.equal(result.code, 'INVALID_STATE')
    assert.match(result.message, expected)
    assert.doesNotMatch(JSON.stringify(result), /secret|privatePath/)
  }
})

it('translates fixed local image errors and never copies raw file or provider diagnostics', () => {
  for (const [message, expected] of [
    ['Invalid media file size or type.', /32 MiB/],
    ['Invalid or unsupported media image.', /PNG、JPEG 或 WebP/],
    ['Media image dimensions exceed the supported limit.', /4000 万/],
    ['Media asset content no longer matches its manifest.', /本地图片内容与保存记录不一致/],
    ['Media exports must not overwrite application persistence.', /导出位置不能覆盖应用内部数据/],
  ] as const) assert.match(operationFeedback(new Error(message), 'imageImport').message, expected)
  for (const code of ['ENOENT', 'ENOSPC', 'EACCES', 'EPERM']) {
    const result = toEnvelope(Object.assign(new Error('private /secret'), { code }), { feedbackOperation: 'imageImport' })
    assert.doesNotMatch(JSON.stringify(result), /private|secret/)
    assert.doesNotMatch(result.message, /没有取得具体原因/)
  }
  assert.match(operationFeedback(appError('PERMISSION_DENIED'), 'imageGenerate').message, /工作权限.*审批结果/)
  assert.match(operationFeedback(appError('INVALID_ARGUMENT'), 'imageSelection').message, /参数无效/)
  assert.doesNotMatch(operationFeedback(appError('INVALID_ARGUMENT'), 'imageSelection').message, /最多|重复/)
})

it('does not classify an arrangement 403 as expired authentication or echo a platform response', () => {
  const result = toEnvelope(new AuthApiError({ statusCode: 403, message: 'secret server path /private/token' }, 'employee-access-requests'), { authenticated: true, feedbackOperation: 'request' })
  assert.equal(result.code, 'PERMISSION_DENIED')
  assert.equal(result.message, '员工申请请求被平台拒绝，请检查账号权限；如需开通权限，请联系平台管理员。')
  assert.doesNotMatch(JSON.stringify(result), /secret|private|token/)
})

it('distinguishes actual transport errors from server failures and unknown exceptions', () => {
  for (const [code, message] of [['ENOTFOUND', '无法解析服务地址，请检查网络或服务地址配置。'], ['ETIMEDOUT', '网络连接超时，请稍后重试']]) {
    const error = new Error('request failed', { cause: Object.assign(new Error('private diagnostics'), { code }) })
    assert.equal(operationFeedback(error, 'planning').message, message)
  }
  assert.equal(operationFeedback(new AuthApiError({ statusCode: 503, message: 'upstream unavailable' }), 'planning').message, '自动编排服务暂时不可用，请稍后重试；持续失败请联系平台管理员。')
  assert.equal(operationFeedback(new Error('ETIMEDOUT in an unrelated string'), 'start').message, operationFailure('start'))
})

it('only translates operating-system codes in their supported context', () => {
  const system = (code: string) => Object.assign(new Error('private content /private'), { code })
  assert.match(operationFeedback(system('CERT_HAS_EXPIRED'), 'planning').message, /证书已过期/)
  assert.match(operationFeedback(system('EROFS'), 'videoExport').message, /只读/)
  assert.match(operationFeedback(system('EBUSY'), 'documentPreview').message, /正在使用/)
  assert.equal(operationFeedback(system('ENOENT'), 'workRetry').message, operationFailure('workRetry'))
  assert.doesNotMatch(operationFeedback(system('ECONNREFUSED'), 'planning').message, /private|ECONNREFUSED/)
})

it('preserves safe attachment and model reasons, but never trusts arbitrary AppError messages', () => {
  const context = { feedbackOperation: 'attachment' as const }
  assert.match(toEnvelope(new Error('ATTACHMENT_TOO_LARGE'), context).message, /90 MiB/)
  assert.equal(toEnvelope(appError('MODEL_NOT_ALLOWED'), { feedbackOperation: 'start' }).message, '所选员工不支持当前模型，请重新选择')
  assert.match(toEnvelope(appError('MODEL_NOT_ALLOWED'), { feedbackOperation: 'planning' }).message, /模型不可用.*模型授权/)
  assert.equal(toEnvelope(appError('INVALID_STATE', { message: 'node:private-id:model-not-allowed' }), { feedbackOperation: 'preflight' }).message, '工作启动检查失败，客户端没有取得具体原因，请重试；持续失败请联系平台管理员。')
})

it('treats subscription inactive as unavailable, without inventing an expiry date', () => {
  const result = operationFeedback(appError('EMPLOYEE_UNAVAILABLE'), 'start')
  assert.equal(result.message, '所选员工当前不可用，请重新选择员工')
  assert.doesNotMatch(result.message, /过期|到期/)
})

it('uses operation-specific work messages and preserves only verified business reasons', () => {
  assert.equal(toEnvelope(appError('CONVERSATION_QUEUE_FULL'), { feedbackOperation: 'workSend' }).message, '任务队列已经满了')
  const staleSkip = '当前对话状态已变化，请查看队列后重新操作。'
  assert.equal(toEnvelope(appError('INVALID_STATE', { message: staleSkip }), { feedbackOperation: 'workSkip' }).message, staleSkip)
  assert.equal(toEnvelope(new Error('private path'), { feedbackOperation: 'workOpenDirectory' }).message, '无法打开文件所在目录，请确认文件和目录仍存在，并检查系统访问权限。')
  assert.equal(toEnvelope(new Error('private path and token'), { feedbackOperation: 'workDelete' }).message, operationFailure('workDelete'))
  assert.equal(toEnvelope(appError('INVALID_STATE', { message: '任务正在执行，无法删除。' }), { feedbackOperation: 'workDelete' }).message, '工作正在执行，请先终止工作，再删除记录')
  assert.equal(toEnvelope(appError('INVALID_STATE', { message: '只能重试当前失败的节点。' }), { feedbackOperation: 'workRetry' }).message, '只能重试当前失败的节点')
  assert.match(toEnvelope(appError('CONFLICT'), { feedbackOperation: 'imageGenerate' }).message, /状态冲突.*勿重复提交/)
  assert.equal(toEnvelope(appError('INSUFFICIENT_FUNDS'), { feedbackOperation: 'videoRead' }).message, '当前账号可用资金不足，请联系企业管理员补充资金后重试。')
  assert.equal(toEnvelope(appError('NOT_FOUND', { message: '验收版本不可读取或已被修改，可复制路径检查原文件。' }), { feedbackOperation: 'documentPreview' }).message, '已验收文件的原交付版本缺失、被修改或无法读取，请检查原文件。')
  assert.doesNotMatch(toEnvelope(appError('INVALID_ARGUMENT', { message: 'private input' }), { feedbackOperation: 'imageGenerate' }).message, /private/)
})

it('uses self-service messages for arrangement retry failures', () => {
  const cases = [
    [new Error('Arrangement checkpoint storage is unavailable.'), '无法读取这项工作的恢复进度，暂时无法重试。'],
    [new Error('Arrangement has no recoverable checkpoint.'), '找不到这项工作的恢复记录，暂时无法继续。'],
    [new Error('Arrangement plan has no executable nodes.'), '当前没有可继续执行的工作步骤，暂时无法重试。'],
    [new Error('Invalid employee runtime manifest: runtime.skills[0].artifact.fileCount exceeds the maximum safe integer.'), '员工运行配置暂不可用，暂时无法启动重试。'],
    [new Error('Employee runtime identity mismatch.'), '员工运行配置暂不可用，暂时无法启动重试。'],
    [new Error('Employee runtime skills were not fully prepared.'), '员工所需的能力包暂不可用，暂时无法启动重试。'],
    [new Error('Invalid approved skill package directory.'), '员工所需的能力包暂不可用，暂时无法启动重试。'],
    [appError('SKILL_CONTENT_MISMATCH'), '员工所需的能力包暂不可用，暂时无法启动重试。'],
    [appError('PERMISSION_DENIED'), '当前工作权限不允许重试，请检查工作权限和审批结果。'],
    [new Error('unknown retry failure'), operationFailure('workRetry')],
  ] as const
  for (const [error, expected] of cases) {
    const result = toEnvelope(error, { authenticated: true, feedbackOperation: 'workRetry' })
    assert.equal(result.message, expected)
    assert.doesNotMatch(result.message, /客户端|管理员/)
  }
})

it('uses status-specific self-service messages for retry submission responses', () => {
  const cases = [
    [400, '平台暂时无法处理本次重试，请稍后再试。'],
    [404, '平台未找到重试所需的员工或运行配置，暂时无法继续。'],
    [409, '工作状态刚刚发生变化，请等待页面自动更新后再重试。'],
    [422, '平台暂时无法处理本次重试，请稍后再试。'],
    [403, '平台拒绝了本次重试，请检查账号和工作权限。'],
    [503, `平台暂时无法完成请求。${operationFailure('workRetry')}`],
  ] as const
  for (const [statusCode, expected] of cases) {
    const result = toEnvelope(new AuthApiError({ statusCode, message: 'private platform response' }), { authenticated: true, feedbackOperation: 'workRetry' })
    assert.equal(result.message, expected)
    assert.doesNotMatch(result.message, /客户端|管理员|private/)
  }
})

it('keeps locally verified outcomes above lower-level causes and never substitutes directory occupation for a conflict', () => {
  const cause = Object.assign(new Error('private path and token'), { code: 'ETIMEDOUT' })
  for (const [error, operation, expected] of [
    [appError('MEDIA_REPLAY_BLOCKED'), 'workRetry', MEDIA_REPLAY_BLOCKED],
    [appError('MEDIA_REPLAY_BLOCKED', { feedback: { reason: 'media-retry-state-unavailable' }, cause }), 'workRetry', MEDIA_RETRY_READ_FAILED],
    [appError('CONFLICT', { feedback: { reason: 'queue-stop-changed' }, cause }), 'workStop', /消息已变化.*确认最新范围/],
    [appError('CONFLICT', { feedback: { reason: 'queue-entry-unavailable' }, cause }), 'workQueueUpdate', /待发消息已开始处理或已移除/],
    [appError('CONFLICT', { feedback: { reason: 'queue-entry-already-started' }, cause }), 'workQueueUpdate', /已经开始执行，无法修改/],
    [appError('CONFLICT', { feedback: { reason: 'queue-entry-already-finished' }, cause }), 'workQueueUpdate', /已执行完成，无法删除/],
    [appError('INVALID_STATE', { feedback: { reason: 'scripts-stop-unconfirmed' }, cause }), 'workDelete', /尚未确认脚本.*工作记录已保留/],
    [appError('INVALID_STATE', { feedback: { reason: 'preview-output-changed' } }), 'documentPreview', /产出文件已更新/],
    [appError('MEDIA_QUOTE_APPROVAL_TIMEOUT', { cause }), 'imageGenerate', /报价确认已超时，未提交/],
    [appError('MEDIA_QUOTE_APPROVAL_UNAVAILABLE'), 'videoGenerate', /无法完成报价确认，未提交/],
    [appError('INVALID_STATE', { feedback: { reason: 'image-redo-unconfirmed' } }), 'imageGenerate', /尚未确认原图片任务.*勿重复提交/],
    [appError('INVALID_STATE', { feedback: { reason: 'image-redo-running' } }), 'imageGenerate', /原图片任务尚未结束.*等待处理完成/],
    [appError('CONFLICT'), 'workStop', /操作与现有状态冲突/],
    [cause, 'videoGenerate', /请求超时.*未能确认.*勿重复提交/],
  ] as const) {
    const result = toEnvelope(error, { feedbackOperation: operation })
    if (typeof expected === 'string') assert.equal(result.message, expected)
    else assert.match(result.message, expected)
    assert.doesNotMatch(JSON.stringify(result), /private|目录被其他/)
  }
})

it('uses trusted numeric limits and never promotes arbitrary error details into public feedback', () => {
  const context = { feedbackOperation: 'imageGenerate' as const }
  assert.match(toEnvelope(appError('INVALID_ARGUMENT', { feedback: { reason: 'image-count-limit', limit: 4 } }), context).message, /最多生成 4 张/)
  assert.match(toEnvelope(appError('INVALID_ARGUMENT', { feedback: { reason: 'image-prompt-too-long', limit: 594 } }), context).message, /594 字符/)
  const arbitrary = appError('INVALID_ARGUMENT', { message: 'private payload', details: { reason: 'image-count-limit', limit: 547 } })
  assert.doesNotMatch(toEnvelope(arbitrary, context).message, /private|547/)
  const invalid = appError('INVALID_ARGUMENT', { feedback: { reason: 'image-count-limit', limit: Infinity } })
  assert.doesNotMatch(toEnvelope(invalid, context).message, /Infinity|最多生成/)
  const arbitraryAttachment = appError('INVALID_ARGUMENT', { message: 'ATTACHMENT_private_token' })
  assert.doesNotMatch(toEnvelope(arbitraryAttachment, { feedbackOperation: 'attachment' }).message, /private_token/)
})

it('preserves known planning reasons without exposing contract paths or model output', () => {
  const cases = [
    ['invalid-json', '自动编排返回内容格式异常'], ['empty-plan', '自动编排未生成工作步骤'],
    ['required-attachment-unassigned', '自动编排未分配必需附件'],
    ['model-not-allowed', '自动编排选择了不可用的模型'],
  ]
  for (const [reason, message] of cases) {
    assert.equal(operationFeedback(planningFailure('output-validation', reason, new Error('private model output')), 'planning').message, `${message}，请检查计划并重新编排；持续失败请联系平台管理员检查模型配置。`)
  }
  const contract = planningContractFailure(4, [{ path: ['mediaRequirements', 0, 'private-field'], code: 'invalid_type' }])
  assert.equal(operationFeedback(contract, 'planning').message, '自动编排的媒体或交付安排不完整，请检查计划并重新编排；持续失败请联系平台管理员检查模型配置。')
  assert.equal(operationFeedback(appError('PLANNING_FAILED', { message: '规划模型输出达到上限，回复未完整生成。' }), 'planning').message, '编排内容超过模型输出长度限制，请减少任务范围后重试。')
  assert.equal(toEnvelope(new Error('ATTACHMENT_INTEGRITY_MISMATCH'), { feedbackOperation: 'attachment' }).message, '附件快照已损坏，请重新添加附件。')
})

it('attachment index failures do not suggest changing directory permissions', () => {
  const message = (code: string) => toEnvelope(new Error(code), { feedbackOperation: 'settings' }).message
  assert.match(message('ATTACHMENT_INDEX_INVALID'), /附件副本索引格式异常或版本不兼容/)
  assert.match(message('ATTACHMENT_STORAGE_UNAVAILABLE'), /读写权限/)
})
