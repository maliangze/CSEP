import { AudioLines, Copy, LoaderCircle, Maximize, Play, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { AttachmentPreviewRequest } from '../../../shared/attachment-contracts'
import { attachmentPreviewKind } from '../../../shared/attachment-media-formats'
import type { ResultMediaPreviewRequest } from '../../../shared/result-files'
import { useResultFilePreview } from '../../../features/enterprise/use-result-file-preview'
import { imageCopyHandlers, useImagePreviewCopy, type ContentMenuCommand, type CopyMenuHandler } from '../../ContentCopyMenu'
import { useFileMenuCommands } from '../../workspace/file-menu-actions'

interface AttachmentMediaDisplay {
  displayName: string
  byteLength: number
  width?: number
  height?: number
}
interface AttachmentMedia extends AttachmentMediaDisplay {
  attachmentId: string
  sha256: string
  mediaType: string
}

export function AttachmentMediaPreview({ attachment, source, className, onCopyMenu, commands }: {
  attachment: AttachmentMedia
  source: { sessionId: string } | { taskId: string } | undefined
  className: string
  onCopyMenu?: CopyMenuHandler
  commands?: readonly ContentMenuCommand[]
}) {
  const kind = attachmentPreviewKind(attachment.mediaType)
  if (!source || !kind) return null
  const request = { ...source, attachmentId: attachment.attachmentId, sha256: attachment.sha256 }
  const props = { attachment, request, className, onCopyMenu, commands }
  const key = JSON.stringify(request)
  return kind === 'image' ? <ImageAttachment key={key} {...props} /> : <PlayableAttachment key={key} {...props} kind={kind} />
}

interface PreviewProps {
  attachment: AttachmentMedia
  request: AttachmentPreviewRequest
  className: string
  onCopyMenu?: CopyMenuHandler
  commands?: readonly ContentMenuCommand[]
}

function ImageAttachment({ attachment, request, className, onCopyMenu, commands }: PreviewProps) {
  const [url, setUrl] = useState<string>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [opened, setOpened] = useState(false)
  const requestRef = useRef(request)
  requestRef.current = request
  useEffect(() => {
    let active = true
    let objectUrl: string | undefined
    setUrl(undefined)
    setFailed(false)
    void Promise.resolve().then(() => active ? window.electronAPI.previewAttachment(requestRef.current) : undefined).then(result => {
      if (!active) return
      if (!result?.success || !result.data) { setFailed(true); return }
      objectUrl = URL.createObjectURL(new Blob([new Uint8Array(result.data.bytes)], { type: result.data.mediaType }))
      setUrl(objectUrl)
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [attempt])
  const label = failed ? '重新读取图片' : `查看图片：${attachment.displayName}`
  return <>
    <button type="button" className={className} disabled={!url && !failed} title={label} aria-label={label}
      {...(onCopyMenu ? imageCopyHandlers(onCopyMenu, undefined, commands) : undefined)}
      onClick={() => failed ? setAttempt(value => value + 1) : setOpened(true)}>
      {url && !failed ? <img src={url} alt={attachment.displayName} onError={() => { setOpened(false); setFailed(true) }} />
        : <span className="ent-message-attachment-placeholder" role="status">{failed ? <RotateCcw size={18} aria-hidden /> : <LoaderCircle size={18} className="ent-spin" aria-hidden />}{failed ? '预览不可用' : '图片加载中…'}</span>}
    </button>
    {opened && url && !failed ? <AttachmentImageDialog url={url} attachment={attachment} request={request}
      onClose={() => setOpened(false)} onError={() => { setOpened(false); setFailed(true) }} /> : null}
  </>
}

function PlayableAttachment({ attachment, request, className, kind }: PreviewProps & { kind: 'video' | 'audio' }) {
  const [opened, setOpened] = useState(false)
  const audio = kind === 'audio'
  const label = `${audio ? '试听音频' : '查看视频'}：${attachment.displayName}`
  const Icon = audio ? AudioLines : Play
  return <>
    <button type="button" className={`${className} is-playable`} title={label} aria-label={label} onClick={() => setOpened(true)}>
      <Icon size={audio ? 18 : 23} aria-hidden />
    </button>
    {opened ? <AttachmentPlayer attachment={attachment} request={request} kind={kind} onClose={() => setOpened(false)} /> : null}
  </>
}

export function AttachmentPlayer({ attachment, request, kind, onClose }: { attachment: AttachmentMediaDisplay; request: ResultMediaPreviewRequest; kind: 'video' | 'audio'; onClose: () => void }) {
  const { preview, error, retry, fail } = useResultFilePreview(request)
  const kindLabel = kind === 'audio' ? '音频' : '视频'
  const controlsList = 'sessionId' in request ? 'nodownload' : undefined
  const mediaError = (code?: number) => fail(code === 4 ? `无法播放此${kindLabel}，可能是格式或编码不受支持。` : `${kindLabel}暂时无法播放，请重试。`)
  return <AttachmentDialog label={`${kindLabel}预览：${attachment.displayName}`} compact={kind === 'audio'} onClose={onClose}>
    <AttachmentHeading attachment={attachment} kind={kindLabel} onClose={onClose} />
    <div className="ent-attachment-image-viewport">
      {error ? <div className="ent-attachment-playback-error" role="status"><span>{error}</span><button type="button" className="ent-btn sm" onClick={retry}><RotateCcw size={14} aria-hidden />重新读取</button></div>
        : !preview ? <span className="ent-message-attachment-placeholder" role="status"><LoaderCircle size={20} className="ent-spin" aria-hidden />{kindLabel}加载中…</span>
          : kind === 'audio' ? <audio src={preview.url} controls controlsList={controlsList} preload="metadata" aria-label={`播放 ${attachment.displayName}`} onError={event => mediaError(event.currentTarget.error?.code)} />
            : <video src={preview.url} controls controlsList={controlsList} preload="metadata" playsInline aria-label={`播放 ${attachment.displayName}`} onError={event => mediaError(event.currentTarget.error?.code)} />}
    </div>
  </AttachmentDialog>
}

function AttachmentDialog({ label, onClose, children, menuHandlers, compact }: {
  label: string; onClose: () => void; children: ReactNode; menuHandlers?: ReturnType<typeof useImagePreviewCopy>['triggerProps']; compact?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    element?.showModal()
    return () => { element?.close(); if (opener?.isConnected) opener.focus({ preventScroll: true }) }
  }, [])
  return <dialog ref={dialog} className={`ent-attachment-image-dialog${compact ? ' is-audio' : ''}`} aria-label={label}
    onCancel={event => { event.preventDefault(); onClose() }} onContextMenu={menuHandlers?.onContextMenu}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose() }
      else menuHandlers?.onKeyDown(event)
    }}
    onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    {children}
  </dialog>
}

function AttachmentHeading({ attachment, kind, onClose, children }: { attachment: AttachmentMediaDisplay; kind: '图片' | '视频' | '音频'; onClose: () => void; children?: ReactNode }) {
  return <header className="ent-attachment-image-heading">
    <div><strong>{attachment.displayName}</strong><small>{attachment.width && attachment.height ? `${attachment.width} × ${attachment.height} · ` : ''}{formatAttachmentBytes(attachment.byteLength)}</small></div>
    <div className="ent-attachment-image-actions">
      {children}
      <button type="button" title={`关闭${kind}预览`} aria-label={`关闭${kind}预览`} onClick={onClose} autoFocus><X size={18} aria-hidden /></button>
    </div>
  </header>
}

export function AttachmentImageDialog({ url, attachment, request, onClose, onError }: {
  url: string; attachment: AttachmentMediaDisplay; request?: AttachmentPreviewRequest; onClose: () => void; onError: () => void
}) {
  const commands = useFileMenuCommands(request && 'taskId' in request ? request : null, attachment.displayName, onClose)
  const { imageProps, copyButtonProps, menu, triggerProps } = useImagePreviewCopy(url, undefined, commands)
  const [zoom, setZoom] = useState(0)
  const [width, setWidth] = useState(attachment.width ?? 800)
  return <AttachmentDialog label={`图片预览：${attachment.displayName}`} onClose={onClose} menuHandlers={triggerProps}>
    <AttachmentHeading attachment={attachment} kind="图片" onClose={onClose}>
      <button type="button" title="缩小图片" aria-label="缩小图片" disabled={zoom > 0 && zoom <= 0.25} onClick={() => setZoom(value => value === 0 ? 0.75 : Math.max(0.25, value - 0.25))}><ZoomOut size={18} /></button>
      <span>{zoom ? `${Math.round(zoom * 100)}%` : '适应'}</span>
      <button type="button" title="放大图片" aria-label="放大图片" disabled={zoom >= 4} onClick={() => setZoom(value => value === 0 ? 1 : Math.min(4, value + 0.25))}><ZoomIn size={18} /></button>
      <button type="button" title="适应窗口" aria-label="适应窗口" onClick={() => setZoom(0)}><Maximize size={18} /></button>
      <button type="button" {...copyButtonProps}><Copy size={18} aria-hidden /></button>
    </AttachmentHeading>
    <div className={`ent-attachment-image-viewport${zoom ? ' is-zoomed' : ''}`}>
      <img {...imageProps} src={url} alt={attachment.displayName} style={zoom ? { width: width * zoom } : undefined}
        onLoad={event => { imageProps.onLoad(); setWidth(event.currentTarget.naturalWidth) }} onError={() => { imageProps.onError(); onError() }} />
    </div>
    {menu}
  </AttachmentDialog>
}

export function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
