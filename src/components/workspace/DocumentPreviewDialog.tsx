import { ChevronLeft, ChevronRight, Copy, Ellipsis, LoaderCircle, Minus, Plus, RotateCcw, X } from 'lucide-react'
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import remarkGfm from 'remark-gfm'
import type { DocumentPreview, ReadableDocumentPreviewRequest } from '../../shared/document-preview'
import { documentPreviewFrame, staticHtmlPreviewFrame } from './document-preview-frame'
import { useOperationFeedback } from '../feedback/use-operation-feedback'
import { operationFailure, responseError } from '../../shared/arrangement-feedback'
import { useContentCopy } from '../ContentCopyMenu'
import { useFileMenuCommands } from './file-menu-actions'

const PdfPreview = lazy(() => import('./PdfDocumentPreview'))
const markdownPlugins = [remarkGfm, remarkCjkFriendly]
export type DocumentPreviewDialogProps = { request: ReadableDocumentPreviewRequest; name: string; version?: string; trigger?: RefObject<HTMLButtonElement | null>; onClose(): void }

export default function DocumentPreviewDialog(props: DocumentPreviewDialogProps) {
  const { request, name, version, trigger, onClose } = props
  const requestKey = JSON.stringify(request)
  const previewKey = `${requestKey}:${version}`
  const requestRef = useRef(request)
  requestRef.current = request
  const draft = 'sessionId' in request
  const wechat = 'wechatPreviewId' in request
  const { capture } = useOperationFeedback(previewKey)
  const dialog = useRef<HTMLDialogElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const [data, setData] = useState<DocumentPreview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [section, setSection] = useState(0)
  const [showSource, setShowSource] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    const element = dialog.current
    const opener = trigger?.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    element?.showModal(); close.current?.focus()
    return () => { element?.close(); if (opener?.isConnected) opener.focus({ preventScroll: true }) }
  }, [trigger])
  useEffect(() => {
    let active = true
    const notice = capture()
    const failed = (message: string) => {
      if (!active || !notice.isCurrent()) return
      setError(message)
      if (!wechat) notice.show(message, 'error', `document-preview:${previewKey}:${attempt}`, true)
    }
    setData(null); setError(null); setSection(0); setShowSource(false); setZoom(1); setCopied(false)
    void window.electronAPI.previewArrangementDocument(requestRef.current).then(result => {
      if (!active || !notice.isCurrent()) return
      if (!result.success || !result.data) { failed(responseError(result, 'documentPreview').message); return }
      setData(result.data)
    }).catch(() => failed(operationFailure('documentPreview')))
    return () => { active = false }
  }, [previewKey, attempt, capture, wechat])
  const content = data?.content
  const text = content?.kind === 'text' || content?.kind === 'markdown' ? content.text : ''
  const isHtmlFile = content?.kind === 'text' && data?.format.toLowerCase().replace(/^\./, '') === 'html'
  const showStaticHtml = isHtmlFile && !showSource
  const staticHtml = useMemo(() => showStaticHtml ? staticHtmlPreviewFrame(text, zoom) : '', [showStaticHtml, text, zoom])
  const count = content?.kind === 'html' ? content.sections.length : showStaticHtml ? 1 : Math.max(1, Math.ceil(text.length / 100_000))
  const index = Math.min(section, count - 1)
  const part = text.slice(index * 100_000, (index + 1) * 100_000)
  const copyText = async () => {
    const notice = capture()
    try { await navigator.clipboard.writeText(part); if (notice.isCurrent()) setCopied(true) }
    catch { if (notice.isCurrent()) { setCopied(false); notice.show('文档内容复制失败，请重试或手动选择内容复制。') } }
  }
  const closePreview = () => {
    dialog.current?.close()
    onClose()
  }
  const commands = useFileMenuCommands(draft ? null : request, name, closePreview)
  const { showMenu, menu } = useContentCopy()
  return <dialog ref={dialog} className="document-preview-dialog" aria-label={`文档预览：${name}`} onCancel={event => { event.preventDefault(); closePreview() }}
    onContextMenu={commands.length ? event => showMenu(event, commands) : undefined} onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePreview() }
      else if (commands.length) showMenu(event, commands)
    }}
    onClick={event => { if (event.target === event.currentTarget) closePreview() }}>
    <header className="document-preview-heading"><div><strong title={name}>{name}</strong><small>{wechat ? '微信分享附件' : draft ? '待发送附件' : 'attachmentId' in request ? '对话原附件' : 'fileId' in request ? data?.source === 'arrangement-output' ? '工作区原文件' : data ? '当前对话成果' : '产出文件' : data?.source === 'verified-original' ? '已核对原件' : data?.source === 'recovered-snapshot' ? '历史恢复版本' : '节点验收版本'}</small></div>
      <div className="document-preview-actions">
        {commands.length > 0 ? <button type="button" title="文件操作" aria-label="文件操作" aria-haspopup="menu" onClick={event => showMenu(event, commands)}><Ellipsis size={17} aria-hidden /></button> : null}
        <button type="button" title="重新读取" aria-label="重新读取文档" onClick={() => setAttempt(value => value + 1)}><RotateCcw size={17} /></button>
        <button ref={close} type="button" title="关闭预览" aria-label="关闭文档预览" onClick={closePreview}><X size={18} /></button>
      </div>
    </header>
    {error ? <div className="document-preview-state"><p role="status">{error}</p><button type="button" className="ent-btn sm" onClick={() => setAttempt(value => value + 1)}><RotateCcw size={14} />重试预览</button></div>
      : !content ? <div className="document-preview-state" role="status"><LoaderCircle size={22} className="animate-spin" /><p>正在读取文档</p></div>
        : content.kind === 'pdf' ? <Suspense fallback={<div className="document-preview-state" role="status">正在加载 PDF</div>}><PdfPreview bytes={content.bytes} /></Suspense>
          : <>
            <div className="document-preview-toolbar">
              {isHtmlFile ? <div className="document-preview-modes" role="group" aria-label="HTML 显示方式">
                <button type="button" className="ent-btn sm" aria-pressed={!showSource} onClick={() => { setShowSource(false); setSection(0); setCopied(false) }}>预览效果</button>
                <button type="button" className="ent-btn sm" aria-pressed={showSource} onClick={() => { setShowSource(true); setCopied(false) }}>查看源码</button>
              </div> : content.kind === 'html' && count > 1 ? <select aria-label="选择文档章节、工作表或页面" value={index} onChange={event => setSection(Number(event.target.value))}>{content.sections.map((item, i) => <option key={i} value={i}>{item.title}</option>)}</select> : <span>{content.kind === 'html' ? content.sections[0].title : content.kind === 'markdown' ? 'Markdown' : '文本'}</span>}
              {count > 1 ? <div className="document-preview-pager"><button type="button" title="上一页" aria-label="上一页" disabled={index === 0} onClick={() => setSection(value => value - 1)}><ChevronLeft size={17} /></button><span>{index + 1} / {count}</span><button type="button" title="下一页" aria-label="下一页" disabled={index + 1 === count} onClick={() => setSection(value => value + 1)}><ChevronRight size={17} /></button></div> : null}
              <div className="document-preview-actions"><button type="button" title="缩小" aria-label="缩小文档" disabled={zoom <= 0.5} onClick={() => setZoom(value => Math.max(0.5, value - 0.1))}><Minus size={16} /></button><span className="document-preview-zoom">{Math.round(zoom * 100)}%</span><button type="button" title="放大" aria-label="放大文档" disabled={zoom >= 2} onClick={() => setZoom(value => Math.min(2, value + 0.1))}><Plus size={16} /></button>{!showStaticHtml && text ? <button type="button" title={copied ? '已复制' : '复制当前页文本'} aria-label="复制当前页文本" onClick={() => void copyText()}><Copy size={16} /></button> : null}</div>
            </div>
            {showStaticHtml ? <>
              <p className="document-preview-notice">静态预览 · 脚本和外部资源未加载</p>
              <iframe className="document-preview-frame" title={`${name} · 静态预览`} sandbox="" referrerPolicy="no-referrer" srcDoc={staticHtml} />
            </> : content.kind === 'html' ? <>
              <p className="document-preview-notice">{content.notices.join(' ')}</p>
              <iframe key={index} className="document-preview-frame" title={`${name} · ${content.sections[index].title}`} sandbox="" referrerPolicy="no-referrer" srcDoc={documentPreviewFrame(content.sections[index].html, zoom)} />
            </> : <div className="document-preview-text" style={{ fontSize: `${Math.round(15 * zoom)}px` }}>
              {content.kind === 'markdown' ? <div className="document-preview-markdown">
                <ReactMarkdown remarkPlugins={markdownPlugins} skipHtml components={{
                  a: ({ children }) => <span>{children}</span>,
                  img: () => <span>［图片请查看原件］</span>,
                  table: ({ children }) => <div className="document-preview-table"><table>{children}</table></div>,
                }}>{part}</ReactMarkdown>
              </div> : <pre>{part}</pre>}
            </div>}
          </>}
    {menu}
  </dialog>
}
