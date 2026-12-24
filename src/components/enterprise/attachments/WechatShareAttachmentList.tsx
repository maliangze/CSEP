import { AudioLines, File, FileArchive, FileText, Image, Paperclip, Play, RotateCcw, Video } from 'lucide-react'
import { useState } from 'react'
import { useResultFilePreview } from '../../../features/enterprise/use-result-file-preview'
import type { WechatShareFile, WechatShareFilePreviewRequest } from '../../../shared/attachment-contracts'
import { fileExtension } from '../../../shared/document-formats'
import { DocumentPreviewButton } from '../../workspace/DocumentPreviewButton'
import { AttachmentImageDialog, AttachmentPlayer, formatAttachmentBytes } from './AttachmentMediaPreview'

const categories = {
  image: { icon: Image, label: '图片' },
  video: { icon: Video, label: '视频' },
  audio: { icon: AudioLines, label: '音频' },
  document: { icon: FileText, label: '文档' },
  archive: { icon: FileArchive, label: '压缩包' },
  other: { icon: File, label: '其他文件' },
}

export function WechatShareAttachmentList({ files, sessionId, wechatPreviewId, busy }: {
  files: readonly WechatShareFile[]
  sessionId: string
  wechatPreviewId: string
  busy: boolean
}) {
  return <section className="wechat-transcript-section wechat-transcript-attachments">
    <h3 className="wechat-transcript-section-title"><Paperclip size={15} aria-hidden />附件 <span className="wechat-transcript-count">{files.length}</span></h3>
    <ul className="wechat-transcript-files" aria-label="收到的附件" tabIndex={0}>
      {files.map((file, fileIndex) => <WechatAttachmentRow key={file.displayName} file={file} busy={busy} request={{ sessionId, wechatPreviewId, fileIndex }} />)}
    </ul>
  </section>
}

function WechatAttachmentRow({ file, request, busy }: { file: WechatShareFile; request: WechatShareFilePreviewRequest; busy: boolean }) {
  const { icon: Icon, label } = categories[file.kind]
  const extension = fileExtension(file.displayName)
  const type = extension && extension.length <= 8 ? `${label} · ${extension.toUpperCase()}` : label
  return <li>
    {file.preview === 'image' ? <WechatAttachmentImage file={file} request={request} busy={busy} /> :
      <span className={`wechat-transcript-attachment-icon is-${file.kind}`}><Icon size={17} aria-hidden /></span>}
    <div>
      <strong title={file.displayName}>{file.displayName}</strong>
      <small>{type} · {formatAttachmentBytes(file.byteLength)}</small>
      {file.preview === 'document' ? <DocumentPreviewButton {...request} name={file.displayName} format={extension} disabled={busy}
        className="wechat-transcript-file-action" />
        : file.preview === 'video' || file.preview === 'audio' ? <WechatAttachmentPlayback file={file} request={request} kind={file.preview} busy={busy} />
          : file.preview === 'image' ? null : <small>不支持预览</small>}
    </div>
  </li>
}

function WechatAttachmentImage({ file, request, busy }: { file: WechatShareFile; request: WechatShareFilePreviewRequest; busy: boolean }) {
  const { preview, error, fail, retry } = useResultFilePreview(request)
  const [opened, setOpened] = useState(false)
  const failed = () => { setOpened(false); fail('图片预览不可用，请重试。') }
  const label = `${error ? '重试图片预览' : '查看图片'}：${file.displayName}`
  return <div className="wechat-transcript-thumbnail">
    <button type="button" className="wechat-transcript-attachment-icon is-image" disabled={busy || (!preview && !error)}
      aria-label={label} title={error || label} onClick={() => error ? retry() : setOpened(true)}>
      {preview ? <img src={preview.url} alt="" loading="lazy" onError={failed} /> :
        error ? <RotateCcw size={17} aria-hidden /> : <Image size={17} aria-hidden />}
    </button>
    {error && <small role="status">预览失败</small>}
    {opened && preview && <AttachmentImageDialog url={preview.url} attachment={file} onClose={() => setOpened(false)} onError={failed} />}
  </div>
}

function WechatAttachmentPlayback({ file, request, kind, busy }: { file: WechatShareFile; request: WechatShareFilePreviewRequest; kind: 'video' | 'audio'; busy: boolean }) {
  const [opened, setOpened] = useState(false)
  const label = kind === 'video' ? '预览视频' : '试听音频'
  return <>
    <button type="button" className="wechat-transcript-file-action" aria-label={`${label}：${file.displayName}`} disabled={busy} onClick={() => setOpened(true)}>
      <Play size={14} aria-hidden />{label}
    </button>
    {opened && <AttachmentPlayer attachment={file} request={request} kind={kind} onClose={() => setOpened(false)} />}
  </>
}
