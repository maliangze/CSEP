import { Eye, LoaderCircle } from 'lucide-react'
import { Component, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { useOperationFeedback } from '../feedback/use-operation-feedback'
import { operationFailure } from '../../shared/arrangement-feedback'
import { supportsDocumentPreview, type ReadableDocumentPreviewRequest } from '../../shared/document-preview'
import type { DocumentPreviewDialogProps } from './DocumentPreviewDialog'

type TriggerProps = { name: string; format: string; version?: string; className?: string; linkText?: string; iconOnly?: boolean; disabled?: boolean; wrapTrigger?: (trigger: ReactNode, show: () => void) => ReactNode }
type Props = ReadableDocumentPreviewRequest & TriggerProps

class PreviewBoundary extends Component<{ children: ReactNode; onClose(): void; onFailure(): void }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } { return { failed: true } }
  componentDidCatch() { this.props.onFailure() }
  render() {
    if (!this.state.failed) return this.props.children
    return <span><button type="button" className="ent-btn sm" onClick={this.props.onClose}>关闭</button></span>
  }
}

export function DocumentPreviewButton(props: Props) {
  if (!supportsDocumentPreview(props.format)) return null
  const request: ReadableDocumentPreviewRequest = 'wechatPreviewId' in props ? { sessionId: props.sessionId, wechatPreviewId: props.wechatPreviewId, fileIndex: props.fileIndex }
    : 'sessionId' in props ? { sessionId: props.sessionId, attachmentId: props.attachmentId, sha256: props.sha256 }
    : 'attachmentId' in props ? { taskId: props.taskId, attachmentId: props.attachmentId, sha256: props.sha256 }
      : 'fileId' in props ? { taskId: props.taskId, fileId: props.fileId } : { taskId: props.taskId, nodeId: props.nodeId, deliverableId: props.deliverableId }
  const previewKey = JSON.stringify([request, props.version])
  return <PreviewTrigger {...props} key={previewKey} previewKey={previewKey} request={request} />
}

function PreviewTrigger({ previewKey, request, name, version, className, linkText, iconOnly, disabled, wrapTrigger }: TriggerProps & { previewKey: string; request: ReadableDocumentPreviewRequest }) {
  const { capture } = useOperationFeedback(previewKey)
  const trigger = useRef<HTMLButtonElement>(null)
  const [Dialog, setDialog] = useState<ComponentType<DocumentPreviewDialogProps> | null>(null)
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const close = () => {
    setOpen(false)
  }
  const show = async () => {
    const notice = capture()
    setError(false)
    if (Dialog) { setOpen(true); return }
    setLoading(true)
    try {
      const module = await import('./DocumentPreviewDialog')
      if (notice.isCurrent()) { setDialog(() => module.default); setOpen(true) }
    } catch { if (notice.isCurrent()) { setError(true); notice.show(operationFailure('documentPreview')) } }
    finally { if (notice.isCurrent()) setLoading(false) }
  }
  const openPreview = () => { if (!loading && !disabled) void show() }
  const label = `${error ? '重试预览文档' : '预览文档'}：${name}`
  const button = <button ref={trigger} type="button" className={className ?? 'ent-btn sm'} title={label} aria-label={label} disabled={loading || disabled} onClick={openPreview}>
      {loading ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <Eye size={iconOnly ? 18 : 14} aria-hidden />}{!iconOnly && <span>{linkText ?? (error ? '重试' : '预览')}</span>}
    </button>
  return <>
    {wrapTrigger ? wrapTrigger(button, openPreview) : button}
    {Dialog && open ? <PreviewBoundary onFailure={() => capture().show(operationFailure('documentPreview'))} onClose={close}><Dialog request={request} name={name} version={version} trigger={trigger} onClose={close} /></PreviewBoundary> : null}
  </>
}
