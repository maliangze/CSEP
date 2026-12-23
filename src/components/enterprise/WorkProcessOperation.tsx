import { CheckCircle2, ChevronRight, LoaderCircle, Wrench, XCircle } from 'lucide-react'
import React from 'react'
import { toolOperationState, toolOperationText, type ProcessEntry } from '../../features/enterprise/tool-transcript'
import { RUN_POWERSHELL_TOOL, RUN_PYTHON_TOOL } from '../../shared/python-tool'

const statusText = {
  running: '进行中', completed: '已完成', failed: '失败', 'waiting-user': '待确认',
  'not-executed': '未执行', unconfirmed: '待核实', submitted: '待确认结果', interrupted: '已中断',
} as const

export function WorkProcessOperation({ entry, active }: { entry: ProcessEntry; active: boolean }) {
  const state = toolOperationState(entry, active)
  const status = state && state !== 'completed' ? statusText[state] : undefined
  const Icon = state === 'completed' ? CheckCircle2 : state === 'failed' || state === 'not-executed' ? XCircle : state === 'running' ? LoaderCircle : Wrench
  const script = entry.toolName === RUN_PYTHON_TOOL || entry.toolName === RUN_POWERSHELL_TOOL
  const canExpand = Boolean(entry.toolName || entry.argumentsPreview !== undefined)
  const [expanded, setExpanded] = React.useState(false)
  const detailsId = React.useId()
  const action = <>
    <Icon size={17} className={state === 'running' ? 'ent-spin' : undefined} aria-hidden />
    <span className="ent-conversation-operation-title">
      <strong>{toolOperationText(entry, state)}</strong>
      {state === 'completed' && <span className="sr-only">{statusText.completed}</span>}
      {canExpand && <ChevronRight size={12} aria-hidden />}
    </span>
  </>
  return <li className={`ent-conversation-operation ${state ?? ''}`}>
    {canExpand ? <button type="button" className="ent-conversation-operation-header" aria-expanded={expanded} aria-controls={detailsId}
      onClick={() => setExpanded(value => !value)}>{action}</button>
      : <div className="ent-conversation-operation-header">{action}</div>}
    {(status || script) && <small>{status}{script && <ScriptCallElapsed start={entry.at} end={entry.endedAt} running={state === 'running'} />}</small>}
    {entry.issue && <p className="ent-conversation-operation-issue">{entry.issue}</p>}
    {canExpand && <div className="ent-conversation-arguments" id={detailsId} hidden={!expanded}>
      {entry.toolName && <code>{entry.toolName}</code>}
      {entry.argumentsPreview !== undefined && <>
        <span>调用参数</span>
        <pre>{entry.argumentsPreview === '{}' ? '使用默认参数' : entry.argumentsPreview}</pre>
      </>}
    </div>}
  </li>
}

function ScriptCallElapsed({ start, end, running }: { start: number; end?: number; running: boolean }) {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])
  const seconds = Math.floor(((end ?? (running ? now : start)) - start) / 1000)
  if (seconds < 120) return null
  const duration = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(part => String(part).padStart(2, '0')).join(':')
  return <time className="ent-script-call-elapsed" dateTime={`PT${seconds}S`}>调用用时 {duration}</time>
}
