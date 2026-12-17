import { useEffect, useState } from 'react'
import { ArrowDownToLine, FileOutput, Square } from 'lucide-react'
import type { scriptJobTimeline, ScriptJobView } from '../../shared/script-jobs'

const status: Record<ScriptJobView['state'], string> = {
  queued: '排队中', starting: '正在启动', running: '运行中', cancelling: '正在停止', finished: '脚本已结束',
  failed: '执行失败', 'timed-out': '已超时', cancelled: '本地已停止', interrupted: '已中断', unknown: '待核实',
}
const delivery = { not_requested: '无文件交付', saved: '文件已登记', partial: '部分交付', failed: '交付失败' } as const
const continuation = { pending: '等待整理结果', processing: '正在整理结果', done: '已整理结果', 'needs-review': '整理待核实', cancelled: '已停止整理' } as const
const collection = { collecting: '脚本已退出，正在核验文件', 'awaiting-approval': '脚本已退出，等待文件审批' } as const
const order = (job: ScriptJobView) => job.state === 'unknown' ? 0 : job.endedAt === undefined ? 1 : 2

function useJobClock(running: boolean) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!running) return
    const update = () => setNow(Date.now())
    update()
    const timer = window.setInterval(update, 1000)
    return () => window.clearInterval(timer)
  }, [running])
  return now
}

function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

export function WorkScriptJobs({ jobs, viewResults }: { jobs: readonly ScriptJobView[]; viewResults: () => void }) {
  const [pending, setPending] = useState<string>()
  const [failure, setFailure] = useState<string>()
  const now = useJobClock(jobs.some(job => job.startedAt !== undefined && job.endedAt === undefined))
  if (!jobs.length) return null
  async function control(job: ScriptJobView, action: 'promote' | 'stop') {
    setPending(job.jobId)
    setFailure(undefined)
    try {
      const result = await window.electronAPI?.controlScriptJob?.({ taskId: job.taskId, jobId: job.jobId, action })
      if (!result?.success || !result.accepted) setFailure('任务状态已变化，操作未执行。')
    } catch { setFailure('未能更新脚本任务，请重试。') }
    finally { setPending(undefined) }
  }
  return <section aria-label="后台脚本任务" className="ent-work-process">
    <strong>脚本任务</strong>
    {failure ? <p role="alert">{failure}</p> : null}
    <ol className="ent-timeline">
      {[...jobs].sort((a, b) => order(a) - order(b) || (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt)).map(job => <li key={job.jobId}>
        <span className="ent-timeline-dot" aria-hidden />
        <span className="ent-timeline-body" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
          <strong title={job.purpose}>{job.purpose}</strong>
          {job.recordingFailed ? <small role="status">结果状态未能保存，待核实。</small> : null}
          <span>{job.engine === 'python' ? 'Python' : job.engine === 'powershell' ? 'PowerShell' : job.engine} · {job.collection && job.state !== 'cancelling' ? collection[job.collection] : status[job.state]}{job.delivery ? ` · ${delivery[job.delivery]}` : ''}{job.continuation ? ` · ${continuation[job.continuation]}` : ''}</span>
          <small>{new Date(job.endedAt ?? job.startedAt ?? job.createdAt).toLocaleTimeString()}{job.startedAt !== undefined ? ` · 用时 ${elapsed((job.endedAt ?? now) - job.startedAt)}` : ''}</small>
          {job.state === 'unknown' || job.state === 'cancelled' || job.state === 'timed-out' ? <small>若已提交外部请求，外部结果仍待核实。</small> : null}
          <span>
            {!job.background && job.state === 'running' && !job.collection ? <button type="button" className="ent-btn sm ghost" disabled={pending !== undefined} onClick={() => void control(job, 'promote')}><ArrowDownToLine size={13} aria-hidden />转到后台</button> : null}
            {job.background && (job.endedAt === undefined && job.state !== 'cancelling' || job.continuation === 'pending' || job.continuation === 'processing') ? <button type="button" className="ent-btn sm ghost" disabled={pending !== undefined} onClick={() => void control(job, 'stop')}><Square size={13} aria-hidden />停止</button> : null}
            {job.delivery === 'saved' || job.delivery === 'partial' ? <button type="button" className="ent-btn sm ghost" onClick={viewResults}><FileOutput size={13} aria-hidden />查看结果</button> : null}
          </span>
        </span>
      </li>)}
    </ol>
  </section>
}

export function ScriptJobUpdate({ update, openPanel }: { update: ReturnType<typeof scriptJobTimeline>[number]; openPanel: (panel: 'process' | 'results') => void }) {
  const { phase, at, job } = update
  const hasFiles = phase === 'result' && (job.delivery === 'saved' || job.delivery === 'partial')
  const outcome = phase === 'handoff' ? '已转到后台' : `${status[job.state]}${job.delivery ? ` · ${delivery[job.delivery]}` : ''}${job.continuation ? ` · ${continuation[job.continuation]}` : ''}`
  return <details className="ent-conversation-queue ent-script-job-update">
    <summary title={job.purpose}>后台任务更新 · {job.purpose} · {outcome} <time dateTime={new Date(at).toISOString()}>{new Date(at).toLocaleTimeString()}</time></summary>
    <button type="button" className="ent-btn sm ghost" onClick={() => openPanel('process')}>查看进度</button>
    {hasFiles ? <button type="button" className="ent-btn sm ghost" onClick={() => openPanel('results')}><FileOutput size={13} aria-hidden />查看结果</button> : null}
  </details>
}
