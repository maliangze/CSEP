export interface ScriptExecutionResult {
  status: 'finished' | 'timed-out' | 'cancelled'
  exitCode: number | null
  /** Reported by the host for an unexpected termination, never inferred from script output. */
  terminationSignal?: NodeJS.Signals
  stdout: string
  stderr: string
  truncated: boolean
}

/** Backends must finish tearing down the execution scope before passing its result here. */
export async function withSuccessfulScriptOutput<T extends ScriptExecutionResult, Output>(
  result: T,
  signal: AbortSignal | undefined,
  collect: () => Promise<Output>,
): Promise<Output | undefined> {
  if (result.status !== 'finished' || result.exitCode !== 0) return undefined
  signal?.throwIfAborted()
  // After collection starts, let the publisher report any committed files, even on cancellation.
  return collect()
}
