import React from 'react'
import { Brain, CheckCircle2, ChevronRight, LoaderCircle, MessageSquare, RotateCcw, Wrench, XCircle } from 'lucide-react'
import type { ConversationProcessEntry } from '../../features/enterprise/conversation-transcript'

export const ConversationProcessView = React.memo(function ConversationProcessView({ entries, active, loading, error, onReload }: {
  entries: readonly ConversationProcessEntry[]
  active: boolean
  loading: boolean
  error: string | null
  onReload: () => void
}) {
  const tools = entries.filter(entry => entry.kind === 'tool').length
  const commentary = entries.filter(entry => entry.kind === 'commentary').length
  const latest = entries.at(-1)
  const counts = [tools ? `${tools} 次工具操作` : '', commentary ? `${commentary} 条模型进度` : ''].filter(Boolean).join(' · ')
  const status = active
    ? latest?.kind === 'tool' && latest.state === 'running' ? `正在${latest.text}` : counts ? `进行中 · ${counts}` : '正在进行…'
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
          if (entry.kind === 'commentary') return <li key={entry.id} className="ent-conversation-progress">
            <MessageSquare size={16} aria-hidden />
            <div><small>模型进度 <code>· comment</code></small><p>{entry.text}</p></div>
          </li>
          const state = entry.kind === 'tool' && entry.state === 'running' && !active ? 'interrupted' : entry.state
          const Icon = state === 'completed' ? CheckCircle2 : state === 'failed' ? XCircle : state === 'running' ? LoaderCircle : Wrench
          return <li key={entry.id} className={`ent-conversation-operation ${state ?? ''}`}>
            <Icon size={17} className={state === 'running' ? 'ent-spin' : undefined} aria-hidden />
            <div className="ent-conversation-operation-main">
              <strong>{entry.text}</strong>{entry.toolName ? <code>{entry.toolName}</code> : null}
              {entry.argumentsPreview !== undefined ? <details className="ent-conversation-arguments">
                <summary><ChevronRight size={12} aria-hidden />调用参数</summary>
                <pre>{entry.argumentsPreview}{entry.argumentsPreview === '{}' ? <span>　使用默认参数</span> : null}</pre>
              </details> : null}
            </div>
            <small>{state === 'completed' ? '已完成' : state === 'failed' ? '失败' : state === 'running' ? '进行中' : state === 'interrupted' ? '已中断'
              : state === 'unconfirmed' ? '待核实' : state === 'waiting-user' ? '待处理' : ''}</small>
          </li>
        })}
      </ol> : null}
      {!entries.length ? <p className="ent-conversation-process-empty">{active ? '正在进行…' : loading ? '正在读取工作过程…' : '暂无可展示的执行过程'}</p> : null}
    </div>
  </details>
})
