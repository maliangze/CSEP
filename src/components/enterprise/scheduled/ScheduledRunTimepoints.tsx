import type { Ref } from 'react'
import type { ScheduledOccurrence } from '../../../shared/scheduled-tasks'
import { scheduledRunRecordedAt } from '../../../shared/scheduled-task-state'
import { scheduleTime, scheduledRunPresentation } from '../../../features/enterprise/scheduled-task-model'

export function RunStatus({ run }: { run: ScheduledOccurrence }) {
  const { label, tone } = scheduledRunPresentation(run)
  return <span className={`ent-sch-status ent-sch-run-status ${tone}`}>{label}</span>
}

export function manualRunSuffix(run: ScheduledOccurrence): string {
  if (run.manualRetry?.kind === 'run-now') return ' · 立即执行'
  return run.manualRetry?.kind === 'rerun' ? ' · 重新执行' : run.manualRetry ? ' · 手动重试' : ''
}

export function ScheduledRunTimepoints({ runs, selectedId, onSelect, listRef, unavailable }: {
  runs: readonly ScheduledOccurrence[]
  selectedId?: string
  onSelect(run: ScheduledOccurrence): void
  listRef?: Ref<HTMLDivElement>
  unavailable?(run: ScheduledOccurrence): boolean
}) {
  return <div ref={listRef} className="ent-sch-timepoints" role="group" aria-label="执行时间点">
    {runs.map(run => <button type="button" key={run.id} aria-pressed={selectedId === run.id}
      disabled={unavailable?.(run)} onClick={() => onSelect(run)}>
      <strong>{scheduleTime(scheduledRunRecordedAt(run), run.input.timezone)}{manualRunSuffix(run)}</strong>
      <span className="ent-sch-timepoint-meta"><RunStatus run={run} /><small>{run.attempts.length} 次启动尝试</small></span>
    </button>)}
  </div>
}
