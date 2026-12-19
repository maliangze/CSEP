import * as assert from 'node:assert/strict'
import { it } from 'node:test'
import { mediaIssueMessage, mediaSpecFailureMessage, mediaUnconfirmedNotice, type MediaIssueState } from './media-feedback'

it('shows automatic cooldown recovery instead of a conflicting unknown-submission notice', () => {
  const job = { generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'ACTIVE', saveStatus: 'PENDING', error: null,
    rateLimitRetryAt: Date.now() + 60_000 } as const
  for (const kind of ['image', 'video'] as const) {
    assert.equal(mediaUnconfirmedNotice(job, kind), null)
    assert.match(mediaIssueMessage(job, kind)!, /等待自动重试原请求/)
  }
})

for (const kind of ['image', 'video'] as const) it(`preserves ${kind} moderation and distinct output reasons during billing cooldown`, () => {
  const job: MediaIssueState = { receiptVersion: 2, generationStatus: 'FAILED', trackingStatus: 'ACTIVE', saveStatus: 'PENDING', error: null,
    rateLimitRetryAt: 60_000, billingError: { status: 429, body: 'private-billing-detail' }, outputErrors: [
      { index: 0, code: 'CONTENT_REJECTED' }, { index: 0, code: 'CONTENT_REJECTED' }, { index: 1, code: 'UNSUPPORTED_RESOLUTION' },
    ], execution: { requestId: 'private-request', taskId: 'original', statusSource: 'upstream', observedAt: 1, isFinal: true,
      submissionStatus: 'accepted', generationStatus: 'failed', taskError: { code: 'CONTENT_REJECTED' }, billing: { status: 'not_charged' } },
  }
  const text = mediaIssueMessage(job, kind)!
  assert.match(text, /生成失败.*审核拒绝.*第 1 项.*第 2 项.*分辨率.*费用查询受限，等待自动恢复查询/)
  assert.equal(text.match(/第 1 项/g)?.length, 1)
  assert.equal(text.match(/审核拒绝/g)?.length, 1)
  assert.doesNotMatch(text, /private-|重新发起|重试原请求/)
})

it('shows receipt, persistence and billing outcomes without exposing their diagnostics', () => {
  for (const kind of ['image', 'video'] as const) {
    const text = mediaIssueMessage({ receiptVersion: 2, generationStatus: 'FAILED', trackingStatus: 'ACTIVE', saveStatus: 'PENDING', error: null,
      execution: { requestId: 'original', taskId: 'diagnostic-task', submissionStatus: 'protocol_error', generationStatus: null,
        isFinal: null, observedAt: null, statusSource: 'cached', operation: 'query',
        submissionError: { code: 'model_mismatch', message: 'Original model mismatch' }, submissionHttpStatus: 502,
        submissionRecordError: { reason: 'Record persistence failed' }, diagnosticTruncated: true,
        billing: { status: 'unknown', actualCostUsd: null } },
      clientActions: { submissionFinished: true, generationFinished: true, shouldPoll: true,
        pollPurpose: 'billing', canStartNewRequest: true, canRetryDownload: false } }, kind)!
    assert.match(text, /提交因服务响应异常结束.*无法保存提交回执.*生成流程已结束，费用待核对/)
    assert.doesNotMatch(text, /HTTP|502|model_mismatch|Original model mismatch|Record persistence failed|错误详情已截断/)
    assert.doesNotMatch(text, /提交结果尚未确认|未扣费|免费/)
  }
})

it('uses one capability-aware recovery instruction across V2 notices and plain text', () => {
  const original: MediaIssueState = { receiptVersion: 2, generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'STOPPED',
    saveStatus: 'PENDING', error: null, execution: { requestId: 'private-original', taskId: null, submissionStatus: 'unknown',
      generationStatus: null, isFinal: null, observedAt: null, statusSource: 'cached', operation: 'query',
      submissionError: { code: 'UNSUPPORTED_RESOLUTION', message: 'private-upstream' },
      submissionRecordError: { message: 'private-record' }, operationError: { status: 502, body: { message: 'private-operation' } },
      billing: { status: 'unknown', actualCostUsd: null } }, billingError: { status: 502, body: 'private-billing' } }
  for (const kind of ['image', 'video'] as const) {
    for (const [job, advice] of [
      [{ ...original, canResumeTracking: false }, '当前无法查询原任务，请联系平台管理员核实'],
      [{ ...original, error: 'QUERY_UNAVAILABLE' }, '当前无法查询原任务，请联系平台管理员核实'],
      [original, '请查询原任务'],
      [{ ...original, trackingStatus: 'AUTH_REQUIRED' }, '请恢复授权后查询原任务'],
    ] as const) {
      const notice = mediaUnconfirmedNotice(job, kind)!
      assert.equal(notice.advice, advice)
      assert.match(notice.detail, /生成服务不支持指定分辨率.*无法保存提交回执.*查询或处理原任务时遇到异常.*费用状态待核对/)
      const text = mediaIssueMessage(job, kind)!
      assert.ok(text.includes(notice.detail))
      assert.ok(text.endsWith(advice + '，勿重复提交'))
      assert.equal((text.match(/勿重复提交/g) ?? []).length, 1)
      assert.doesNotMatch(text.slice(0, -advice.length - '，勿重复提交'.length), /请查询原任务|原提交失败|生成失败|private-|502/)
    }
    const legacy = { ...original, receiptVersion: undefined, execution: undefined, canResumeTracking: false }
    assert.match(mediaIssueMessage(legacy, kind)!, /尚未确认.*当前无法查询原任务.*勿重复提交/)
    const rejected: MediaIssueState = { ...original, generationStatus: 'FAILED', execution: {
      ...original.execution!, submissionStatus: 'not_submitted', operationError: undefined } }
    assert.equal(mediaUnconfirmedNotice(rejected, kind), null)
    assert.doesNotMatch(mediaIssueMessage(rejected, kind)!, /请查询原任务|提交结果尚未确认/)
  }
})

it('reports a proven non-submission without inventing its billing outcome', () => {
  const text = mediaIssueMessage({ generationStatus: 'FAILED', trackingStatus: 'STOPPED', saveStatus: 'PENDING', error: 'SERVICE_UNAVAILABLE',
    failure: { code: 'SERVICE_UNAVAILABLE', stage: 'image-submit', submissionState: 'not_submitted', billingState: 'unknown', httpStatus: 503,
      diagnostic: { body: { error: { message: 'Original submit rejection' } } } } }, 'image')!
  assert.match(text, /图片未提交，本次请求已结束.*生成服务暂时不可用.*费用状态待核对/)
  assert.doesNotMatch(text, /Original submit rejection|HTTP|503|提交结果尚未确认|未预占|未扣费|恢复原任务/)
})

it('describes a bounded recovery exit without declaring the original generation failed', () => {
  for (const kind of ['image', 'video'] as const) {
    const text = mediaIssueMessage({ generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'INTERRUPTED',
      saveStatus: 'PENDING', error: 'TRACKING_LIMIT', failure: { code: 'NETWORK_ERROR', stage: kind === 'image' ? 'image-query' : 'video-query' } }, kind)
    assert.match(text!, /恢复已达查询或时长上限.*提交结果仍待确认.*恢复原任务跟踪/)
    assert.doesNotMatch(text!, /生成失败|未扣费|免费/)
  }
})

for (const kind of ['image', 'video'] as const) it(`preserves V2 ${kind} task and output reasons without exposing unknown codes`, () => {
  const job: MediaIssueState = { receiptVersion: 2, generationStatus: 'FAILED', trackingStatus: 'STOPPED', saveStatus: 'PENDING', error: null,
    execution: { requestId: 'original', taskId: 'task', submissionStatus: 'accepted', generationStatus: 'failed', isFinal: true,
      observedAt: 1, statusSource: 'upstream', billing: { status: 'not_charged' } } }
  const outputErrors = [{ index: 0, code: 'CONTENT_REJECTED' }]
  const funds = mediaIssueMessage({ ...job, error: 'INSUFFICIENT_FUNDS' }, kind)!
  assert.match(funds, /生成失败：当前账号可用资金不足.*请联系企业管理员/)
  assert.doesNotMatch(funds, /未取得具体原因/)
  const rejected = mediaIssueMessage({ ...job, outputErrors }, kind)!
  assert.match(rejected, /生成失败；第 1 项：生成内容被审核拒绝/)
  assert.doesNotMatch(rejected, /未取得具体原因/)
  const combined = mediaIssueMessage({ ...job, outputErrors, error: 'INSUFFICIENT_FUNDS',
    execution: { ...job.execution!, taskError: { code: 'INSUFFICIENT_FUNDS' } }, billingError: { status: 503, body: 'private' } }, kind)!
  assert.match(combined, /生成供应商账号资金不足.*第 1 项：生成内容被审核拒绝.*平台预留金额尚待核对/)
  assert.doesNotMatch(combined, /当前账号|private|未取得具体原因/)
  const unknown = mediaIssueMessage({ ...job, error: 'UNKNOWN_PRIVATE_CODE' }, kind)!
  assert.match(unknown, /未取得具体原因/)
  assert.doesNotMatch(unknown, /UNKNOWN_PRIVATE_CODE/)
})

it('separates confirmed generation failure from pending platform refunds', () => {
  const message = mediaIssueMessage({ receiptVersion: 2, generationStatus: 'FAILED', trackingStatus: 'ACTIVE', saveStatus: 'PENDING', error: null,
    execution: { requestId: 'original', taskId: null, submissionStatus: 'failed', generationStatus: null, isFinal: null,
    observedAt: null, statusSource: null, billing: { status: 'not_charged', actualCostUsd: '0' }, taskError: { message: 'Reference subject rejected' } },
    billingError: { status: 503, body: { message: 'Refund pending' } } }, 'image')
  assert.match(message!, /生成失败：参考内容被生成服务拒绝/)
  assert.match(message!, /上游确认不扣费，平台预留金额尚待核对/)
  assert.doesNotMatch(message!, /Refund pending|Reference subject rejected|HTTP|503/)
  assert.doesNotMatch(message!, /正在生成|已退款|免费|提交结果尚未确认/)
})

it('explains specification failures instead of reporting unavailable employees or missing permissions', () => {
  const job = { generationStatus: 'FAILED', trackingStatus: 'STOPPED' as const, saveStatus: 'PENDING' as const }
  assert.match(mediaIssueMessage({ ...job, error: 'MISSING_SPEC' }, 'video')!, /规格尚未确定/)
  assert.match(mediaIssueMessage({ ...job, error: 'PRICE_UNAVAILABLE' }, 'image')!, /可靠报价/)
  assert.match(mediaIssueMessage({ ...job, error: 'OUTPUT_SPEC_MISMATCH' }, 'video')!, /实际产物/)
})

it('shows the safe failure source, field and suggested specifications without free-form upstream text', () => {
  const message = mediaSpecFailureMessage({ code: 'UPSTREAM_SPEC_UNSUPPORTED', message: 'secret upstream body',
    field: 'requestedSpec.durationSeconds', requestedValue: 8, source: 'provider', reasonCode: 'UNSUPPORTED_DURATION', alternatives: [{ durationSeconds: 6 }] })!
  assert.match(message, /上游模型/)
  assert.match(message, /时长.*8/)
  assert.match(message, /6/)
  assert.doesNotMatch(message, /secret upstream/)
  assert.equal(mediaSpecFailureMessage({ code: 'UNKNOWN', message: 'private' }), null)
})

it('preserves uncertain submission and never echoes raw supplier errors', () => {
  const job = { generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'INTERRUPTED' as const, saveStatus: 'PENDING' as const, error: 'INSUFFICIENT_FUNDS' }
  assert.equal(mediaIssueMessage(job, 'video'), '视频提交结果尚未确认；已知异常：当前账号可用资金不足；请查询原任务，勿重复提交')
  assert.equal(mediaIssueMessage({ ...job, generationStatus: 'FAILED', trackingStatus: 'STOPPED' }, 'video'), '当前账号可用资金不足，请联系企业管理员补充资金后重试。')
  assert.equal(mediaIssueMessage({ ...job, generationStatus: 'FAILED', error: 'secret token /private/file' }, 'image'), '图片生成失败；本地状态查询已中断，已确认的生成结果保持不变。')
  assert.equal(mediaIssueMessage({ ...job, generationStatus: 'SUCCEEDED', trackingStatus: 'STOPPED', error: null }, 'image'), null)
  assert.equal(mediaIssueMessage({ ...job, generationStatus: 'FAILED', error: '__proto__' }, 'image'), '图片生成失败；本地状态查询已中断，已确认的生成结果保持不变。')
  assert.equal(mediaIssueMessage({ ...job, generationStatus: 'SUCCEEDED', error: 'RESULT_EXPIRED' }, 'image'), '图片原结果已过期，无法重新下载；已保存的成果仍可使用')
})

it('shows the observed failure alongside uncertainty without suggesting another paid request', () => {
  for (const kind of ['image', 'video'] as const) {
    const message = mediaIssueMessage({ generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'INTERRUPTED', saveStatus: 'PENDING', error: 'SERVICE_UNAVAILABLE',
      failure: { code: 'SERVICE_UNAVAILABLE', businessCode: 'UPSTREAM_TIMEOUT', stage: `${kind}-submit`, source: 'upstream', httpStatus: 503, requestId: 'req-123' } }, kind)!
    assert.match(message, /提交结果尚未确认.*提交.*生成供应商响应超时.*勿重复提交/)
    assert.doesNotMatch(message, /UPSTREAM_TIMEOUT|HTTP|req-123/)
    assert.doesNotMatch(message, /请重新发起|稍后重试|未扣费|未受理/)
  }
  const timeout = mediaIssueMessage({ generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'INTERRUPTED', saveStatus: 'PENDING', error: 'NETWORK_TIMEOUT' }, 'image')!
  assert.match(timeout, /请求超时/)
})

it('does not advise querying when the original unconfirmed submission cannot be queried', () => {
  for (const flags of [{ error: 'QUERY_UNAVAILABLE' }, { error: 'NETWORK_TIMEOUT', canResumeTracking: false }]) {
    const message = mediaIssueMessage({ generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'STOPPED', saveStatus: 'PENDING', ...flags }, 'image')!
    assert.match(message, /提交结果尚未确认.*当前无法查询原任务.*平台管理员.*勿重复提交/)
    assert.doesNotMatch(message, /；请查询原任务|下载失败|未扣费/)
  }
})

it('explains an unavailable upstream service without losing submission and recovery uncertainty', () => {
  for (const kind of ['image', 'video'] as const) {
    for (const message of ['Upstream service temporarily unavailable', 'Service unavailable.', 'Provider service is temporarily unavailable!']) {
      const text = mediaIssueMessage({ generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'STOPPED', saveStatus: 'PENDING',
        error: 'QUERY_UNAVAILABLE', canResumeTracking: false,
        failure: { code: 'SERVICE_UNAVAILABLE', stage: `${kind}-submit`, source: 'upstream', httpStatus: 502,
          requestId: 'private-request-id', message } }, kind)!
      assert.match(text, /提交结果尚未确认.*提交：生成供应商服务暂时不可用.*当前无法查询原任务.*平台管理员.*勿重复提交/)
      assert.doesNotMatch(text, /Upstream|Provider|HTTP|502|private-request-id|SERVICE_UNAVAILABLE/)
      assert.doesNotMatch(text, /尚未提供可识别|未扣费|未受理|稍后重试|规格.*不支持|响应超时|繁忙/)
    }
  }
})

it('shows unknown safe receipt codes and per-output failures without reflecting arbitrary strings', () => {
  const base = { generationStatus: 'PARTIAL_SUCCEEDED', trackingStatus: 'STOPPED' as const, saveStatus: 'PENDING' as const, error: null }
  assert.match(mediaIssueMessage({ ...base, outputErrors: [{ index: 1, code: 'CONTENT_REJECTED' }] }, 'image')!, /第 2 项：生成内容被审核拒绝/)
  assert.match(mediaIssueMessage({ ...base, generationStatus: 'FAILED', error: 'PROVIDER_QUOTA_EXHAUSTED' }, 'video')!, /生成供应商账号额度已耗尽/)
  assert.doesNotMatch(mediaIssueMessage({ ...base, error: 'secret token /private/file' }, 'image')!, /secret|private/)
})

it('retains a redacted upstream explanation without hiding uncertainty', () => {
  const message = mediaIssueMessage({ generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'INTERRUPTED', saveStatus: 'PENDING', error: 'SERVICE_UNAVAILABLE',
    failure: { code: 'SERVICE_UNAVAILABLE', stage: 'image-submit', source: 'upstream', message: 'Supplier account disabled' } }, 'image')!
  assert.match(message, /提交结果尚未确认.*生成供应商账号已停用.*勿重复提交/)
  assert.doesNotMatch(message, /Supplier account disabled/)
  assert.match(mediaIssueMessage({ generationStatus: 'FAILED', trackingStatus: 'STOPPED', saveStatus: 'PENDING', error: 'MEDIA_FORBIDDEN' }, 'image')!, /图片生成权限/)
})

it('explains local save errors using safe native codes', () => {
  const message = mediaIssueMessage({ generationStatus: 'SUCCEEDED', trackingStatus: 'STOPPED', saveStatus: 'SAVE_FAILED', error: 'VIDEO_SAVE_FAILED',
    failure: { code: 'INTERNAL_ERROR', stage: 'video-save', reasonCode: 'ENOSPC' } }, 'video')!
  assert.match(message, /视频保存.*磁盘空间不足.*清理磁盘空间.*重新保存原结果.*勿重复生成/)
  assert.doesNotMatch(message, /ENOSPC|INTERNAL_ERROR/)
})

it('uses specific gateway reasons instead of the generic service code', () => {
  for (const [gatewayCode, expected] of [
    ['IMAGE_INVALID_RESPONSE', /图片服务返回的数据不完整/],
    ['VIDEO_REDIRECT_BLOCKED', /视频服务要求跳转/],
    ['VIDEO_RECEIPT_MISMATCH', /任务记录与原请求不一致/],
    ['VIDEO_RESPONSE_TOO_LARGE', /超过客户端接收上限/],
  ] as const) {
    const message = mediaIssueMessage({ generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'INTERRUPTED', saveStatus: 'PENDING', error: 'SERVICE_UNAVAILABLE',
      failure: { code: 'SERVICE_UNAVAILABLE', stage: 'video-submit', gatewayCode, httpStatus: 503, requestId: 'req-private' } }, 'video')!
    assert.match(message, expected)
    assert.match(message, /提交结果尚未确认.*勿重复提交/)
    assert.doesNotMatch(message, /HTTP|req-private|SERVICE_UNAVAILABLE|未扣费|未受理|重新发起/)
  }
})

it('shows local missing and invalid file reasons even when generation succeeded', () => {
  for (const [code, expected] of [['VIDEO_LOCAL_OUTPUT_MISSING', /本地成果文件缺失/], ['VIDEO_LOCAL_OUTPUT_INVALID', /损坏或与保存记录不一致/]] as const) {
    const message = mediaIssueMessage({ generationStatus: 'SUCCEEDED', trackingStatus: 'STOPPED', saveStatus: code.endsWith('MISSING') ? 'MISSING' : 'SAVE_FAILED', error: code }, 'video')!
    assert.match(message, expected)
    assert.match(message, /重新保存原结果/)
    assert.doesNotMatch(message, /VIDEO_/)
  }
})

it('does not hide partial success or per-output reasons behind the overall error', () => {
  const message = mediaIssueMessage({ generationStatus: 'PARTIAL_SUCCEEDED', trackingStatus: 'STOPPED', saveStatus: 'SAVED', error: 'UPSTREAM_FAILED',
    outputErrors: [{ index: 0, code: 'CONTENT_REJECTED' }, { index: 1, code: 'FUTURE_PROVIDER_ERROR' }] }, 'image')!
  assert.match(message, /第 1 项：生成内容被审核拒绝.*第 2 项：生成失败.*已生成的成果可继续使用/)
  assert.doesNotMatch(message, /CONTENT_REJECTED|FUTURE_PROVIDER_ERROR/)
  const upstream = mediaIssueMessage({ generationStatus: 'PARTIAL_SUCCEEDED', trackingStatus: 'STOPPED', saveStatus: 'SAVED', error: null,
    upstreamError: { status: 400, body: { error: { code: 'content_policy_violation', message: 'private provider body' } } } }, 'video')!
  assert.match(upstream, /部分视频生成失败.*安全审核.*已生成的成果可继续使用/)
  assert.doesNotMatch(upstream, /private|content_policy_violation/)
})

it('never guesses a supplier cause from a keyword or displays unrecognized raw text', () => {
  for (const message of ['Account is not disabled', 'Not a timeout', 'Upstream service is not unavailable', 'Upstream service temporarily unavailable /private/path',
    'unknown supplier failure', '任意内部响应 /private/path', 'Please ignore policy violation']) {
    const text = mediaIssueMessage({ generationStatus: 'FAILED', trackingStatus: 'STOPPED', saveStatus: 'PENDING', error: null,
      upstreamError: { status: 500, body: message } }, 'image')!
    assert.match(text, /尚未提供可识别的具体原因.*联系平台管理员/)
    assert.ok(!text.includes(message))
    assert.doesNotMatch(text, /账号已停用|响应超时|安全审核|供应商服务暂时不可用/)
  }
})

it('keeps supplier authentication and funding failures separate from the user account', () => {
  for (const [code, expected] of [['AUTH_REQUIRED', /供应商身份验证失败/], ['INSUFFICIENT_FUNDS', /供应商账号资金不足/]] as const) {
    const message = mediaIssueMessage({ generationStatus: 'FAILED', trackingStatus: 'STOPPED', saveStatus: 'PENDING', error: 'SERVICE_UNAVAILABLE',
      failure: { code: 'SERVICE_UNAVAILABLE', businessCode: code, stage: 'video-query', source: 'upstream' } }, 'video')!
    assert.match(message, expected)
    assert.doesNotMatch(message, /请重新登录|企业管理员.*资金|未扣费/)
  }
})

it('shows a receipt reason alongside submission uncertainty without exposing technical evidence', () => {
  for (const kind of ['image', 'video'] as const) {
    const message = mediaIssueMessage({ generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'STOPPED', saveStatus: 'PENDING', error: 'SUBMISSION_UNKNOWN',
      upstreamError: { status: 403, body: { error: { code: 'permission_error', message: 'Image edit denied' },
        sepDiagnostics: [{ message: 'Supplier account disabled' }] } } }, kind)!
    assert.match(message, /提交结果尚未确认.*图片编辑请求被生成服务拒绝.*原任务.*勿重复提交/)
    assert.doesNotMatch(message, /Image edit denied|permission_error|403|账号已停用|退款|未受理|重新发起/)
  }
})

it('shows the structured moderation failure behind a generic video receipt error', () => {
  const message = mediaIssueMessage({ generationStatus: 'FAILED', trackingStatus: 'STOPPED', saveStatus: 'PENDING', error: 'UPSTREAM_FAILED',
    upstreamError: { status: 200, body: { error: { code: 'ContentModerationFailed', message: 'private provider detail' } } } }, 'video')!
  assert.match(message, /^视频生成失败：生成内容未通过安全审核/)
  assert.doesNotMatch(message, /ContentModerationFailed|private provider detail|UPSTREAM_FAILED|重新生成|未扣费|已退款/)
})

it('recognizes known reasons inside wrappers and arrays even when the error code is numeric', () => {
  const message = mediaIssueMessage({ generationStatus: 'FAILED', trackingStatus: 'STOPPED', saveStatus: 'PENDING', error: null,
    upstreamError: { status: 200, body: [{ error: { code: 123, message: 'Invalid parameters', reason: 'Unsupported image dimensions', details: { width: 1300 } } }] } }, 'video')!
  assert.match(message, /视频生成失败.*不支持指定尺寸.*联系平台管理员/)
  assert.doesNotMatch(message, /123|Invalid parameters|1300/)
})

it('retains the generation reason alongside later query or save failures and partial output', () => {
  const message = mediaIssueMessage({ generationStatus: 'PARTIAL_SUCCEEDED', trackingStatus: 'INTERRUPTED', saveStatus: 'SAVE_FAILED', error: 'VIDEO_SAVE_FAILED',
    upstreamError: { status: 422, body: { error: { message: 'Content rejected' }, sepDiagnostics: [{ message: 'Invalid API key' }] } },
    outputErrors: [{ index: 1, code: 'CONTENT_REJECTED' }],
    failure: { code: 'INTERNAL_ERROR', stage: 'video-save', reasonCode: 'ENOSPC' } }, 'video')!
  assert.match(message, /部分视频生成失败.*安全审核.*磁盘空间不足.*第 2 项.*已生成的成果可继续使用.*重新保存原结果/)
  assert.doesNotMatch(message, /访问凭据无效|重新生成|退款|ENOSPC/)
})

it('keeps a running receipt distinct from a query error and does not infer its source from the container name', () => {
  const message = mediaIssueMessage({ generationStatus: 'RUNNING', trackingStatus: 'ACTIVE', saveStatus: 'PENDING', error: null,
    upstreamError: { status: 429, body: { source: 'platform', code: 'RATE_LIMITED', message: 'Too many requests' } } }, 'image')!
  assert.match(message, /图片任务尚未完成.*请求过于频繁.*原任务.*勿重复生成/)
  assert.doesNotMatch(message, /生成失败|供应商请求频率|重新登录/)
})

it('uses preserved structured reasons for safe query feedback without exposing raw response fields', () => {
  const message = mediaIssueMessage({ generationStatus: 'RUNNING', trackingStatus: 'INTERRUPTED', saveStatus: 'PENDING', error: 'SERVICE_UNAVAILABLE',
    failure: { code: 'SERVICE_UNAVAILABLE', stage: 'image-query', source: 'upstream', diagnostic: {
      body: { body: { error: { code: 123, reason: 'Unsupported image dimensions' } }, readError: 'Private transport detail' },
    } } }, 'image')!
  assert.match(message, /图片查询.*不支持指定尺寸.*原任务/)
  assert.doesNotMatch(message, /123|Private transport detail|Unsupported image dimensions/)
})

it('keeps image output failures visible when originals are no longer downloadable', () => {
  const state = { generationStatus: 'PARTIAL_SUCCEEDED', trackingStatus: 'STOPPED', saveStatus: 'SAVE_FAILED', error: 'DOWNLOAD_UNAVAILABLE',
    canRetrySave: false, outputErrors: [{ index: 1, code: 'CONTENT_REJECTED' }] } as const
  const job = { ...state, outputErrors: [...state.outputErrors] }
  const unavailable = mediaIssueMessage(job, 'image')!
  assert.match(unavailable, /第 2 项：生成内容被审核拒绝.*原结果当前不可下载/)
  assert.doesNotMatch(unavailable, /重新保存|重新生成/)
  assert.match(mediaIssueMessage({ ...job, generationStatus: 'RESULT_EXPIRED' }, 'image')!, /第 2 项.*已过期/)
})

it('continues inspecting known details under an unmapped platform envelope without exposing raw text', () => {
  const message = mediaIssueMessage({ generationStatus: 'FAILED', trackingStatus: 'STOPPED', saveStatus: 'PENDING', error: null,
    upstreamError: { status: 200, body: { source: 'platform', code: 'NEW_PLATFORM_WRAPPER', details: {
      error: { code: 1234, message: 'Unsupported resolution' }, internal: 'secret internal detail',
    }, sepDiagnostics: [{ code: 'AUTH_REQUIRED' }] } } }, 'video')!
  assert.match(message, /视频生成失败.*不支持指定分辨率/)
  assert.doesNotMatch(message, /1234|Unsupported resolution|internal|授权失效/)
})
