import { ArrowDown, FileText, ListChecks, LoaderCircle, RotateCcw } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { ArrangementDiscussionSend, ArrangementDiscussionMessage, ArrangementDiscussionView } from '../../../shared/arrangement-discussion'
import type { WorkItem } from '../../../features/enterprise/types'
import type { EnterpriseWorkspace } from '../../../features/enterprise/useEnterpriseWorkspace'
import { ResultFollowupComposer } from '../scheduled/ScheduledFollowupComposer'
import { scheduledResultFiles } from '../../../features/enterprise/scheduled-task-model'
import { GENERAL_ASSISTANT_ID } from '../../../features/enterprise/general-assistant'

interface Props { work: WorkItem; workspace: EnterpriseWorkspace; execution?: ReactNode }

const resultPrompt = { label: '总结成果', message: '总结本次编排的成果和交付物。', Icon: FileText }
const executionPrompt = { label: '查看执行过程', message: '梳理本次编排的执行过程。', Icon: ListChecks }
const failurePrompt = { label: '分析失败原因', message: '本次编排有哪些步骤失败了？分别是什么原因？', Icon: ListChecks }
const rerunPrompt = { label: '重新执行', message: '沿用原输入重新执行本次编排。', Icon: RotateCcw }
const scheduledRerunPrompt = { ...rerunPrompt, message: '重新执行本次定时工作。' }

const rerunStatus: Record<WorkItem['status'], string> = {
  arranging: '已提交重新执行', running: '正在重新执行', completed: '重新执行已完成',
  failed: '重新执行失败', paused: '重新执行已暂停', 'waiting-user': '重新执行等待确认', 'waiting-employee': '重新执行等待员工',
}

export function ArrangementDiscussion({ work, workspace, execution }: Props) {
  const [view, setView] = useState<ArrangementDiscussionView | null>(null)
  const [loading, setLoading] = useState(true)
  const [pendingMessage, setPendingMessage] = useState<ArrangementDiscussionMessage | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [hasNewContent, setHasNewContent] = useState(false)
  const body = useRef<HTMLDivElement>(null)
  const followsLatest = useRef(true)
  const activeRequest = useRef<ArrangementDiscussionMessage | null>(null)
  const submitting = useRef(false)
  const [submittingId, setSubmittingId] = useState<string | null>(null)
  const failedRequest = useRef<{ fingerprint: string; message: ArrangementDiscussionMessage } | null>(null)
  useEffect(() => {
    let alive = true
    void window.electronAPI.getArrangementDiscussion(work.id).then(result => {
      if (!alive) return
      if (result.success && result.discussion) setView(result.discussion)
      else setLoadError(result.error?.message ?? '无法读取编排会话。')
    }).catch(() => { if (alive) setLoadError('无法读取编排会话。') }).finally(() => { if (alive) setLoading(false) })
    return () => { alive = false; activeRequest.current = null }
  }, [work.id, loadAttempt])
  const canCompose = !loading && !loadError && !work.isActive && !workspace.busy
  const sending = pendingMessage !== null
  const savedMessages = view?.messages ?? []
  const displayedMessages = pendingMessage ? [...savedMessages, pendingMessage] : savedMessages
  const hasMessages = displayedMessages.length > 0
  const hasFailure = work.status === 'failed' || work.steps.some(step => step.state === 'failed')
  const prompts = [resultPrompt, hasFailure ? failurePrompt : executionPrompt, work.scheduledOrigin ? scheduledRerunPrompt : rerunPrompt]
  const latestMessage = displayedMessages.at(-1)?.id
  const latestRerun = savedMessages.filter(message => message.role === 'assistant' && message.action?.kind === 'rerun').at(-1)
  const rootTaskId = work.executionGroup?.rootTaskId ?? work.id
  const executions = (workspace.works ?? []).filter(item => item.executionGroup?.rootTaskId === rootTaskId)
  const receipts = new Map(executions.flatMap(item => item.executionGroup?.discussionMessageId
    ? [[item.executionGroup.discussionMessageId, item] as const] : []))
  const confirmRerun = async (id: string) => {
    if (submitting.current || sending || work.isActive || workspace.busy) return
    submitting.current = true
    setSubmittingId(id)
    try {
      await workspace.rerunWork(work.id, 'snapshot', id)
    } finally {
      submitting.current = false
      setSubmittingId(null)
    }
  }
  useLayoutEffect(() => {
    const scroll = body.current
    if (!scroll || !latestMessage) return
    if (followsLatest.current) scroll.scrollTop = scroll.scrollHeight
    else setHasNewContent(true)
  }, [latestMessage])

  const scrollToLatest = () => {
    followsLatest.current = true
    setHasNewContent(false)
    if (body.current) body.current.scrollTop = body.current.scrollHeight
  }

  const send = async (message: string, options: Omit<ArrangementDiscussionSend, 'message' | 'taskId' | 'requestId'>): Promise<boolean> => {
    if (!message || !canCompose || activeRequest.current) return false
    const fingerprint = JSON.stringify([message, options])
    const pending: ArrangementDiscussionMessage = failedRequest.current?.fingerprint === fingerprint ? failedRequest.current.message
      : { id: crypto.randomUUID(), role: 'user', content: message, createdAt: Date.now() }
    followsLatest.current = true
    setHasNewContent(false)
    activeRequest.current = pending
    setPendingMessage(pending)
    setError(null)
    const restoreDraft = (detail: string) => {
      failedRequest.current = { fingerprint, message: pending }
      setError(detail)
      return false
    }
    try {
      const result = await window.electronAPI.sendArrangementDiscussion({ taskId: work.id, message, requestId: pending.id, ...options })
      if (activeRequest.current !== pending) return false
      if (!result.success || !result.discussion) return restoreDraft(result.error?.message ?? '发送失败，请重试。')
      failedRequest.current = null
      setView(result.discussion)
      return true
    } catch {
      return activeRequest.current === pending ? restoreDraft('发送失败，请重试。') : false
    } finally {
      if (activeRequest.current === pending) {
        activeRequest.current = null
        setPendingMessage(null)
      }
    }
  }

  const renderAction = (message: ArrangementDiscussionView['messages'][number]) => {
    const action = message.action
    if (!action || message.role !== 'assistant') return null
    const origin = work.scheduledOrigin
    if (action.kind === 'rerun') {
      if (message !== latestRerun) return null
      // Legacy executions cannot be attributed to a specific discussion reply.
      if (!origin && executions.some(item => item.createdAt > message.createdAt)) return null
      const input = action.input
      if (input === 'unspecified' && origin) return (<div className="ent-arr-discussion-action">
        <button type="button" className="ent-btn sm" disabled={workspace.busy || work.isActive} onClick={() => void workspace.rerunWork(work.id, 'current')}>使用当前文件重跑</button>
        <button type="button" className="ent-btn sm" disabled={workspace.busy || work.isActive} onClick={() => void workspace.rerunWork(work.id, 'snapshot')}>沿用原输入重跑</button>
      </div>)
      return (<div className="ent-arr-discussion-action">
        <span>{input === 'current' && origin ? '将读取当前工作文件夹，不沿用原输入附件快照；未来定时安排不变。'
          : input === 'current' ? '识别到你希望使用更新后的文件，但普通编排目前只能复用已确认的输入快照，暂不能扫描原文件夹。'
            : input === 'snapshot' ? '将沿用原输入附件快照重新执行。' : '尚未确定使用当前输入还是原输入，请补充说明。'}</span>
        {(input === 'snapshot' || input === 'current' && origin) && <button type="button" className="ent-btn sm"
          disabled={workspace.busy || work.isActive || sending || !!submittingId}
          onClick={() => void (origin ? workspace.rerunWork(work.id, input) : confirmRerun(message.id))}>
          {submittingId === message.id ? '正在提交…' : origin ? '重新执行…' : '确认重新执行'}
        </button>}
      </div>)
    }
    if (action.kind === 'retry-failed' && origin) return (<div className="ent-arr-discussion-action">
      <span>定时执行不支持单独重试节点。</span>
      <button type="button" className="ent-btn sm" onClick={() => workspace.navigate({ name: 'scheduled', taskId: origin.definitionId, runId: origin.occurrenceId, view: 'history' })}>查看定时执行记录</button>
    </div>)
    if (action.kind === 'retry-failed') return (<div className="ent-arr-discussion-action">
      <span>只重试失败节点，不会修改未来定时安排。</span>
      <button type="button" className="ent-btn sm" disabled={workspace.busy || work.isActive} onClick={() => void workspace.retryWork(work.id, action.nodeId)}>重试失败节点</button>
    </div>)
    return null
  }

  return (<section className="ent-chat-panel ent-execution-chat" aria-label="编排会话">
    <div className="ent-conversation-body" ref={body} onScroll={event => {
      const scroll = event.currentTarget
      followsLatest.current = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 48
      if (followsLatest.current) setHasNewContent(false)
    }}>
      <div>
        {execution}
        {hasMessages && <div className="ent-talk" role="log" aria-label="会话记录" tabIndex={0}>
          {displayedMessages.map(message => {
            if (message.role === 'user') return <div className="ent-say user" key={message.id}><p>{message.content}</p></div>
            const execution = message.action?.kind === 'rerun' && receipts.get(message.id)
            return <div className="ent-say ent-conversation-reply" key={message.id}>
              <span className="ent-say-who">编排助手</span>
              <p style={{ whiteSpace: 'pre-wrap' }}>{message.content}</p>
              {execution ? <div className="ent-arr-rerun-receipt">
                <span>{execution.executionHealth === 'start-failed' ? '重新执行启动失败' : rerunStatus[execution.status]}</span>
                <button type="button" className="ent-btn sm ghost" onClick={() => workspace.navigate({
                  name: 'work', workId: rootTaskId, executionTaskId: execution.id,
                })}><ListChecks size={14} aria-hidden />查看执行记录</button>
              </div> : renderAction(message)}
            </div>
          })}
        </div>}
      </div>
    </div>
    <div className="ent-conversation-foot ent-arr-discussion-foot">
      {hasNewContent && <button type="button" className="ent-btn sm ent-new-content" onClick={scrollToLatest}>
        <ArrowDown size={14} aria-hidden />有新内容，回到最新
      </button>}
      {(loading || sending || work.isActive) && <p className="ent-conversation-status" role="status">
        {loading || sending ? <LoaderCircle className="ent-spin" size={13} aria-hidden /> : null}
        {loading ? '正在读取会话…' : sending ? '正在回复…' : '编排执行中'}
      </p>}
      {loadError && <div className="ent-arr-discussion-notice">
        <p className="ent-arr-discussion-error" role="alert">{loadError}</p>
        <button type="button" className="ent-btn sm" onClick={() => {
          setLoadError(null)
          setLoading(true)
          setLoadAttempt(attempt => attempt + 1)
        }}>重新读取</button>
      </div>}
      {error && <p className="ent-arr-discussion-error" role="alert">{error}</p>}
      <ResultFollowupComposer work={work} workspace={workspace} resultFiles={work.isActive ? [] : scheduledResultFiles(work)}
        disabled={!canCompose || sending} followup={{ label: '编排会话消息', maxLength: 4000, prompts,
          placeholder: work.isActive ? '执行结束后可继续交流' : undefined }}
        onSubmit={(subscriptionId, message, { modelId, knowledge, attachmentSessionId, attachmentRefs }) =>
          send(message, work.scheduledOrigin ? {} : { subscriptionId: subscriptionId === GENERAL_ASSISTANT_ID ? null : subscriptionId, modelId, knowledge,
            ...(attachmentSessionId ? { attachmentSessionId, attachmentRefs } : {}) })} />
    </div>
  </section>)
}
