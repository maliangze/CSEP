import React from 'react'
import { Brain, ChevronRight, LoaderCircle, MessageSquare, RotateCcw } from 'lucide-react'
import type { ConversationProcessEntry } from '../../features/enterprise/conversation-transcript'
import { toolOperationText } from '../../features/enterprise/tool-transcript'
import { WorkProcessOperation } from './WorkProcessOperation'
import { ModelThinking } from './ModelThinking'

export const ConversationProcessView = React.memo(function ConversationProcessView({ entries, active, loading, error, onReload }: {
  entries: readonly ConversationProcessEntry[]
  active: boolean
  loading: boolean
  error: string | null
  onReload: () => void
}) {
  const tools = entries.filter(entry => entry.kind === 'tool').length
  const commentary = entries.filter(entry => entry.kind === 'commentary').length
  const thinking = entries.filter(entry => entry.kind === 'thinking').length
  const latest = entries.at(-1)
  const counts = [tools ? `${tools} 次工具操作` : '', thinking ? `${thinking} 段思考过程` : '',
    commentary ? `${commentary} 条模型进度` : ''].filter(Boolean).join(' · ')
  const status = active
    ? latest?.kind === 'tool' && latest.state === 'running' ? toolOperationText(latest, latest.state) : counts ? `进行中 · ${counts}` : '正在进行…'
    : loading ? '正在读取' : counts || '暂无过程记录'
  return <details className="ent-conversation-process" aria-label="工作过程">
    <summary><ChevronRight size={14} className="ent-conversation-process-chevron" aria-hidden /><Brain size={14} aria-hidden />
      <span>工作过程</span><small>{active && <LoaderCircle size={13} className="ent-spin" aria-hidden />}{status}</small>
    </summary>
    <div className="ent-conversation-process-body">
      {error ? <div className="ent-conversation-process-error" role="status">工作过程暂时无法读取
        <button type="button" className="ent-icon-btn" aria-label="重新读取工作过程" title="重新读取工作过程" onClick={onReload}><RotateCcw size={14} aria-hidden /></button>
      </div> : null}
      {entries.length ? <ol className="ent-conversation-timeline">
        {entries.map(entry => {
          if (entry.kind === 'thinking') return <ModelThinking key={entry.id} text={entry.text} />
          if (entry.kind === 'commentary') return <li key={entry.id} className="ent-conversation-progress">
            <MessageSquare size={16} aria-hidden />
            <div><small>模型进度</small><p>{entry.text}</p></div>
          </li>
          return <WorkProcessOperation key={entry.id} entry={entry} active={active} />
        })}
      </ol> : null}
      {!entries.length ? <p className="ent-conversation-process-empty">{active ? '正在进行…' : loading ? '正在读取工作过程…' : '暂无可展示的执行过程'}</p> : null}
    </div>
  </details>
})
