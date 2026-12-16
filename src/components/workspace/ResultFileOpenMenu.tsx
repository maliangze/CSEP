import { AppWindow, ChevronDown, ExternalLink, Eye, LoaderCircle } from 'lucide-react'
import { useRef, useState, type ReactNode } from 'react'
import { canOpenResultFile, type ResultFileRequest } from '../../shared/result-files'
import { ContentActionMenu, type ContentMenuItem } from '../ContentCopyMenu'
import { useOperationFeedback } from '../feedback/use-operation-feedback'

type Option = ContentMenuItem & { action: 'open' | 'open-with' | 'preview' }

export function ResultFileOpenMenu({ file, name, preview, children }: {
  file: ResultFileRequest; name: string; preview?: () => void; children?: ReactNode
}) {
  const { capture } = useOperationFeedback(JSON.stringify(file))
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const platform = typeof window !== 'undefined' ? window.electronAPI?.platform : undefined
  const options: Option[] = []
  if (canOpenResultFile(name, 'open')) options.push({ action: 'open', label: '用系统默认应用打开', icon: ExternalLink, description: '跟随电脑的文件关联', badge: '默认' })
  if ((platform === 'win32' || platform === 'darwin') && canOpenResultFile(name, 'open-with')) {
    options.push({ action: 'open-with', label: '选择其他应用…', icon: AppWindow, description: '仅本次打开' })
  }
  if (!options.length) return children ?? null
  if (preview) options.push({ action: 'preview', label: '在元机AI内预览', icon: Eye, separator: true })

  const select = async ({ action }: Option) => {
    if (action === 'preview') { preview?.(); return }
    if (pending.current) return
    const notice = capture()
    const fallback = action === 'open' ? '无法用系统默认应用打开，请检查系统文件关联。' : '无法用所选应用打开文件，请重试。'
    pending.current = true
    setBusy(true)
    try {
      const result = await window.electronAPI.runResultFileAction({ action, file })
      if (!result.success) notice.show(result.error?.message || fallback)
    } catch { notice.show(fallback) }
    finally { pending.current = false; setBusy(false) }
  }

  return <ContentActionMenu className={children ? 'result-file-open-split' : undefined} label="文件打开方式"
    triggerLabel={`选择 ${name} 的打开方式`} triggerTitle={preview ? '预览和打开方式' : '打开方式'}
    triggerClassName="ent-btn sm result-file-open-trigger" triggerIcon={<>
      {!children && <span>打开方式</span>}{busy ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <ChevronDown size={14} aria-hidden />}
    </>} openOnContextMenu={false} busy={busy} items={options} onSelect={option => void select(option)}>
    {children}
  </ContentActionMenu>
}
