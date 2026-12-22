import React, { useEffect, useMemo, useState } from 'react'
import { CreationProgress } from './scheduled/CreationProgress'
import { ArrowRight, CalendarClock, Clock, FileText, LoaderCircle, MessageCircle, Paperclip, RotateCcw, X } from 'lucide-react'
import type { SiliconEmployee, WorkItem, WorkMessage } from '../../features/enterprise/types'
import { useArrangementTranscript } from '../../features/enterprise/use-arrangement-transcript'
import { buildConversationReplies, buildConversationTranscript, selectConversationTranscriptEvent, type ConversationRunTranscript } from '../../features/enterprise/conversation-transcript'
import { ConversationProcessView } from './ConversationProcess'
import { DiagnosticExport } from './DiagnosticExport'
import type { ElectronAPI } from '../../shared/ipc'
import { EmployeeFace } from './EmployeeFace'
import { MessageContent } from './MessageContent'
import { conversationResultPaths, groupConversationResults, type ConversationResult } from '../../features/enterprise/conversation-results'
import { imageCopyHandlers, useContentCopy, type CopyMenuHandler } from '../ContentCopyMenu'
import { AttachmentMediaPreview, formatAttachmentBytes } from './attachments/AttachmentMediaPreview'
import { attachmentPreviewKind } from '../../shared/attachment-media-formats'
import { attachmentDocumentFormat } from '../../shared/document-preview'
import { isStepFile } from '../../shared/result-files'
import { ResultFileCard } from '../workspace/ResultFileCard'
import { DocumentPreviewButton } from '../workspace/DocumentPreviewButton'
import { SaveWordCopyButton } from '../workspace/SaveWordCopyButton'
import { useFileMenuCommands } from '../workspace/file-menu-actions'
import '../workspace/result-file-card.css'
import { formatScheduleReceiptTime, type ConversationScheduleDraft, type ConversationScheduleDraftAction, type ConversationScheduleReceipt } from '../../shared/scheduled-creation'
import { RUNTIME_FAILURE_MESSAGES } from '../../shared/runtime-feedback'
import { WECHAT_CONNECTOR_NAME } from '../../shared/wechat-connector'
import { scriptJobTimeline } from '../../shared/script-jobs'
import { ScriptJobUpdate } from './WorkScriptJobs'

interface Props {
  work: WorkItem
  employees: SiliconEmployee[]
  scopeKey: string
  preparing: boolean
  mediaState: { results: ConversationResult[]; error: string | null; retry: () => void }
  onOpenSchedule?: (id: string) => void
  onScheduleAction?: (action: ConversationScheduleDraftAction) => Promise<boolean>
  scheduleActionDisabled?: boolean
  openScriptPanel?: (panel: 'process' | 'results') => void
}

export const ConversationMessages = React.memo(function ConversationMessages(props: Props) {
  return <ConversationMessagesContent key={`${props.scopeKey}:${props.work.id}`} {...props} />
})

function ConversationMessagesContent({ work, employees, scopeKey, preparing, mediaState: media, onOpenSchedule, onScheduleAction, scheduleActionDisabled, openScriptPanel }: Props) {
  const transcript = useArrangementTranscript(work.id, scopeKey, selectConversationTranscriptEvent)
  const activeRunId = work.isActive ? work.activeRunId : null
  const runs = useMemo(() => buildConversationTranscript(transcript.events, activeRunId), [transcript.events, activeRunId])
  return <><ConversationMessagesView work={work} employees={employees} preparing={preparing} runs={runs} media={media.results} onOpenSchedule={onOpenSchedule}
    onScheduleAction={onScheduleAction} scheduleActionDisabled={scheduleActionDisabled} openScriptPanel={openScriptPanel}
    loading={transcript.loading} error={transcript.error} onReload={transcript.reload} onExportDiagnostic={window.electronAPI?.exportWorkDiagnostic} />
    {media.error ? <div className="ent-conversation-results-error" role="alert"><span>{media.error}</span><button type="button" className="ent-btn sm ghost" onClick={media.retry}><RotateCcw size={14} />重新读取</button></div> : null}</>
}

export function ConversationMessagesView({ work, employees, preparing, runs, loading, error, onReload, onExportDiagnostic, onOpenSchedule, onScheduleAction, scheduleActionDisabled, openScriptPanel, media = [] }: Omit<Props, 'scopeKey' | 'mediaState'> & {
  media?: ConversationResult[]
  runs: readonly ConversationRunTranscript[]
  loading: boolean
  error: string | null
  onReload: () => void
  onExportDiagnostic?: ElectronAPI['exportWorkDiagnostic']
}) {
  const { showMenu, menu } = useContentCopy()
  const today = new Date(useLocalDayStart())
  const items = buildConversationReplies(work, preparing)
  const results = groupConversationResults(work, items, media)
  const documents = useMemo(() => work.workDir && work.deliverables?.length
    ? { taskId: work.id, root: work.workDir, files: work.deliverables } : undefined,
  [work.id, work.workDir, work.deliverables])
  const byRun = new Map(runs.map(run => [run.runId, run]))
  const latestDrafts = new Map<string, number>()
  for (const [index, item] of items.entries()) {
    if (item.kind !== 'reply' || !item.runId) continue
    const receipt = byRun.get(item.runId)?.scheduleReceipt
    if (receipt && 'draft' in receipt && receipt.draft) latestDrafts.set(receipt.draft.id, index)
  }
  const lastReply = [...items].reverse().find(item => item.kind === 'reply')
  const updates = openScriptPanel ? scriptJobTimeline(work.scriptJobs ?? []) : []
  let cursor = 0
  const renderUpdates = (until: number) => {
    const rows = []
    while (openScriptPanel && cursor < updates.length && updates[cursor].at < until) {
      const update = updates[cursor++]
      rows.push(<ScriptJobUpdate key={update.id} update={update} openPanel={openScriptPanel} />)
    }
    return rows
  }
  const renderItem = (item: typeof items[number], index: number) => {
    if (item.kind === 'message') {
      const message = item.message
      if (message.role === 'system') return <p className="ent-talk-sys" key={item.id}>{message.content}</p>
      const hasText = !!message.content.trim()
      const copyText = (event: React.MouseEvent<HTMLParagraphElement> | React.KeyboardEvent<HTMLParagraphElement>) => {
        if (!message.content.trim()) return
        const paragraph = event.currentTarget
        const selection = paragraph.ownerDocument.getSelection()
        // Capture the selection before the menu moves focus away from the message.
        const selected = selection && !selection.isCollapsed && paragraph.contains(selection.anchorNode) && paragraph.contains(selection.focusNode)
          ? selection.toString() : ''
        showMenu(event, { label: '复制文本', run: () => navigator.clipboard.writeText(selected || message.content) })
      }
      return <div className="ent-say user" key={item.id}>
        {hasText ? <p tabIndex={0} onContextMenu={copyText} onKeyDown={copyText}>{message.content}</p> : null}
        {message.attachments?.length ? <div className="ent-message-attachments" aria-label="本轮附件">{message.attachments.map(attachment =>
          <MessageAttachment key={`${work.id}:${attachment.attachmentId}:${attachment.sha256}`} taskId={work.id} attachment={attachment} compact={!hasText} onCopyMenu={showMenu} />,
        )}</div> : null}
        <MessageTime createdAt={message.createdAt} today={today} />
      </div>
    }
    const first = item.messages[0]
    const employeeId = first?.employeeId || work.currentEmployeeId
    const employeeName = first?.employeeName || work.currentEmployeeName
    const run = item.runId ? byRun.get(item.runId) : undefined
    const entries = run?.entries ?? []
    const hasContent = item.messages.some(message => message.content.trim())
    const replyResults = item.active ? undefined : results.get(item.id)
    const localResultPaths = replyResults && conversationResultPaths(replyResults, work.workDir)
    const processError = item.id === lastReply?.id ? error : null
    const latestFailure = work.status === 'failed' && work.lastRunId && item.runId === work.lastRunId &&
      work.stopReason === RUNTIME_FAILURE_MESSAGES.MODEL_REQUEST_TOO_LARGE ? work.stopReason : undefined
    const failureMessage = !item.active ? run?.failureMessage ?? latestFailure : undefined
    return <div className="ent-say ent-conversation-reply" key={item.id} data-conversation-reply={item.id} data-run-id={item.runId}>
      <span className="ent-say-who">{work.fromWechat
        ? <><MessageCircle className="wechat-logo" size={18} aria-hidden />{WECHAT_CONNECTOR_NAME}</>
        : <><EmployeeFace employee={employees.find(employee => employee.id === employeeId)} name={employeeName} size="sm" round />{employeeName}</>}</span>
      {item.runId && (entries.length > 0 || loading || processError) ? <ConversationProcessView entries={entries} active={item.active} loading={loading} error={processError} onReload={onReload} /> : null}
      {run?.scheduleReceipt ? <ScheduleReceipt receipt={run.scheduleReceipt} active={item.active} onOpen={onOpenSchedule}
        onAction={onScheduleAction} disabled={scheduleActionDisabled} isCurrent={draft => latestDrafts.get(draft.id) === index}
        canChoose={draft => (latestDrafts.get(draft.id) ?? -1) <= index} /> : null}
      {failureMessage || (!run?.scheduleReceipt && !hasContent && !replyResults?.length && (!entries.length || !item.active)) ? <div className="ent-conversation-reply-status" role="status">
        {item.active ? <LoaderCircle size={14} className="ent-spin" aria-hidden /> : null}
        {failureMessage ?? (item.active ? '正在进行…' : run?.diagnosticAvailable ? '本轮执行失败' : '本轮未返回回复')}
      </div> : null}
      {item.messages.filter(message => message.content.trim()).map(message => work.fromWechat
        ? <p key={message.id} className="ent-wechat-message">{message.content}</p>
        : <MessageContent key={message.id} content={message.content} documents={documents} hideCadViewerLinks localResultPaths={localResultPaths} />)}
      <ConversationResultCards taskId={work.id} results={replyResults} />
      {!item.active && item.runId && run?.diagnosticAvailable && onExportDiagnostic ?
        <DiagnosticExport input={{ taskId: work.id, runId: item.runId }} onExport={onExportDiagnostic} /> : null}
      <MessageTime createdAt={first?.createdAt ?? item.createdAt} today={today} />
    </div>
  }
  return <>{items.flatMap((item, index) => [...renderUpdates(item.kind === 'message' ? item.message.createdAt : item.createdAt), renderItem(item, index)])}{renderUpdates(Infinity)}{results.get('unassigned')?.length && work.conversationFileDeliveries?.some(row => row.callId !== undefined)
    ? <p className="ent-conversation-status">其他任务文件</p> : null}
    <ConversationResultCards taskId={work.id} results={results.get('unassigned')} />
    {menu}
  </>
}

function ScheduleReceipt({ receipt, active, onOpen, onAction, disabled, isCurrent, canChoose }: {
  receipt: ConversationScheduleReceipt; active: boolean; onOpen?: (id: string) => void
  onAction?: (action: ConversationScheduleDraftAction) => Promise<boolean>; disabled?: boolean
  isCurrent: (draft: ConversationScheduleDraft) => boolean; canChoose: (draft: ConversationScheduleDraft) => boolean
}) {
  const pending = receipt.status === 'pending' && active
  const pendingLabel = receipt.status === 'pending' && (receipt.correctionAttempt ? `正在修正${receipt.phase === 'interpreting' ? '定时任务描述' : '执行计划'}（${receipt.correctionAttempt}/2）…`
    : receipt.phase === 'interpreting' ? '正在解析定时任务…' : receipt.phase === 'planning' ? '正在生成执行计划…' : '正在准备定时任务…')
  return <div className="ent-conversation-schedule-receipt">
    <div className="ent-conversation-schedule-copy" role="status">
      {pending ? <LoaderCircle size={16} className="ent-spin" aria-hidden /> : <CalendarClock size={16} aria-hidden />}
      <span>{receipt.status === 'created' ? <><strong>已启用「{receipt.title}」</strong><small>下次执行：{formatScheduleReceiptTime(receipt.nextRunAt, receipt.timezone)}</small></>
        : receipt.status === 'pending' ? pending ? <CreationProgress label={pendingLabel || ''} startedAt={receipt.phaseStartedAt} reason={receipt.correctionReason} /> : '创建结果未确认，请前往「定时任务」查看。' : receipt.message}</span>
    </div>
    {receipt.status === 'created' && onOpen ? <button type="button" className="ent-btn sm ghost" onClick={() => onOpen(receipt.id)}>查看任务<ArrowRight size={14} aria-hidden /></button> : null}
    {onAction && !active && (receipt.status === 'needs_confirmation' || receipt.status === 'needs_input') && receipt.draft && isCurrent(receipt.draft)
      ? <ScheduleDraftControls key={`${receipt.draft.id}:${receipt.draft.revision}`} draft={receipt.draft} onAction={onAction} disabled={disabled}
          review={receipt.status === 'needs_confirmation'} editTime={receipt.status === 'needs_confirmation' || receipt.timeOnly === true} /> : null}
    {onAction && !active && receipt.status === 'choose_draft' ? <div className="ent-conversation-schedule-actions">
      {receipt.drafts.filter(({ draft }) => canChoose(draft)).map(({ draft, title }) => <button key={draft.id} type="button" className="ent-btn sm" disabled={disabled}
        onClick={() => void onAction({ kind: 'review', draft, ...(receipt.time ? { time: receipt.time } : {}) })}>{title}<ArrowRight size={14} aria-hidden /></button>)}
    </div> : null}
  </div>
}

function ScheduleDraftControls({ draft, onAction, review, editTime, disabled }: { draft: ConversationScheduleDraft; review: boolean; editTime: boolean;
  onAction: (action: ConversationScheduleDraftAction) => Promise<boolean>; disabled?: boolean }) {
  const [editing, setEditing] = useState(false)
  const [time, setTime] = useState('')
  const [withDate, setWithDate] = useState(false)
  const submit = async (action: ConversationScheduleDraftAction) => { if (await onAction(action)) setEditing(false) }
  return <div className="ent-conversation-schedule-actions">
    {review ? <button type="button" className="ent-btn sm" disabled={disabled} onClick={() => void submit({ kind: 'review', draft })}><RotateCcw size={14} aria-hidden />重新确认</button> : null}
    {editTime ? <button type="button" className="ent-btn sm ghost" disabled={disabled} aria-expanded={editing} onClick={() => setEditing(open => !open)}><Clock size={14} aria-hidden />修改时间</button> : null}
    <button type="button" className="ent-btn sm ghost" disabled={disabled} onClick={() => void submit({ kind: 'discard', draft })}><X size={14} aria-hidden />放弃草稿</button>
    {editing ? <form className="ent-conversation-schedule-actions" onSubmit={event => { event.preventDefault(); if (!disabled && time) void submit({ kind: 'review', draft, time }) }}>
      <input aria-label="新的执行时间" required type={withDate ? 'datetime-local' : 'time'} value={time} disabled={disabled} onChange={event => setTime(event.target.value)} />
      <label><input type="checkbox" checked={withDate} disabled={disabled} onChange={event => { setWithDate(event.target.checked); setTime('') }} />指定日期</label>
      <button type="submit" className="ent-btn sm" disabled={disabled || !time}>重新确认</button>
    </form> : null}
  </div>
}

function isCadResult({ file, request }: ConversationResult) {
  return !request && isStepFile(file.name)
}

function ConversationResultCards({ taskId, results }: { taskId: string; results?: ConversationResult[] }) {
  if (!results?.length) return null
  return <div className="result-file-list ent-conversation-results" aria-label="生成的文件">
    {results.map(result => <ResultFileCard key={result.file.id} taskId={taskId} file={result.file} mediaRequest={result.request}
      previewInConversation={isCadResult(result)} />)}
  </div>
}

function useLocalDayStart() {
  const [dayStart, setDayStart] = useState(() => new Date().setHours(0, 0, 0, 0))
  useEffect(() => {
    let timer: number | undefined
    const refresh = () => {
      window.clearTimeout(timer)
      const now = new Date()
      const nextDayStart = new Date(now).setHours(24, 0, 0, 0)
      timer = window.setTimeout(refresh, nextDayStart - now.getTime())
      setDayStart(now.setHours(0, 0, 0, 0))
    }
    refresh()
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])
  return dayStart
}

const compactMessageTimeFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})
const fullMessageTimeFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

function MessageTime({ createdAt, today }: { createdAt: number; today: Date }) {
  const date = new Date(createdAt)
  const isToday = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()
  return <time className="ent-message-time" dateTime={date.toISOString()}>
    {(isToday ? compactMessageTimeFormat : fullMessageTimeFormat).format(date)}
  </time>
}

function MessageAttachment({ taskId, attachment, compact, onCopyMenu }: {
  taskId: string
  attachment: NonNullable<WorkMessage['attachments']>[number]
  compact: boolean
  onCopyMenu: CopyMenuHandler
}) {
  const kind = attachmentPreviewKind(attachment.mediaType)
  const visual = kind === 'image' || kind === 'video'
  const compactFile = compact && !visual
  const FileIcon = compactFile ? FileText : Paperclip
  const documentFormat = !kind && attachmentDocumentFormat(attachment.displayName)
  const documentRequest = { taskId, attachmentId: attachment.attachmentId, sha256: attachment.sha256 }
  const commands = useFileMenuCommands(documentRequest, attachment.displayName)

  return <span className={`ent-message-attachment${visual ? ' is-media' : compactFile ? ' is-compact' : ''}`} title={compactFile ? attachment.displayName : `${attachment.mediaType} · ${attachment.sha256.slice(0, 12)}`}
    tabIndex={kind ? undefined : 0} {...imageCopyHandlers(onCopyMenu, undefined, commands)}>
    {visual && <AttachmentMediaPreview attachment={attachment} source={{ taskId }} className="ent-message-attachment-preview" onCopyMenu={onCopyMenu} commands={commands} />}
    <span className="ent-message-attachment-details">
      {kind === 'audio' && <AttachmentMediaPreview attachment={attachment} source={{ taskId }} className="ent-attachment-media-trigger is-small" />}
      {!kind ? <FileIcon size={compactFile ? 15 : 12} aria-hidden /> : null}
      <span className="ent-message-attachment-name">{attachment.displayName}</span>
      {kind === 'image' && attachment.width && attachment.height ? <small>{attachment.width} × {attachment.height}</small> : null}
      {!compactFile ? <small>{formatAttachmentBytes(attachment.byteLength)}</small> : null}
      {documentFormat && <DocumentPreviewButton {...documentRequest} name={attachment.displayName} format={documentFormat} version={attachment.sha256} />}
      {(documentFormat === 'doc' || documentFormat === 'docx') && <SaveWordCopyButton request={documentRequest} name={attachment.displayName} />}
    </span>
  </span>
}
