import { ArrowDown, Brain, ChevronDown, ChevronRight, FileOutput, LoaderCircle, RotateCcw, StopCircle } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { SiliconEmployee, WorkItem } from '../../../features/enterprise/types'
import { buildArrangementTranscript, type NodeTranscript, type TranscriptEntry } from '../../../features/enterprise/arrangement-transcript'
import { useArrangementTranscript } from '../../../features/enterprise/use-arrangement-transcript'
import { EmployeeFace } from '../EmployeeFace'
import { DiagnosticExport } from '../DiagnosticExport'
import { MessageContent } from '../MessageContent'
import { StepStateChip } from '../atoms'
import { WorkProcessOperation } from '../WorkProcessOperation'
import type { ElectronAPI } from '../../../shared/ipc'

interface Props {
  work: WorkItem
  employees: SiliconEmployee[]
  scopeKey: string
  busy: boolean
  onStop: (id: string, reason: string) => Promise<boolean>
  onResults: () => void
  scheduledStatus?: string
  onScheduledHistory?: () => void
  scheduledActions?: ReactNode
  embedded?: boolean
  onExportDiagnostic?: ElectronAPI['exportWorkDiagnostic']
}

export function ArrangementTranscript(props: Props) {
  const transcript = useArrangementTranscript(props.work.id, props.scopeKey)
  const activeRunId = props.work.isActive ? props.work.activeRunId : null
  const nodes = useMemo(() => buildArrangementTranscript(props.work.steps, transcript.events, activeRunId), [props.work.steps, transcript.events, activeRunId])
  return <ArrangementTranscriptView key={JSON.stringify([props.scopeKey, props.work.id])} {...props} nodes={nodes}
    onExportDiagnostic={window.electronAPI?.exportWorkDiagnostic} loading={transcript.loading} error={transcript.error} onReload={transcript.reload} />
}

export function ArrangementTranscriptView({ work, employees, nodes, loading = false, error = null, onReload, onStop, onResults, scheduledStatus, onScheduledHistory, scheduledActions, embedded = false, onExportDiagnostic, busy }: Omit<Props, 'scopeKey'> & {
  nodes: NodeTranscript[]; loading?: boolean; error?: string | null; onReload?: () => void
}) {
  const body = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const [hasNewContent, setHasNewContent] = useState(false)
  const active = nodes.filter(node => node.step.state === 'running' || node.step.state === 'waiting-user')
  useEffect(() => {
    if (embedded) return
    if (follow.current && body.current) body.current.scrollTop = body.current.scrollHeight
    else setHasNewContent(true)
  }, [embedded, nodes])
  const jump = (nodeId: string) => {
    follow.current = false
    body.current?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }
  return <section className={`ent-arrangement-transcript${embedded ? ' embedded' : ''}`} aria-label="编排执行过程">
    <div className="ent-transcript-toolbar">
      <div className="ent-transcript-running" aria-label="正在执行的节点">
        {work.scheduledOrigin && !work.isActive ? <span>{scheduledStatus ?? '正在结束任务'}</span>
          : active.length ? <><LoaderCircle size={14} className="ent-spin" aria-hidden /><span>正在执行</span>
          {active.map(node => <button type="button" key={node.step.id} onClick={() => jump(node.step.id)}>{node.step.title}</button>)}</>
          : <span>{scheduledStatus ?? (work.status === 'completed' ? '全部工作已完成' : work.status === 'paused' ? '工作已终止' : work.status === 'failed' ? '工作已中断' : work.isActive ? '正在完成本次执行' : '等待执行')}</span>}
      </div>
      {onScheduledHistory && !work.isActive && <button type="button" className="ent-btn sm ghost" onClick={onScheduledHistory}>查看执行记录</button>}
      {scheduledActions}
      {work.isActive ? <button type="button" className="ent-btn sm ghost" disabled={busy} onClick={() => { void onStop(work.id, '用户终止了这项工作') }}><StopCircle size={14} aria-hidden />终止</button> : null}
    </div>
    <div className="ent-transcript-body" ref={body} onScroll={embedded ? undefined : () => {
      const el = body.current
      if (!el) return
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
      if (follow.current) setHasNewContent(false)
    }}>
      <div className="ent-transcript-content">
        <section className="ent-transcript-goal" aria-label="最初的用户任务"><strong>你</strong><p>{work.goal}</p></section>
        {work.scheduledOrigin && work.stopReason && <p className="ent-transcript-notice" role="status">{work.stopReason}</p>}
        {error ? <div className="ent-transcript-notice" role="alert">{error}<button type="button" className="ent-btn sm" onClick={onReload}><RotateCcw size={13} aria-hidden />重新读取</button></div> : null}
        {loading ? <p className="ent-hint" role="status">正在读取执行过程…</p> : null}
        {nodes.map(node => <NodeSection key={node.step.id} node={node} employee={employees.find(employee => employee.id === node.step.employeeId)}
          taskId={work.id} files={work.deliverables.filter(file => file.nodeId === node.step.id)} onResults={onResults} onExportDiagnostic={onExportDiagnostic} />)}
        {!nodes.length && !loading ? <p className="ent-hint">尚未生成执行节点。</p> : null}
      </div>
    </div>
    {!embedded && hasNewContent ? <button type="button" className="ent-btn sm ent-transcript-latest" onClick={() => {
      follow.current = true; setHasNewContent(false)
      if (body.current) body.current.scrollTop = body.current.scrollHeight
    }}><ArrowDown size={14} aria-hidden />回到最新</button> : null}
  </section>
}

function NodeSection({ node, employee, files, onResults, taskId, onExportDiagnostic }: {
  node: NodeTranscript; employee?: SiliconEmployee; files: WorkItem['deliverables']; onResults: () => void
  taskId: string; onExportDiagnostic?: ElectronAPI['exportWorkDiagnostic']
}) {
  const { step, entries, resultSummary, failureReason } = node
  const active = step.state === 'running' || step.state === 'waiting-user'
  const phase = active ? 'active' : step.state
  const [choice, setChoice] = useState<{ state: string; open: boolean } | null>(null)
  const body = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const open = choice?.state === phase ? choice.open : active
  useEffect(() => {
    if (open && active && follow.current && body.current) body.current.scrollTop = body.current.scrollHeight
  }, [entries, open, active])
  return <section className={`ent-transcript-node ${step.state}`} data-node-id={step.id} aria-label={`${step.employeeName} · ${step.title}`}>
    <button type="button" className="ent-transcript-node-heading" aria-expanded={open} aria-controls={`transcript-node-${step.id}`}
      onClick={() => setChoice({ state: phase, open: !open })}>
      {open ? <ChevronDown size={15} aria-hidden /> : <ChevronRight size={15} aria-hidden />}
      <EmployeeFace employee={employee} name={step.employeeName} size="sm" round />
      <span className="ent-transcript-node-name"><strong>{step.title}</strong><small>{step.employeeName}</small></span>
      <StepStateChip value={step.state} />
    </button>
    {step.state === 'failed' && node.diagnosticRunId && onExportDiagnostic ? <DiagnosticExport key={node.diagnosticRunId}
      input={{ taskId, nodeId: step.id, nodeRunId: node.diagnosticRunId }} onExport={onExportDiagnostic} /> : null}
    <div id={`transcript-node-${step.id}`} ref={body} className="ent-transcript-node-body" hidden={!open} tabIndex={open ? 0 : -1}
      role="region" aria-label={`${step.title}的消息`} onWheel={() => { follow.current = false }} onScroll={() => {
        const el = body.current
        if (el) follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
      }}>
      {entries.length > 0 && <ol className="ent-conversation-timeline">
        {entries.map(entry => <Entry key={entry.id} entry={entry} active={active} />)}
      </ol>}
      {active ? <p className="ent-transcript-waiting" role="status"><LoaderCircle size={13} className="ent-spin" aria-hidden />{step.state === 'waiting-user' ? '等待你的确认' : entries.length ? '正在继续处理任务…' : '正在准备执行…'}</p> : null}
      {files.length ? <button type="button" className="ent-btn sm ghost" onClick={onResults}><FileOutput size={14} aria-hidden />查看 {files.length} 个产物</button> : null}
    </div>
    {step.state === 'done' && resultSummary && <div className="ent-transcript-reply ent-transcript-node-result"><MessageContent content={resultSummary} /></div>}
    {step.state === 'failed' && failureReason && <p className="ent-transcript-failed ent-transcript-node-result">{failureReason}</p>}
  </section>
}

function Entry({ entry, active }: { entry: TranscriptEntry; active: boolean }) {
  if (entry.kind === 'thinking') return <li className="ent-transcript-message">
    {entry.text.length > 160
      ? <details className="ent-transcript-thinking"><summary><Brain size={14} aria-hidden />思考过程<span>{entry.text.length} 字符</span></summary><p>{entry.text}</p></details>
      : <div className="ent-transcript-thinking short"><span><Brain size={14} aria-hidden />思考过程</span><p>{entry.text}</p></div>}
  </li>
  if (entry.kind === 'text') return <li className="ent-transcript-message ent-transcript-reply"><MessageContent content={entry.text} /></li>
  return <WorkProcessOperation entry={entry} active={active} />
}
