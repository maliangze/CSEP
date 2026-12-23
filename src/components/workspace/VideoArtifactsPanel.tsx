/// <reference types="vite/client" />
import { Download, Film, LoaderCircle, Play, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import type { ElectronAPI, IpcCommandResult } from '../../shared/ipc'
import { orderedGenerations, videoResultName } from '../../shared/media-result-naming'
import { mediaJobGenerationLabel, mediaJobSaveLabel, mediaTrackingLabels } from '../../shared/media-view'
import { videoCanResumeQuery, videoJobBillingStatusSchema, type VideoJobView, type VideoTaskView } from '../../shared/video-host'
import { videoBillingPending, videoOperationSchema, videoOutputErrorsSchema, videoOutputSchema, videoRuntimeSchema, videoSpecFailureSchema } from '../../shared/video-media'
import { mediaSpecMetadataSchema, videoActualSpecSchema, videoRequestedSpecSchema } from '../../shared/media-spec-contract'
import { isVideoSubmissionRejectionCode } from '../../shared/video-errors'
import { mediaUpstreamErrorSchema } from '../../shared/media-upstream-error'
import { mediaFailureSchema, mediaFailureNeedsBillingQuery } from '../../shared/media-failure'
import { mediaReplayJobs, mediaRetryState, type MediaJobSummary } from '../../shared/media-retry'
import { mediaExecutionFields } from '../../shared/media-execution'
import { videoReferenceViewSchema } from '../../shared/video-references'


import { useOperationFeedback } from '../feedback/use-operation-feedback'
import { operationFailure, responseError, type FeedbackOperation } from '../../shared/arrangement-feedback'
import { mediaIssueMessage, mediaSpecFailureMessage, mediaUnconfirmedNotice } from '../../shared/media-feedback'
import { MediaSubmissionNotice } from './MediaSubmissionNotice'
import { ResultFileCard } from './ResultFileCard'
import type { WorkDeliverable } from '../../features/enterprise/types'

type Command = 'export' | 'resume' | 'retry'
type JobAction = 'resume' | 'retry'
type OutputSelection = { jobId: string; outputId: string }
const POLL_INTERVAL = 3000
const localId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)

function elapsedLabel(value: number | undefined): string | null {
  if (value === undefined || !Number.isFinite(value) || value < 0) return null
  return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} 秒`
}

function queryLabel(value: number | undefined): string | null {
  if (value === undefined || !Number.isFinite(value)) return null
  return new Date(value).toLocaleTimeString('zh-CN', { hour12: false })
}
const jobSchema = z.object({
  ...mediaExecutionFields, runId: localId.optional(), platformStatus: z.string().max(80).optional(),
  jobId: localId, taskId: localId, profileId: localId, operation: videoOperationSchema,
  specFailure: videoSpecFailureSchema.optional(),
  upstreamError: mediaUpstreamErrorSchema.optional(),
  failure: mediaFailureSchema.optional(),
  submissionFailure: mediaFailureSchema.optional(),
  parameters: videoRequestedSpecSchema, generationStatus: z.string().max(80),
  protocolVersion: z.literal(3).optional(), specRevision: mediaSpecMetadataSchema.shape.specRevision.optional(),
  requestedSpec: videoRequestedSpecSchema.optional(), effectiveSpec: videoRequestedSpecSchema.optional(), actualSpec: videoActualSpecSchema.optional(),
  parameterSources: mediaSpecMetadataSchema.shape.parameterSources.optional(),
  trackingStatus: z.enum(['ACTIVE', 'INTERRUPTED', 'AUTH_REQUIRED', 'STOPPED']),
  saveStatus: z.enum(['PENDING', 'SAVING', 'SAVED', 'SAVE_FAILED', 'MISSING']),
  billingStatus: videoJobBillingStatusSchema, amountCny: z.string().optional(), actualCostCny: z.string().optional(), amountUsd: z.string().optional(), createdAt: z.number().finite(), updatedAt: z.number().finite(),
  lastQueriedAt: z.number().finite().optional(), rateLimitRetryAt: z.number().finite().nonnegative().optional(), providerWaitMs: z.number().finite().nonnegative().optional(), downloadMs: z.number().finite().nonnegative().optional(),
  error: z.string().nullable(), outputs: z.array(videoOutputSchema).max(4),
  outputErrors: videoOutputErrorsSchema.optional(), canDownload: z.boolean().optional(), canResumeTracking: z.boolean().optional(),
  savedOutputIds: z.array(localId).max(4).optional(),
})

function safeView(value: unknown, taskId: string): VideoTaskView | null {
  const result = z.object({ mock: z.boolean(), runtime: videoRuntimeSchema, jobs: z.array(z.unknown()), referenceVideos: z.array(videoReferenceViewSchema).max(100).optional() }).safeParse(value)
  if (!result.success) return null
  if ((result.data.runtime.executionMode ?? 'mock') !== (result.data.mock ? 'mock' : 'real')) return null
  const jobs = result.data.jobs.flatMap(value => {
    const job = jobSchema.safeParse(value)
    return job.success && job.data.taskId === taskId && (job.data.billingStatus === 'MOCK_NOT_CHARGED') === result.data.mock ? [job.data] : []
  })
  return { mock: result.data.mock, runtime: result.data.runtime, jobs, ...(result.data.referenceVideos ? { referenceVideos: result.data.referenceVideos.filter(ref => ref.taskId === taskId) } : {}) }
}


function failure(result: IpcCommandResult, operation: FeedbackOperation): string {
  return result.error?.code ? mediaSpecFailureMessage({ ...result.error, code: result.error.code }) ?? responseError(result, operation).message : responseError(result, operation).message
}

function videoJobSpecIssue(job: VideoJobView): string | null {
  return job.specFailure && job.specFailure.code !== 'OUTPUT_SPEC_MISMATCH' ? mediaSpecFailureMessage(job.specFailure) : null
}

export function videoTaskIssue(jobs: VideoJobView[], context: 'summary' | 'notice' = 'summary'): string | null {
  for (const job of jobs) {
    if (job.rateLimitRetryAt !== undefined) continue
    if (context === 'notice' && job.generationStatus === 'SUBMISSION_UNKNOWN') continue
    const hasUnsavedOutput = job.outputs.some(output => !videoOutputIsSaved(job, output.outputId))
    const issue = mediaIssueMessage({ ...job, error: job.error === 'OUTPUT_SPEC_MISMATCH' ? null : job.error,
      ...(hasUnsavedOutput ? { canRetrySave: videoJobCanRetrySave(job) } : {}) }, 'video')
    const message = [issue, videoJobSpecIssue(job)].filter(Boolean).join('；')
    if (message) return message
  }
  return null
}

export function savedVideoOutputCount(jobs: VideoJobView[] | null, queryError = false): number | null {
  if (!jobs || queryError) return null
  return new Set(jobs.flatMap(job => job.outputs.filter(output => videoOutputIsSaved(job, output.outputId))
    .map(output => JSON.stringify([job.taskId, job.jobId, output.outputId])))).size
}

export function videoOutputIsSaved(job: VideoJobView & { savedOutputIds?: string[] }, outputId: string): boolean {
  return job.outputs.some(output => output.outputId === outputId) &&
    (job.savedOutputIds === undefined ? job.saveStatus === 'SAVED' : job.savedOutputIds.includes(outputId))
}

function videoJobCanRetrySave(job: VideoJobView): boolean {
  return job.canDownload !== false && job.outputs.some(output => !videoOutputIsSaved(job, output.outputId) && (!output.expiresAt || Date.parse(output.expiresAt) > Date.now()))
}

function validVideoAmount(value: string | undefined): string | undefined {
  return value !== undefined && /^\d+(?:\.\d{1,6})?$/.test(value) && Number.isFinite(Number(value)) ? value : undefined
}

function videoBillingLabel(job: VideoJobView): string {
  if (job.billingStatus === 'MOCK_NOT_CHARGED') return 'Mock · 不收费 · MOCK_NOT_CHARGED'
  const actual = job.billingStatus === 'SETTLED' ? validVideoAmount(job.actualCostCny) : undefined
  const quote = validVideoAmount(job.amountCny)
  const status = job.billingStatus === 'SETTLED' && actual === undefined ? '结算金额待核对'
    : ['NOT_RESERVED', 'RECONCILING'].includes(job.billingStatus) && job.generationStatus === 'SUBMISSION_UNKNOWN' ? '账务待确认'
      : { NOT_RESERVED: '尚未预占', RESERVED: '费用已预占', SETTLED: '已结算', RELEASED: '预占已释放', RECONCILING: '账务核对中', UNKNOWN: '账务待确认' }[job.billingStatus]
  return `${status}${actual !== undefined ? ` · 实付 ¥${actual}` : quote !== undefined ? ` · 报价 ¥${quote}` : ''}`
}

function VideoFeedback({ pending, exported }: { pending: Command | null; exported?: boolean }) {
  if (!pending && exported) return <p className="media-notice" role="status" aria-atomic="true">视频已导出</p>
  return pending ? <p className="media-notice" role="status" aria-atomic="true"><LoaderCircle size={13} aria-hidden />正在处理视频操作</p> : null
}

function videoResultFile(job: VideoJobView, output: VideoJobView['outputs'][number], name: string): WorkDeliverable {
  const note = [output.durationSeconds ? `${output.durationSeconds}秒` : '',
    output.width && output.height ? `${output.width}×${output.height}` : ''].filter(Boolean).join(' · ')
  return { id: `${job.jobId}-${output.outputId}`, name, path: '', note, format: output.mimeType.split('/')[1], sourceArtifact: { kind: 'video', artifactId: output.outputId, sha256: output.sha256 } }
}


export function VideoJobList({ jobs, busy, onAction, onPreview, onExport, compact = false }: {
  jobs: VideoJobView[]; busy: boolean; onAction: (job: VideoJobView, action: JobAction) => void
  onPreview: (selection: OutputSelection) => void; onExport: (selection: OutputSelection) => void
  compact?: boolean
}) {
  return <div className="media-jobs video-jobs">{jobs.map((job, jobIndex) => {
    const names = job.outputs.map((output, index) => videoResultName(jobIndex, index, job.outputs.length, output.mimeType))
    const issue = job.rateLimitRetryAt !== undefined ? mediaIssueMessage(job, 'video') : videoTaskIssue([job])
    const billingRecovery = mediaFailureNeedsBillingQuery(job.submissionFailure ?? job.failure)
    const explicitlyRejected = job.generationStatus === 'FAILED' && job.trackingStatus === 'STOPPED' && isVideoSubmissionRejectionCode(job.error) && !billingRecovery
    const generation = explicitlyRejected ? { label: '提交被拒绝', tone: 'error' }
      : mediaJobGenerationLabel(job)
    const generated = ['SUCCEEDED', 'PARTIAL_SUCCEEDED'].includes(job.generationStatus)
    const unfinished = ['SUBMITTING', 'QUEUED', 'RUNNING', 'SUBMISSION_UNKNOWN'].includes(job.generationStatus)
    const downloadable = videoJobCanRetrySave(job)
    const resume = !explicitlyRejected && job.trackingStatus !== 'ACTIVE' && videoCanResumeQuery(job)
    const retry = generated && downloadable && (['SAVE_FAILED', 'MISSING'].includes(job.saveStatus)
      || !resume && job.trackingStatus !== 'ACTIVE' && job.saveStatus === 'PENDING')
    if (compact) {
      const savedOutputs = job.outputs.filter(output => videoOutputIsSaved(job, output.outputId))
      const status = issue || (unfinished ? generation.label
          : videoBillingPending(job.billingStatus) ? `${generation.label}，费用核对中`
            : savedOutputs.length === 0 ? mediaJobSaveLabel(job).label : null)
      const notice = mediaUnconfirmedNotice(job, 'video')
      const specIssue = notice ? videoJobSpecIssue(job) : null
      return <article className="media-result-job" key={job.jobId}>
        {notice ? <MediaSubmissionNotice notice={{ ...notice, detail: [notice.detail, specIssue].filter(Boolean).join('；') }} />
          : status && <p className="media-result-status" role={issue && job.rateLimitRetryAt === undefined ? 'alert' : 'status'}>{status}</p>}
        {(resume || retry) && <div className="media-job-actions">
          {resume && <button type="button" className="media-command" disabled={busy} onClick={() => onAction(job, 'resume')}><Play size={13} />继续</button>}
          {retry && <button type="button" className="media-command" disabled={busy} onClick={() => onAction(job, 'retry')}><Download size={13} />重新保存</button>}
        </div>}
        {job.outputs.map((output, index) => <div className="media-result-output" key={output.outputId}>
          {videoOutputIsSaved(job, output.outputId) && (['video/mp4', 'video/webm'].includes(output.mimeType)
            ? <ResultFileCard taskId={job.taskId} file={videoResultFile(job, output, names[index])} presentation="list" mediaRequest={{ taskId: job.taskId, jobId: job.jobId, outputId: output.outputId }} />
            : <div className="media-job-actions"><strong>{names[index]}</strong><button type="button" className="media-command" disabled={busy} onClick={() => onExport({ jobId: job.jobId, outputId: output.outputId })}><Download size={13} />导出</button></div>)}
        </div>)}
      </article>
    }
    return <article className="media-job" key={job.jobId} aria-label={`视频任务 ${job.jobId}`}>
      <div className="media-job-heading"><strong>{job.operation === 'video-to-video' ? '视频生成视频' : job.operation === 'image-to-video' ? '图片生成视频' : '文字生成视频'}</strong><span>{job.parameters.durationSeconds === undefined ? '时长由上游决定' : `${job.parameters.durationSeconds} 秒`} · {job.parameters.aspectRatio ?? '比例未指定'}</span></div>
      <small className="media-job-id">配置 {job.profileId} · {job.parameters.resolution ?? '分辨率未指定'} · {job.parameters.frameRate === undefined ? '帧率未指定' : `${job.parameters.frameRate} fps`} · {job.parameters.audio === undefined ? '音频未指定' : job.parameters.audio ? '含音频' : '无音频'}</small>
      {job.protocolVersion === 3 && <small>规格来源：{Object.entries(job.parameterSources ?? {}).map(([field, source]) => `${field}（${source === 'user' ? '用户要求' : source === 'model' ? '模型建议' : '上游决定'}）`).join('、') || '未指定字段由上游决定'} · 需求版本 {job.specRevision}</small>}
      {job.actualSpec && <small>实际生成：{job.actualSpec.durationSeconds === undefined ? '时长待核验' : `${job.actualSpec.durationSeconds} 秒`} · {job.actualSpec.width && job.actualSpec.height ? `${job.actualSpec.width}×${job.actualSpec.height}` : job.actualSpec.resolution ?? '尺寸待核验'} · {job.actualSpec.frameRate === undefined ? '帧率待核验' : `${job.actualSpec.frameRate} fps`}</small>}
      <small className="media-job-id">任务 {job.jobId}</small>
      <div className="media-job-states" aria-live="polite">{[generation, mediaTrackingLabels[job.trackingStatus], mediaJobSaveLabel(job)].map((status, index) => <span className={`media-tone-${status.tone}`} key={index}>{status.label}</span>)}</div>
      <small>{videoBillingLabel(job)}</small>
      <div className="media-job-timings">
        {queryLabel(job.lastQueriedAt) && <small>最近查询：{queryLabel(job.lastQueriedAt)}</small>}
        {elapsedLabel(job.providerWaitMs) && <small>供应商等待：{elapsedLabel(job.providerWaitMs)}</small>}
        {elapsedLabel(job.downloadMs) && <small>下载保存：{elapsedLabel(job.downloadMs)}</small>}
      </div>
      {issue && <p className="media-notice">{issue}{job.generationStatus === 'SUBMISSION_UNKNOWN' && '；不会自动重新生成。'}</p>}
      {resume && job.trackingStatus === 'AUTH_REQUIRED' && <p className="media-notice">认证恢复后，请手动恢复跟踪。</p>}
      <div className="media-job-actions">
        {resume && <button type="button" className="media-command" disabled={busy} onClick={() => onAction(job, 'resume')}><Play size={13} />恢复跟踪</button>}
        {retry && <button type="button" className="media-command" disabled={busy} title="重新保存原结果，不重新生成" onClick={() => onAction(job, 'retry')}><Download size={13} />重新保存</button>}
      </div>
      {job.outputs.map((output, index) => <div className="video-output" key={output.outputId}>
        <strong>{names[index]}</strong>
        <small>{output.width} × {output.height} · {output.durationSeconds} 秒 · {output.mimeType}</small>
        {videoOutputIsSaved(job, output.outputId) ? <div className="media-job-actions">
          <button type="button" className="media-command" disabled={busy || !['video/mp4', 'video/webm'].includes(output.mimeType)} title={['video/mp4', 'video/webm'].includes(output.mimeType) ? undefined : '此格式支持导出原件后打开'} onClick={() => onPreview({ jobId: job.jobId, outputId: output.outputId })}><Play size={13} />预览{names[index]}</button>
          <button type="button" className="media-command" disabled={busy} onClick={() => onExport({ jobId: job.jobId, outputId: output.outputId })}><Download size={13} />导出{names[index]}</button>
        </div> : <p className="media-notice">{job.fileStatus === 'expired' || output.expiresAt && Date.parse(output.expiresAt) <= Date.now()
          ? '此原结果已过期，无法重新下载。'
          : job.canDownload === false ? '此成果尚未保存到本地，平台当前不允许下载。'
            : '此成果尚未确认保存到本地，保存后可预览或导出。'}</p>}
      </div>)}
    </article>
  })}</div>
}

/** Presentation only: no IPC, remote URLs or eager media reads. */
export function VideoTaskContent({ taskId, view: value, busy, pending, exported, onAction, onPreview, onExport, visible = true, presentation = 'full' }: {
  taskId: string; view: VideoTaskView | null; busy: boolean; pending: Command | null
  visible?: boolean
  presentation?: 'full' | 'results'
  exported?: boolean
  onAction: (job: VideoJobView, action: JobAction) => void; onPreview: (selection: OutputSelection) => void; onExport: (selection: OutputSelection) => void
}) {
  const view = safeView(value, taskId)
  if (!view || (presentation === 'results' && !view.jobs.length && !pending)) return null
  return <section className={`media-artifacts video-artifacts ${presentation === 'results' ? 'media-results-compact' : 'artifact-section'}`} aria-label="视频成果" hidden={!visible}>
    {presentation === 'full' && <h3><Film size={15} />视频成果{view.mock && <span className="video-mock-badge">Mock · 不收费</span>}</h3>}
    {presentation === 'full' && view.mock && <p className="media-notice">仅供 Mock 视频验证 · MOCK_NOT_CHARGED</p>}
    <VideoFeedback pending={pending} exported={exported} />
    {view.jobs.length ? <VideoJobList jobs={orderedGenerations(taskId, view.jobs)} busy={busy} onAction={onAction} onPreview={onPreview} onExport={onExport} compact={presentation === 'results'} /> : presentation === 'full' ? <p className="artifact-empty">尚无视频任务</p> : null}
  </section>
}

function VideoPreviewDialog({ taskId, selection, busy, pending, exported, onClose, onExport }: {
  taskId: string; selection: OutputSelection; busy: boolean; pending: Command | null; exported: boolean; onClose: () => void; onExport: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const { capture } = useOperationFeedback(`${taskId}:${selection.outputId}`)
  const [url, setUrl] = useState<string | null>(null)
  const [opened, setOpened] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    dialog.current?.showModal()
    closeButton.current?.focus()
  }, [])
  useEffect(() => {
    let active = true
    const notice = capture()
    const failed = (message: string) => {
      if (!active || !notice.isCurrent()) return
      setError(message)
      notice.show(message, 'error', `video-preview:${taskId}:${selection.outputId}:${attempt}`, true)
    }
    let objectUrl: string | null = null
    setUrl(null)
    setOpened(false)
    setError(null)
    const load = async () => {
      try {
        const result = await window.electronAPI.previewVideoOutput({ taskId, jobId: selection.jobId, outputId: selection.outputId })
        if (!active || !notice.isCurrent()) return
        if (!result.success || !result.data) { failed(failure(result, 'videoPreview')); return }
        if ('opened' in result.data && result.data.opened === true) { setOpened(true); return }
        if (!('bytes' in result.data)) { failed(operationFailure('videoPreview')); return }
        const { mime, bytes } = result.data
        if (!['video/mp4', 'video/webm'].includes(mime) || !(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
          failed(operationFailure('videoPreview')); return
        }
        objectUrl = URL.createObjectURL(new Blob([new Uint8Array(bytes).buffer], { type: mime }))
        setUrl(objectUrl)
      } catch {
        failed(operationFailure('videoPreview'))
      }
    }
    void load()
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [taskId, selection.jobId, selection.outputId, attempt, capture])
  return <dialog ref={dialog} className="media-preview-dialog video-preview-dialog" aria-label="本地视频预览" onCancel={event => { event.preventDefault(); onClose() }} onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }} onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <div className="media-dialog-heading"><strong>本地视频预览</strong><div className="media-dialog-tools">
      <button type="button" className="media-icon-button" title="导出视频" aria-label="导出视频" disabled={busy} onClick={onExport}><Download size={18} /></button>
      <button ref={closeButton} type="button" className="media-icon-button" title="关闭视频预览" aria-label="关闭视频预览" onClick={onClose}><X size={18} /></button>
    </div></div>
    <VideoFeedback pending={pending} exported={exported} />
    {error ? <div><button type="button" className="media-command" onClick={() => setAttempt(value => value + 1)}>重新读取本地视频</button></div>
      : url ? <video className="video-player" aria-label="本地视频播放器" src={url} controls preload="metadata" playsInline onError={() => { setError(operationFailure('videoPreview')); capture().show(operationFailure('videoPreview'), 'error', `video-decode:${taskId}:${selection.outputId}:${attempt}`, true) }} /> : <p className="media-notice" role="status">{opened ? '已在系统播放器打开' : '正在读取本地视频'}</p>}
  </dialog>
}

function VideoTaskController({ taskId, retryRunId, visible = true, onSummary, presentation = 'full' }: { taskId: string; retryRunId?: string | null; visible?: boolean; onSummary?: (summary: MediaJobSummary) => void; presentation?: 'full' | 'results' }) {
  const [view, setView] = useState<VideoTaskView | null>(null)
  const [pending, setPending] = useState<Command | null>(null)
  const [exported, setExported] = useState(false)
  const { capture } = useOperationFeedback(taskId)
  const queryFailure = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [preview, setPreview] = useState<OutputSelection | null>(null)
  const alive = useRef(false)
  const lifetime = useRef(0)
  const requestVersion = useRef(0)
  const commandBusy = useRef(false)

  const refresh = useCallback(async (afterCommand = false): Promise<void> => {
    if (!alive.current || commandBusy.current && !afterCommand) return
    const epoch = lifetime.current
    const version = ++requestVersion.current
    const notice = capture()
    const current = () => alive.current && lifetime.current === epoch && version === requestVersion.current && notice.isCurrent()
    try {
      const result = await window.electronAPI.getTaskVideo(taskId)
      if (!current()) return
      if (!result.success) {
        const message = failure(result, 'videoRead'); setError(message)
        if (!queryFailure.current) { queryFailure.current = true; notice.show(message) }
        return
      }
      if (result.data === null) { setView(null); setPreview(null); setError(null); setLoaded(true); queryFailure.current = false; return }
      const next = safeView(result.data, taskId)
      if (!next) { setView(null); setPreview(null); setError('视频任务数据不完整或执行模式不匹配，请刷新任务；持续失败请联系平台管理员。'); if (!queryFailure.current) { queryFailure.current = true; notice.show('视频任务数据不完整或执行模式不匹配，请刷新任务；持续失败请联系平台管理员。') }; return }
      setView(next)
      setLoaded(true)
      setError(null)
      queryFailure.current = false
    } catch {
      if (current()) { setError(operationFailure('videoRead')); if (!queryFailure.current) { queryFailure.current = true; notice.show(operationFailure('videoRead')) } }
    }
  }, [taskId, capture])

  useEffect(() => {
    // Keep the presentation importable by the existing Node SSR test runner.
    void import('../../styles/video-artifacts.css')
    alive.current = true
    const epoch = ++lifetime.current
    commandBusy.current = false
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      await refresh()
      if (active) timer = setTimeout(() => { void poll() }, POLL_INTERVAL)
    }
    if (typeof window.electronAPI?.getTaskVideo === 'function') void poll()
    else setLoaded(true)
    return () => { alive.current = false; active = false; lifetime.current = epoch + 1; if (timer) clearTimeout(timer) }
  }, [refresh])

  async function run(command: Command, execute: (api: ElectronAPI) => Promise<IpcCommandResult & { cancelled?: boolean }>): Promise<void> {
    if (!alive.current || commandBusy.current) return
    const epoch = lifetime.current
    commandBusy.current = true
    requestVersion.current++
    setExported(false)
    setPending(command)
    const notice = capture()
    const operation = command === 'export' ? 'videoExport' : command === 'retry' ? 'videoSave' : 'videoResume'
    try {
      const result = await execute(window.electronAPI)
      if (!alive.current || lifetime.current !== epoch || !notice.isCurrent()) return
      if (!result.success) notice.show(failure(result, operation))
      else if (command === 'export' && !result.cancelled) setExported(true)
      if (command !== 'export') await refresh(true)
    } catch {
      if (alive.current && lifetime.current === epoch && notice.isCurrent()) {
        notice.show(operationFailure(operation))
        if (command !== 'export') await refresh(true)
      }
    } finally {
      if (alive.current && lifetime.current === epoch) { commandBusy.current = false; setPending(null) }
    }
  }

  const exportOutput = (selection: OutputSelection) => { void run('export', api => api.exportVideoOutput({ taskId, ...selection })) }
  const previewAvailable = preview && view?.jobs.some(job => job.jobId === preview.jobId && videoOutputIsSaved(job, preview.outputId))
  useEffect(() => { if (preview && !previewAvailable) setPreview(null) }, [preview, previewAvailable])
  useEffect(() => { if (!visible) setPreview(null) }, [visible])
  const busy = pending !== null || error !== null
  const savedOutputCount = savedVideoOutputCount(view?.jobs ?? (loaded ? [] : null), Boolean(error))
  const outputCount = savedOutputCount
  const taskIssue = videoTaskIssue(view?.jobs ?? [])
  const summaryError = error || taskIssue
  const retryState = mediaRetryState(mediaReplayJobs(view?.jobs ?? [], retryRunId).map(job => job.generationStatus), loaded, Boolean(error))
  useEffect(() => {
    onSummary?.({ outputs: outputCount, error: summaryError, retryState })
  }, [onSummary, outputCount, summaryError, retryState])
  return <>
    {visible && presentation === 'results' && (error
      ? <p className="media-notice" role="alert">{error}</p>
      : !loaded && <p className="artifact-empty" role="status">正在读取视频成果…</p>)}
    {visible ? <VideoTaskContent taskId={taskId} view={view} busy={busy} pending={pending} exported={exported && !previewAvailable} presentation={presentation}
      onAction={(job, action) => { void run(action, api => action === 'resume' ? api.resumeVideoTracking({ taskId, jobId: job.jobId }) : api.retryVideoSave({ taskId, jobId: job.jobId })) }}
      onPreview={setPreview} onExport={exportOutput} /> : null}
    {visible && preview && previewAvailable && <VideoPreviewDialog key={`${taskId}:${preview.jobId}:${preview.outputId}`} taskId={taskId} selection={preview} busy={busy} pending={pending} exported={exported} onClose={() => setPreview(null)} onExport={() => exportOutput(preview)} />}
  </>
}

export function VideoTaskPanel({ taskId, retryRunId, visible = true, onSummary, presentation = 'full' }: { taskId: string; retryRunId?: string | null; visible?: boolean; onSummary?: (summary: MediaJobSummary) => void; presentation?: 'full' | 'results' }) {
  return <VideoTaskController key={taskId} taskId={taskId} retryRunId={retryRunId} visible={visible} onSummary={onSummary} presentation={presentation} />
}

export { VideoTaskPanel as VideoArtifactsPanel }
