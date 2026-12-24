export const DEFAULT_SCRIPT_JOB_TIMEOUT_MS = 30 * 60_000
export const MAX_SCRIPT_JOB_TIMEOUT_MS = 2 * 60 * 60_000
export const SCRIPT_FRONT_WAIT_MS = 120_000
export const SCHEDULED_RUN_TIMEOUT_MS = 4 * 60 * 60_000
export const SCRIPT_CLEANUP_RESERVE_MS = 30_000

export function validScriptJobTimeout(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms >= 1 && ms <= MAX_SCRIPT_JOB_TIMEOUT_MS
}

export function boundedScriptTimeout(timeoutMs: number, remainingScheduledTime?: () => number): number {
  if (!validScriptJobTimeout(timeoutMs)) throw new Error('Invalid script execution deadline.')
  if (!remainingScheduledTime) return timeoutMs
  const budget = Math.floor(remainingScheduledTime() - SCRIPT_CLEANUP_RESERVE_MS)
  if (!Number.isFinite(budget) || budget < 1) throw new Error('定时任务剩余时间不足，未启动脚本。')
  return Math.min(timeoutMs, budget)
}
