import type { ApiDiagnostic } from '../../src/shared/api-diagnostic'
import { RUNTIME_FAILURE_MESSAGES, parseRuntimeRetryInfo, type RuntimeFailureCode, type RuntimeRetryInfo } from '../../src/shared/runtime-feedback'
import { errorEnvelope, errorHeader, errorStatuses, isSerializedError } from '../common/error-envelope'

type RequestFailure = Extract<RuntimeFailureCode, 'MODEL_CONTEXT_EXCEEDED' | 'MODEL_SESSION_CONTEXT_EXPIRED' | 'MODEL_UNSUPPORTED_PARAMETER'
  | 'REQUEST_DENIED' | 'MODEL_PROVIDER_AUTH_FAILED' | 'MODEL_AUTH_RATE_LIMITED' | 'AUTH_REQUIRED'
  | 'MODEL_PAYMENT_REQUIRED' | 'COMPUTE_BILL_OUTSTANDING' | 'MODEL_RESPONSE_INTERRUPTED' | 'MODEL_INVALID_COMPLETION'
  | 'MODEL_INSUFFICIENT_FUNDS' | 'MODEL_QUOTA_EXCEEDED'
  | 'MODEL_TOOL_SCHEMA_INCOMPATIBLE' | 'MODEL_OUTPUT_SCHEMA_INVALID' | 'MODEL_INVALID_REQUEST' | 'RATE_LIMITED'
  | 'MODEL_REQUEST_TOO_LARGE' | 'MODEL_TIMEOUT' | 'MODEL_CONCURRENCY_LIMIT'>

export interface GatewayRetryMetadata {
  reasonCode?: RuntimeFailureCode
  retryInfo?: RuntimeRetryInfo
}

// Pi recognizes this wording and can compact the conversation before retrying.
export const SDK_CONTEXT_OVERFLOW = 'maximum context length exceeded'
export const LEGACY_MODEL_VALIDATION_PREFIX = '模型请求参数无效：'

// A generic token-limit message may be a rate limit or an output-parameter limit.
const CONTEXT_REJECTION = /^(?:(?:(?:this|the) (?:model|endpoint)['’]s )?maximum context length\b|context[ _](?:length|window)[ _](?:exceeded|overflow)\b|prompt is too long\b|(?:your |the )?input exceeds the context window\b|(?:requested token count|input length(?: \([\d,]+\))?) exceeds (?:the )?(?:model['’]s )?maximum context length\b)/i
// The SDK also accepts vague token-count complaints and byte-size errors. They do not prove context overflow.
const CONTEXT_CLUE = /\b(?:context[ _](?:window|length|size)|prompt|input|model token limit|length of the messages)\b/i
const OUTPUT_TOKEN_FIELD = /^max_(?:output_|completion_)?tokens$/i
const TOKEN_REJECTION = /^(?:too many tokens\b|(?:output )?token limit exceeded\b)/i
const SESSION_CONTEXT_REJECTION = /^(?:会话上下文(?:引用)?已失效(?=[，。；：.,;:]|$)|(?:the )?(?:session|conversation) context(?: reference)? (?:has expired|is (?:expired|invalid|no longer valid))(?=[.,;:]|$)|previous response(?: with id ['"][\w-]+['"])? (?:was )?not found(?=[.,;:]|$))/i

function billingFailure(code: string, reason = ''): 'MODEL_INSUFFICIENT_FUNDS' | 'MODEL_QUOTA_EXCEEDED' | undefined {
  if (/(?:^|_)(?:INSUFFICIENT_FUNDS|INSUFFICIENT_BALANCE|BALANCE_INSUFFICIENT|BALANCE_EXHAUSTED)$/i.test(code) || /\b(?:insufficient (?:funds|balance)|balance (?:is )?insufficient)\b|余额不足/i.test(reason)) return 'MODEL_INSUFFICIENT_FUNDS'
  if (/(?:^|_)(?:INSUFFICIENT_QUOTA|QUOTA_EXCEEDED|QUOTA_EXHAUSTED|QUOTA_INSUFFICIENT)$/i.test(code) || /\b(?:insufficient quota|quota (?:has been )?(?:exceeded|exhausted))\b|额度不足/i.test(reason)) return 'MODEL_QUOTA_EXCEEDED'
}

/** Inspect only error envelopes, never arbitrary request fields or echoed inputs. */
function inspectModelFailure(value: unknown, sdkOverflow?: (message: string) => boolean, gateway?: ApiDiagnostic) {
  const specific = new Set<RequestFailure>()
  let retryDenied = false
  let retryRequested = false
  let billing: ReturnType<typeof billingFailure>
  let billingHint: ReturnType<typeof billingFailure>
  let invalid = false
  let rateLimited = false
  let authLimited = false
  let paymentRequired = false
  let outstanding = false
  let concurrency = false
  let providerAuth = false
  let streamFailure: 'MODEL_RESPONSE_INTERRUPTED' | 'MODEL_INVALID_COMPLETION' | undefined
  let retryInfo: RuntimeRetryInfo | undefined
  let conflictingCounts = false
  let accessFailure: 'REQUEST_DENIED' | 'MODEL_PROVIDER_AUTH_FAILED' | undefined
  let validationTarget = false
  let outputTokenField = false
  let tokenRejected = false
  let contextMatched = false
  let tooLarge = false
  let timeout = false
  let serviceFailure = false
  for (const item of errorEnvelope(value)) {
    retryRequested ||= item.retryable === true
    retryDenied ||= item.retryable === false
      || [item.headers, item.diagnosticHeaders].some(headers => errorHeader(headers, 'x-should-retry')?.trim().toLowerCase() === 'false')
    const codes = [item.code, item.type].filter((code): code is string => typeof code === 'string').map(code => code.toLowerCase())
    for (const code of codes) billing ??= billingFailure(code)
    const input = typeof item.message === 'string' ? item.message : ''
    const serialized = isSerializedError(input.trimStart())
    if (!serialized) billingHint ??= billingFailure('', input)
    const legacy = input.startsWith(LEGACY_MODEL_VALIDATION_PREFIX)
    // Serialized envelopes are traversed structurally. Their raw text can contain echoed request fields.
    const text = serialized ? '' : legacy ? input.slice(LEGACY_MODEL_VALIDATION_PREFIX.length).trim() : input
    const field = typeof item.param === 'string' ? item.param : typeof item.field === 'string' ? item.field : ''
    outputTokenField ||= OUTPUT_TOKEN_FIELD.test(field)
    tokenRejected ||= !serialized && TOKEN_REJECTION.test(text.trimStart())
    const statuses = errorStatuses(item)
    serviceFailure ||= statuses.some(status => status >= 500 && status < 600)
    authLimited ||= codes.includes('gateway_auth_rate_limit_exceeded')
    paymentRequired ||= statuses.includes(402) || codes.some(code => /(?:^|_)payment_required$/.test(code))
    invalid ||= statuses.includes(400) || statuses.includes(422)
    outstanding ||= codes.includes('compute_bill_outstanding')
    if (codes.includes('upstream_incomplete_stream')) streamFailure ??= 'MODEL_RESPONSE_INTERRUPTED'
    if (codes.includes('upstream_invalid_completion')) streamFailure ??= 'MODEL_INVALID_COMPLETION'
    providerAuth ||= codes.some(code => code === 'invalid_api_key' || code === 'authentication_error')
      || (!serialized && /\binvalid (?:provider )?api key\b/i.test(input))
    concurrency ||= codes.some(code => /concurrenc(?:y|e).*limit|too_many_concurrent/.test(code))
      || (!serialized && /\b(?:concurrency limit|too many concurrent)\b|并发(?:数)?(?:已达|超出|上限)/i.test(input))
    const info = parseRuntimeRetryInfo(item)
    if (info && !retryInfo) retryInfo = info
    else if (info && retryInfo && info.rule === retryInfo.rule && info.count !== undefined) {
      if (retryInfo.count === undefined) retryInfo = info
      else if (retryInfo.count !== info.count || retryInfo.limit !== info.limit) conflictingCounts = true
    }
    if (statuses.includes(403)) accessFailure ??= 'REQUEST_DENIED'
    else if (statuses.includes(401)) accessFailure ??= 'MODEL_PROVIDER_AUTH_FAILED'
    tooLarge ||= statuses.includes(413)
    timeout ||= statuses.includes(408) || statuses.includes(504)
    if (statuses.includes(429) || codes.includes('platform_admission_rejected')
      || codes.some(code => /^(?:rate_limit(?:_error|_exceeded)?|rate_limited|too_many_requests|throttlingexception|429)$/.test(code))) rateLimited = true
    // A suggested output adjustment is not a rejection of that parameter.
    validationTarget ||= /^(?:max_(?:output_|completion_)?tokens|tools?|response_format|text\.format)\b/i.test(field)
      || /\boutput token limit\b|^(?:invalid\s+)?max_(?:output_|completion_)?tokens\b/i.test(text)
      || /\bmax_(?:output_|completion_)?tokens\b/i.test(text) && !/\b(?:input|prompt|context)\b/i.test(text)
    const schemaValidation = codes.some(code => ['invalid_json_schema', 'invalid_tool_schema', 'invalid_response_format_schema'].includes(code))
      || /\binvalid[ _](?:(?:json|tool|function)[ _])?schema\b|\b(?:json|tool|function)[ _]schema[ _](?:validation[ _](?:failed|error)|(?:is[ _])?invalid)\b/i.test(text)
    if (codes.includes('session_context_expired') || codes.includes('previous_response_not_found')
      || SESSION_CONTEXT_REJECTION.test(text.trim())) specific.add('MODEL_SESSION_CONTEXT_EXPIRED')
    if (codes.includes('context_length_exceeded')) specific.add('MODEL_CONTEXT_EXCEEDED')
    else if (codes.includes('unsupported_parameter') || /^(?:unsupported parameter|unknown parameter)\b|^parameter\s+[\w.'"\x60-]+\s+is not supported\b/i.test(text)) {
      specific.add('MODEL_UNSUPPORTED_PARAMETER')
    } else if (schemaValidation) {
      validationTarget = true
      const output = codes.includes('invalid_response_format_schema') || /^(?:response_format|text\.format)(?:$|\.|\[)/i.test(field)
        || /\bschema (?:for|in|of) (?:the )?['"\x60]?(?:response_format|text\.format|output schema|structured output)\b/i.test(text)
      const tool = codes.includes('invalid_tool_schema') || /^tools?(?:$|\.|\[)/i.test(field)
        || /\bschema (?:for|in|of) (?:the )?['"\x60]?(?:tool|function)\b|\b(?:invalid (?:tool|function) schema|tool schema (?:validation failed|is invalid))\b/i.test(text)
      if (output) specific.add('MODEL_OUTPUT_SCHEMA_INVALID')
      if (tool) specific.add('MODEL_TOOL_SCHEMA_INCOMPATIBLE')
      invalid = true
    } else {
      if (legacy || codes.includes('invalid_request_error')) invalid = true
      if (!serialized) contextMatched ||= CONTEXT_REJECTION.test(text) || CONTEXT_CLUE.test(text) && !!sdkOverflow?.(text)
    }
  }
  let request: RequestFailure | undefined
  const upstream = gateway?.source === 'upstream' || gateway?.httpStatus === 200
  if (authLimited) request = 'MODEL_AUTH_RATE_LIMITED'
  else if (gateway?.httpStatus === 401) request = upstream ? 'MODEL_PROVIDER_AUTH_FAILED' : 'AUTH_REQUIRED'
  else if (gateway?.httpStatus === 403) request = upstream && providerAuth ? 'MODEL_PROVIDER_AUTH_FAILED' : 'REQUEST_DENIED'
  else if (accessFailure) request = accessFailure
  else if (outstanding) request = 'COMPUTE_BILL_OUTSTANDING'
  else if (billing) request = billing
  else if (paymentRequired) request = billingHint ?? 'MODEL_PAYMENT_REQUIRED'
  else if (upstream && providerAuth) request = 'MODEL_PROVIDER_AUTH_FAILED'
  else if (tooLarge) request = 'MODEL_REQUEST_TOO_LARGE'
  else if (timeout) request = 'MODEL_TIMEOUT'
  else if ((rateLimited || gateway?.httpStatus === 200) && billingHint) request = billingHint
  else if (rateLimited || (gateway?.httpStatus === 200 && (retryInfo || concurrency))) {
    const concurrent = retryInfo?.rule ? retryInfo.rule !== 'provider-rate' : concurrency
    request = concurrent ? 'MODEL_CONCURRENCY_LIMIT' : 'RATE_LIMITED'
  } else if (streamFailure) request = streamFailure
  // Conflicting provider codes are not sufficient evidence for automatic compaction.
  else if (specific.size) request = specific.size === 1 ? specific.values().next().value : 'MODEL_INVALID_REQUEST'
  else if (contextMatched) request = validationTarget ? 'MODEL_INVALID_REQUEST' : 'MODEL_CONTEXT_EXCEEDED'
  else if (invalid || (outputTokenField && tokenRejected)) request = 'MODEL_INVALID_REQUEST'
  if (conflictingCounts && retryInfo) retryInfo = { rule: retryInfo.rule, dimension: retryInfo.dimension }
  return { request, retryDenied, retryRequested, retryInfo, serviceFailure }
}

export function modelRequestFailure(value: unknown, sdkOverflow?: (message: string) => boolean): RequestFailure | undefined {
  return inspectModelFailure(value, sdkOverflow).request
}

/** Recognize request rejection even when a proxy wraps the provider's 400 in 502/503. */
export function gatewayDecision(diagnostic: ApiDiagnostic, sdkOverflow?: (message: string) => boolean): {
  request: RequestFailure | undefined; disallowsRetry: boolean; retryRequested: boolean; metadata: GatewayRetryMetadata
} {
  const { request, retryDenied, retryRequested, retryInfo, serviceFailure } = inspectModelFailure(diagnostic, sdkOverflow, diagnostic)
  const disallowsRetry = retryDenied || (request !== undefined
    && request !== 'MODEL_CONTEXT_EXCEEDED' && request !== 'RATE_LIMITED'
    && request !== 'MODEL_CONCURRENCY_LIMIT' && request !== 'MODEL_TIMEOUT'
    && request !== 'MODEL_RESPONSE_INTERRUPTED' && request !== 'MODEL_INVALID_COMPLETION')
  const reasonCode = request ?? (serviceFailure ? 'SERVICE_UNAVAILABLE' : undefined)
  const metadata: GatewayRetryMetadata = reasonCode ? { reasonCode } : {}
  if (retryInfo && (request === 'MODEL_CONCURRENCY_LIMIT' || request === 'RATE_LIMITED')) metadata.retryInfo = retryInfo
  return { request, disallowsRetry, retryRequested, metadata }
}

export function gatewayDisallowsRetry(diagnostic: ApiDiagnostic): boolean {
  return gatewayDecision(diagnostic).disallowsRetry
}

export function gatewayRetryMetadata(diagnostic: ApiDiagnostic): GatewayRetryMetadata {
  return gatewayDecision(diagnostic).metadata
}

export function gatewayFailureMessage(diagnostic: ApiDiagnostic): string {
  return RUNTIME_FAILURE_MESSAGES[gatewayDecision(diagnostic).request ?? 'SERVICE_UNAVAILABLE']
}

/** The provider SDK needs its own error shape; retain raw evidence separately. */
export function gatewaySdkErrorBody(diagnostic: ApiDiagnostic, decision = gatewayDecision(diagnostic)): { error: { message: string } } {
  const message = decision.request ? gatewaySdkStreamFailureMessage(decision)
    : diagnostic.message || RUNTIME_FAILURE_MESSAGES.SERVICE_UNAVAILABLE
  return { error: { message } }
}

export function gatewaySdkStreamFailureMessage({ request, disallowsRetry }: ReturnType<typeof gatewayDecision>): string {
  return request === 'MODEL_CONTEXT_EXCEEDED' && !disallowsRetry ? SDK_CONTEXT_OVERFLOW
    : RUNTIME_FAILURE_MESSAGES[request ?? 'SERVICE_UNAVAILABLE']
}
