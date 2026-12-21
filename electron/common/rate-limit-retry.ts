import { setTimeout as delay } from 'node:timers/promises'
import type { ApiDiagnostic } from '../../src/shared/api-diagnostic'
import { AppError } from '../errors/app-error'
import { isAuthenticationRateLimit, parseRetryAfter, readApiDiagnostic, retryDenied } from './platform/api-diagnostic'
import { logger } from './logger'
import { errorEnvelope, errorHeader } from './error-envelope'
import { RUNTIME_FAILURE_MESSAGES } from '../../src/shared/runtime-feedback'

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

interface RetryHint { headers?: Record<string, string>; body?: unknown; httpStatus?: number }

function retryHint(diagnostic: RetryHint, now: number, bounded: boolean): number | undefined {
  // Bounded requests must reject an excessive cooldown instead of retrying early.
  const accepted = (ms: number): boolean => bounded || Number.isSafeInteger(ms)
  const headerDelay = (value: string | null): number | undefined => {
    const ms = parseRetryAfter(value, now)
    if (ms !== undefined && accepted(ms)) return ms
    return bounded && value && /^\d+(?:\.\d+)?$/.test(value) ? Number.MAX_VALUE : undefined
  }
  const headers = new Headers(diagnostic.headers)
  const standard = headerDelay(headers.get('retry-after'))
  if (standard !== undefined) return standard
  const body = record(diagnostic.body), error = record(body.error), limit = record(error.rateLimit)
  for (const seconds of [body.retryAfterSeconds, error.retryAfterSeconds, limit.retryAfterSeconds]) {
    if (typeof seconds !== 'number' || seconds < 0 || !Number.isFinite(seconds)) continue
    const ms = Math.ceil(seconds * 1000)
    if (accepted(ms)) return Math.min(Number.MAX_VALUE, ms)
  }
  for (const name of ['retry-after-auth', 'retry-after-chat']) {
    const named = headerDelay(headers.get(name))
    if (named !== undefined) return named
  }
  const value = headers.get('retry-after-ms')
  if (value === null || !/^\d+(?:\.\d+)?$/.test(value)) return undefined
  const ms = Math.ceil(Number(value))
  return accepted(ms) ? Math.min(Number.MAX_VALUE, ms) : undefined
}

/** Model gateway can wrap headers in serialized provider errors. Preserve excessive hints for the caller to reject. */
export function gatewayRetryDelay(diagnostic: RetryHint, now = Date.now()): number | undefined {
  const numeric = (value: unknown, multiplier: number): number | undefined => {
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value.trim()))) return undefined
    const ms = Math.ceil(Number(value) * multiplier)
    return ms >= 0 ? ms : undefined
  }
  const nodes = [...errorEnvelope(diagnostic)]
  for (const item of nodes) {
    for (const headers of [item.headers, item.diagnosticHeaders]) {
      const hint = numeric(errorHeader(headers, 'retry-after-ms'), 1)
        ?? modelRetryAfter(errorHeader(headers, 'retry-after'), now)
      if (hint !== undefined) return hint
      for (const name of ['retry-after-auth', 'retry-after-chat']) {
        const named = modelRetryAfter(errorHeader(headers, name), now)
        if (named !== undefined) return named
      }
    }
  }
  for (const item of nodes) {
    const hint = numeric(item.retryAfterMs ?? item['retry-after-ms'], 1)
      ?? numeric(item.retryAfterSeconds, 1000) ?? modelRetryAfter(errorHeader(item, 'retry-after'), now)
    if (hint !== undefined) return hint
  }
}

function modelRetryAfter(value: string | null, now: number): number | undefined {
  return parseRetryAfter(value, now) ?? (value && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Infinity : undefined)
}

export function rateLimitRetryDelay(diagnostic: RetryHint, now = Date.now()): number | undefined {
  return retryHint(diagnostic, now, false)
}

export function responseRetryDelay(response: Response, diagnostic: ApiDiagnostic, now = Date.now()): number | undefined {
  return parseRetryAfter(response.headers.get('Retry-After'), now)
    ?? (response.status === 429 ? retryHint(diagnostic, now, true) : undefined)
}

export function rateLimitDiagnostic(error: unknown): ApiDiagnostic | undefined {
  const item = record(error), embedded = record(item.error), details = record(item.details)
  const diagnostic = record(item.diagnostic ?? embedded.diagnostic) as ApiDiagnostic
  const status = diagnostic.httpStatus ?? item.statusCode ?? embedded.statusCode ?? details.statusCode
  if (status !== 429) return undefined
  const retryAfterMs = item.retryAfterMs ?? embedded.retryAfterMs
  if (typeof retryAfterMs === 'number' && retryAfterMs >= 0 && retryHint(diagnostic, Date.now(), true) === undefined) {
    return { ...diagnostic, httpStatus: 429, headers: { ...diagnostic.headers,
      'retry-after-ms': String(Math.ceil(retryAfterMs)) } }
  }
  return { ...diagnostic, httpStatus: 429 }
}

export function checkRateLimitAuth(diagnostic: ApiDiagnostic, error: unknown): void {
  if (error instanceof AppError && error.code === 'AUTH_REQUIRED') throw error
  if (isAuthenticationRateLimit([diagnostic, error])) {
    throw new AppError('AUTH_REQUIRED', { message: RUNTIME_FAILURE_MESSAGES.MODEL_AUTH_RATE_LIMITED, diagnostic: { ...diagnostic, retryable: false },
      details: error instanceof AppError ? error.details : undefined, cause: error })
  }
}

export interface RateLimitWait {
  retryAt: number
  diagnostic: ApiDiagnostic
}

/** Per operation, excluding transfer time. Never shorten a server cooldown to fit. */
export function createRateLimitBudget(maxWaitMs: number): (delayMs: number) => boolean {
  let retries = 0
  let remaining = maxWaitMs
  return delayMs => {
    if (retries >= 3 || !Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > remaining) return false
    remaining -= delayMs
    retries++
    return true
  }
}

interface RateLimitRetryOptions {
  signal?: AbortSignal
  maxRetryWaitMs?: number
  timeoutMs?: number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  onWait?: (wait: RateLimitWait | undefined) => void | Promise<void>
  shouldRetry?: (error: unknown) => boolean
  preserveWaitOnAbort?: boolean
}

export async function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  // Node clamps overflowing timers to 1ms; retain long server deadlines in chunks.
  let remaining = ms
  do {
    const chunk = Math.min(2_147_483_647, Math.max(1, remaining))
    await delay(chunk, undefined, { signal })
    remaining -= chunk
  } while (remaining > 0)
}

async function attempt<T>(call: (signal: AbortSignal) => Promise<T>, parent: AbortSignal, timeoutMs?: number): Promise<T> {
  const controller = new AbortController()
  const signal = AbortSignal.any([parent, controller.signal])
  let timer: ReturnType<typeof setTimeout> | undefined
  let aborted = () => {}
  try {
    signal.throwIfAborted()
    if (timeoutMs !== undefined) timer = setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs)
    return await Promise.race([call(signal), new Promise<never>((_, reject) => {
      aborted = () => reject(signal.reason)
      signal.addEventListener('abort', aborted, { once: true })
      if (signal.aborted) aborted()
    })])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', aborted)
  }
}

/** Only an actual HTTP 429 retries the same call. Network uncertainty is left to original-request recovery. */
export async function retryRateLimited<T>(call: (signal: AbortSignal) => Promise<T>, options: RateLimitRetryOptions = {}): Promise<T> {
  const signal = options.signal ?? new AbortController().signal
  const reserve = options.maxRetryWaitMs === undefined ? undefined : createRateLimitBudget(options.maxRetryWaitMs)
  let failures = 0
  let waiting = false
  try {
    for (;;) {
      signal.throwIfAborted()
      try { return await attempt(call, signal, options.timeoutMs) } catch (error) {
        signal.throwIfAborted()
        const diagnostic = rateLimitDiagnostic(error)
        if (!diagnostic) throw error
        checkRateLimitAuth(diagnostic, error)
        if (retryDenied([diagnostic, error])) throw error
        if (options.shouldRetry?.(error) === false) throw error
        const hint = retryHint(diagnostic, Date.now(), !!reserve)
        const ms = hint || Math.min(30_000, 1000 * 2 ** Math.min(failures, 5))
        if (!Number.isSafeInteger(ms) || (reserve && !reserve(ms))) throw error
        failures++
        waiting = true
        await options.onWait?.({ retryAt: Date.now() + ms, diagnostic })
        logger.child('rate-limit').warn('request rate limited; waiting to retry original operation', { retry: failures, waitMs: ms, diagnostic })
        await (options.sleep ?? waitForRetry)(ms, signal)
      }
    }
  } finally {
    if (waiting && !(options.preserveWaitOnAbort && signal.aborted)) await options.onWait?.(undefined)
  }
}

export async function fetchRateLimited(call: (signal: AbortSignal) => Promise<Response>, options: RateLimitRetryOptions & {
  operation?: string
  secrets?: readonly string[]
} = {}): Promise<Response> {
  return retryRateLimited(async signal => {
    const response = await call(signal)
    if (response.status !== 429) return response
    const diagnostic = await readApiDiagnostic(response, options.operation, { signal, secrets: options.secrets })
    throw new AppError('RATE_LIMITED', { diagnostic })
  }, options)
}
