export interface ScriptJobView {
  jobId: string
  taskId: string
  runId: string
  engine: string
  purpose: string
  state: 'queued' | 'starting' | 'running' | 'cancelling' | 'finished' | 'failed' | 'timed-out' | 'cancelled' | 'interrupted' | 'unknown'
  background: boolean
  createdAt: number
  startedAt?: number
  handedOffAt?: number
  endedAt?: number
  version: number
  delivery?: 'not_requested' | 'saved' | 'partial' | 'failed'
  collection?: 'collecting' | 'awaiting-approval'
  continuation?: 'pending' | 'processing' | 'done' | 'needs-review' | 'cancelled'
  recordingFailed?: true
}

export function summarizeScriptJobs(jobs: readonly ScriptJobView[]) {
  const active = jobs.filter(job => job.background && (job.endedAt === undefined || job.continuation === 'pending' || job.continuation === 'processing'))
  const queued = active.filter(job => job.state === 'queued').length
  const collecting = active.filter(job => job.endedAt !== undefined || job.collection !== undefined).length
  const needsReview = jobs.filter(job => job.collection === 'awaiting-approval' || job.recordingFailed || job.continuation === 'needs-review' || job.state === 'unknown' || job.background &&
    (job.delivery === 'partial' || job.delivery === 'failed' || job.state === 'failed' || job.state === 'timed-out')).length
  return { active: active.length, queued, collecting, needsReview }
}

export function scriptJobSummaryText(summary: { active: number; queued: number; collecting?: number; needsReview: number } | undefined): string {
  if (!summary) return ''
  const { active, queued, collecting = 0, needsReview } = summary
  return [needsReview ? `${needsReview} 项待核实` : '', active > queued + collecting ? `后台运行 ${active - queued - collecting} 项` : '',
    queued ? `后台排队 ${queued} 项` : '', collecting ? `正在整理 ${collecting} 项` : ''].filter(Boolean).join(' · ')
}

export function scriptJobTimeline(jobs: readonly ScriptJobView[]) {
  return jobs.flatMap(job => {
    const updates = []
    if (job.background) updates.push({ id: `${job.jobId}:handoff`, at: job.handedOffAt ?? job.createdAt, phase: 'handoff' as const, job })
    if ((job.background || job.state === 'unknown') && job.endedAt !== undefined) {
      updates.push({ id: `${job.jobId}:result`, at: job.endedAt, phase: 'result' as const, job })
    }
    return updates
  }).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
}

export function scriptJobNotice(job: ScriptJobView): string | undefined {
  if (job.recordingFailed) return
  if (job.background && job.collection === 'awaiting-approval') return '后台成果待审批'
  if (!(job.background || job.state === 'unknown') || job.endedAt === undefined) return
  if (job.state === 'unknown' || job.continuation === 'needs-review') return '后台任务待核实'
  if (job.state === 'failed' || job.state === 'timed-out' || job.delivery === 'failed' || job.delivery === 'partial') return '后台任务未完整交付'
  if (job.continuation === 'pending' || job.continuation === 'processing') return
  if (job.delivery === 'saved') return '后台成果已登记'
  if (job.state === 'finished') return '后台脚本已结束'
}
