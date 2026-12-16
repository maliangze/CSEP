export const DEFAULT_SCRIPT_JOB_TIMEOUT_MS = 30 * 60_000
export const MAX_SCRIPT_JOB_TIMEOUT_MS = 2 * 60 * 60_000
export const SCRIPT_FRONT_WAIT_MS = 120_000

export function validScriptJobTimeout(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms >= 1 && ms <= MAX_SCRIPT_JOB_TIMEOUT_MS
}
