import { MEDIA_QUOTE_CONFIRMATION, mediaQuoteConfirmation } from '../../src/shared/media-quote-confirmation'
import type { MediaQuotePreferenceAction } from '../../src/shared/media-quote-confirmation'
import type { ToolAuthorizationRequest } from '../../src/shared/types'
import type { MediaQuotePreferenceStore } from '../data/media-quote-preference-store'
import type { TaskOwnerScope } from '../data/scope-path'
import { AppError } from '../errors/app-error'
import { requireScope, type ScopeSource } from './scope-guard'

type ApprovalBinding = Pick<ToolAuthorizationRequest, 'taskId' | 'runId' | 'subscriptionId'>
type Price = { amount: string | null; currency: string | null; expiresAt: number }
type Quote = Price & ({ kind: 'image'; count?: number } | { kind: 'video'; durationSeconds?: number; personalCny?: string })

export type ConfirmMediaQuote = (scope: TaskOwnerScope, binding: ApprovalBinding, quote: Quote, signal: AbortSignal) => Promise<boolean>

const approvalDetails = { stage: 'media-quote-approval', source: 'client', submissionState: 'not_submitted', billingState: 'not_reserved' }

export class MediaQuoteDeclined extends AppError {
  constructor() { super('MEDIA_QUOTE_DECLINED', { details: approvalDetails }) }
}

export class MediaQuoteApproval {
  constructor(private readonly options: {
    source: ScopeSource
    revision: () => number
    store: Pick<MediaQuotePreferenceStore, 'read' | 'write'>
    request: (input: Omit<ToolAuthorizationRequest, 'requestId' | 'timestamp'>, signal: AbortSignal) => Promise<{ approved: boolean; reason: string }>
  }) {}

  private assertActive(scope: TaskOwnerScope, revision: number) {
    const active = requireScope(this.options.source)
    if (revision !== this.options.revision() || active.memberId !== scope.memberId || active.enterpriseId !== scope.enterpriseId) {
      throw new AppError('AUTH_REQUIRED')
    }
  }

  async preference(action: MediaQuotePreferenceAction): Promise<boolean> {
    const scope = requireScope(this.options.source), revision = this.options.revision()
    if (action.type === 'set') await this.options.store.write(scope, action.enabled)
    const enabled = action.type === 'set' ? action.enabled : await this.options.store.read(scope)
    this.assertActive(scope, revision)
    return enabled
  }

  readonly confirm: ConfirmMediaQuote = async (scope, binding, { expiresAt, ...quote }, signal) => {
    signal.throwIfAborted()
    const revision = this.options.revision()
    this.assertActive(scope, revision)
    if (quote.currency === 'MOCK' || (quote.amount !== null && /^0+(?:\.0+)?$/.test(quote.amount))) return false
    const enabled = await this.options.store.read(scope)
    this.assertActive(scope, revision)
    signal.throwIfAborted()
    if (!enabled) return false
    const input = mediaQuoteConfirmation.safeParse(quote)
    if (!input.success) throw new AppError('MEDIA_QUOTE_APPROVAL_UNAVAILABLE', { details: approvalDetails })
    const assertQuote = () => {
      if (expiresAt <= Date.now()) throw new AppError('QUOTE_EXPIRED', { feedback: { reason: 'media-quote-expired-before-submit' }, details: approvalDetails })
    }
    assertQuote()
    const decision = await this.options.request({ ...binding, toolName: MEDIA_QUOTE_CONFIRMATION, input: input.data,
      registeredTool: true, expiresAt }, signal)
    signal.throwIfAborted()
    this.assertActive(scope, revision)
    if (!decision.approved) {
      if (decision.reason === 'timeout') throw new AppError('MEDIA_QUOTE_APPROVAL_TIMEOUT', { details: approvalDetails })
      if (decision.reason === 'user_response') throw new MediaQuoteDeclined()
      throw new AppError('MEDIA_QUOTE_APPROVAL_UNAVAILABLE', { details: approvalDetails })
    }
    assertQuote()
    return true
  }
}
