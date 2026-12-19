import type { ApiDiagnostic } from '../../../src/shared/api-diagnostic'
import { gatewayRetryDelay } from '../../common/rate-limit-retry'
import { gatewayDecision, type GatewayRetryMetadata } from '../../errors/gateway-response-error'
import { RUNTIME_FAILURE_MESSAGES } from '../../../src/shared/runtime-feedback'

export const MAX_GATEWAY_RETRY_WAIT_MS = 5 * 60_000

function numericDelay(value: string | null, multiplier: number): number | undefined {
  if (value === null || !/^\d+(?:\.\d+)?$/.test(value.trim())) return undefined
  const delay = Number(value) * multiplier
  return Math.ceil(delay)
}

function retryAfter(headers: Headers, now: number): number | undefined {
  const milliseconds = numericDelay(headers.get('retry-after-ms'), 1)
  if (milliseconds !== undefined) return milliseconds
  const value = headers.get('retry-after')
  const seconds = numericDelay(value, 1000)
  if (seconds !== undefined) return seconds
  // Do not let Date.parse reinterpret malformed numeric values as calendar dates.
  if (!value || !/[a-z]/i.test(value) || !value.includes(',')) return undefined
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined
}

export function waitForGatewayRetry(delayMs: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + delayMs
    const cleanup = () => signal?.removeEventListener('abort', abort)
    const abort = () => {
      clearTimeout(timer)
      cleanup()
      reject(new DOMException('Gateway retry cancelled.', 'AbortError'))
    }
    let timer: ReturnType<typeof setTimeout>
    const schedule = () => {
      timer = setTimeout(() => {
        if (Date.now() < deadline) schedule()
        else { cleanup(); resolve() }
      }, Math.min(2_147_483_647, Math.max(0, deadline - Date.now())))
    }
    schedule()
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}

/** Per-session timing only. Pi remains the sole owner of retry decisions and attempts. */
export class GatewayRetryWait {
  isRateLimited = false
  metadata: GatewayRetryMetadata = {}
  private responseHintMs: number | undefined
  private hintMs: number | undefined
  private pendingMs = 0
  private attempt = 0
  private blocked = false
  terminalError: string | undefined
  terminalFailure: string | undefined

  reset(): void {
    this.isRateLimited = false
    this.metadata = {}
    this.responseHintMs = undefined
    this.hintMs = undefined
    this.pendingMs = 0
    this.attempt = 0
    this.blocked = false
    this.terminalError = undefined
    this.terminalFailure = undefined
  }

  inspect(response: Response, now = Date.now()): boolean {
    this.metadata = {}
    this.isRateLimited = response.status === 429
    const hasRetryHint = response.status === 429 || (response.status >= 500 && response.status < 600)
    this.responseHintMs = retryAfter(response.headers, now)
    this.hintMs = hasRetryHint ? this.responseHintMs : undefined
    this.blocked = response.headers.get('x-should-retry') === 'false' && !response.ok
    return this.canRetry()
  }

  // A proxy's 5xx may wrap a non-retryable rejection or a genuine long 429 cooldown.
  inspectDiagnostic(diagnostic: ApiDiagnostic, decision: { metadata: GatewayRetryMetadata; disallowsRetry: boolean } = gatewayDecision(diagnostic)): boolean {
    this.metadata = decision.metadata
    this.isRateLimited = this.metadata.reasonCode === 'RATE_LIMITED' || this.metadata.reasonCode === 'MODEL_CONCURRENCY_LIMIT'
    if (this.hintMs === undefined && (this.isRateLimited || (diagnostic.httpStatus ?? 0) >= 500 || this.metadata.reasonCode === 'MODEL_TIMEOUT')) {
      this.hintMs = this.responseHintMs ?? gatewayRetryDelay(diagnostic)
    }
    this.blocked ||= decision.disallowsRetry || diagnostic.retryable === false
    return this.canRetry()
  }

  private canRetry(): boolean {
    this.terminalError = undefined
    this.terminalFailure = undefined
    if (this.blocked) return false
    if (this.hintMs !== undefined && (!Number.isSafeInteger(Date.now() + this.hintMs) || !this.isRateLimited && this.hintMs > MAX_GATEWAY_RETRY_WAIT_MS)) {
      if (this.isRateLimited) this.terminalFailure = RUNTIME_FAILURE_MESSAGES.MODEL_RATE_WAIT_INVALID
      else if (this.metadata.reasonCode === 'MODEL_TIMEOUT') this.terminalFailure = RUNTIME_FAILURE_MESSAGES.MODEL_TIMEOUT_WAIT_EXCEEDED
      else if (this.metadata.reasonCode === 'SERVICE_UNAVAILABLE') this.terminalFailure = RUNTIME_FAILURE_MESSAGES.MODEL_SERVICE_WAIT_EXCEEDED
      this.terminalError = `Gateway recovery requires ${this.hintMs} ms, exceeding the ${MAX_GATEWAY_RETRY_WAIT_MS} ms retry wait limit.`
      return false
    }
    return true
  }

  schedule(): number {
    this.attempt++
    this.pendingMs = this.hintMs ?? Math.min(2000 * 2 ** (this.attempt - 1), MAX_GATEWAY_RETRY_WAIT_MS)
    this.hintMs = undefined
    return this.pendingMs
  }

  async wait(signal?: AbortSignal | null): Promise<void> {
    if (this.terminalError) throw new Error(this.terminalError)
    if (this.blocked) throw new Error('Gateway disabled automatic retry for this response.')
    const delay = this.pendingMs
    this.pendingMs = 0
    if (delay > 0 || signal?.aborted) await waitForGatewayRetry(delay, signal)
    this.metadata = {}
    this.isRateLimited = false
  }
}
