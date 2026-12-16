import type { z } from 'zod'
import type { CorrectionReason, ReportCorrection } from '../../src/shared/scheduled-creation'

export const MODEL_OUTPUT_CORRECTIONS = 2
export const MODEL_OUTPUT_CORRECTION_MS = 30_000
export const SCHEDULED_WORK_PLAN_CORRECTION_MS = 120_000

export type ModelOutputStop = 'repeated-error' | 'attempt-limit' | 'correction-timeout'
export type { ReportCorrection }

export class ModelOutputCorrection {
  private readonly controller = new AbortController()
  private timer?: ReturnType<typeof setTimeout>
  private previous?: string
  attempts = 0
  readonly signal: AbortSignal = this.controller.signal

  constructor(private readonly report?: ReportCorrection, private readonly timeoutMs = MODEL_OUTPUT_CORRECTION_MS) {}

  next(key: string, reason: CorrectionReason = 'fields'): ModelOutputStop | undefined {
    if (this.signal.aborted) return 'correction-timeout'
    if (key === this.previous) return 'repeated-error'
    if (this.attempts >= MODEL_OUTPUT_CORRECTIONS) return 'attempt-limit'
    this.previous = key
    this.attempts++
    this.timer ??= setTimeout(() => this.controller.abort(), this.timeoutMs)
    try { this.report?.(this.attempts === 1 ? 1 : 2, reason) } catch { /* Progress is observational. */ }
    return undefined
  }

  dispose(): void { clearTimeout(this.timer) }
}

export function fieldIssueKey(issues: readonly z.core.$ZodIssue[]): string {
  return [...new Set(issues.flatMap(issue => {
    const path = JSON.stringify(issue.path.map(String))
    if (issue.code === 'invalid_union') return [`${path}:${issue.code}`, ...issue.errors.map(fieldIssueKey)]
    if (issue.code === 'unrecognized_keys') return issue.keys.map(key => `${path}:${issue.code}:${JSON.stringify(key)}`)
    return [`${path}:${issue.code}`]
  }))].sort().join('\n')
}

export function correctionStopMessage(reason: ModelOutputStop): string {
  return reason === 'correction-timeout' ? '自动修正超时。' : '校验失败，已停止自动修正。'
}
