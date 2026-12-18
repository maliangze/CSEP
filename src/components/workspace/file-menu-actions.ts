import { createContext, useContext } from 'react'
import { Copy, ExternalLink, FolderOpen, MessageSquarePlus, Pin, Save } from 'lucide-react'
import { useOperationFeedback } from '../feedback/use-operation-feedback'
import { canOpenResultFile, type ResultFileRequest } from '../../shared/result-files'
import { ContentMenuError, type ContentMenuCommand } from '../ContentCopyMenu'

export type AddFileToConversation = (file: ResultFileRequest) => Promise<void>
export const FileAttachmentTarget = createContext<AddFileToConversation | null>(null)

export function useFileMenuCommands(file: ResultFileRequest | null, name: string, onAdded?: () => void): ContentMenuCommand[] {
  const add = useContext(FileAttachmentTarget)
  const { capture } = useOperationFeedback()
  if (!file) return []
  const run = async (action: 'open' | 'copy-path' | 'save-as') => {
    const notice = capture()
    const result = await window.electronAPI.runResultFileAction({ action, file })
    if (result.success && result.attachmentCopy) notice.show('原文件不可用，已复制附件副本路径。', 'warning')
    if (!result.success && result.error?.message) throw new ContentMenuError(result.error.message)
    if (!result.success) throw new Error(action)
  }
  const commands: ContentMenuCommand[] = [
    { label: '打开文件夹', icon: FolderOpen, run: async () => {
      const notice = capture()
      const result = await window.electronAPI.revealResultFile(file)
      if (result.success && result.attachmentCopy) notice.show('原文件不可用，已定位到附件副本。', 'warning')
      if (!result.success && result.error?.message) throw new ContentMenuError(result.error.message)
      if (!result.success) throw new Error('reveal')
    } },
    { label: '在默认应用打开', icon: ExternalLink, disabledReason: canOpenResultFile(name, 'open') ? undefined : '此格式不能在默认应用中打开', run: () => run('open') },
  ]
  if (add) commands.push({ label: '添加到对话框', icon: MessageSquarePlus, separator: true, run: async () => {
      try { await add(file); onAdded?.() }
      catch (error) { if (error instanceof Error) throw new ContentMenuError(error.message); throw error }
  } })
  commands.push(
    { label: '复制路径', icon: Copy, separator: !add, run: () => run('copy-path') },
    { label: '另存为', icon: Save, separator: true, run: () => run('save-as') },
  )
  if ('attachmentId' in file) commands.push({ label: '永久保留副本', icon: Pin, disabledReason: '未能获取保留状态', run: async () => {},
    prepare: async () => {
      const status = await window.electronAPI.attachmentStorage({ action: 'pin-status', file })
      if (!status.success || !status.data) throw new Error('pin-status')
      const pinned = status.data.pinned
      return { label: pinned ? '取消永久保留' : '永久保留副本', icon: Pin, run: async () => {
        const notice = capture()
        const result = await window.electronAPI.attachmentStorage({ action: pinned ? 'unpin' : 'pin', file })
        if (!result.success || !result.data) throw new ContentMenuError(result.error?.message || '无法更改附件保留状态。')
        notice.show(result.data.pinned ? '已永久保留副本，清理时将跳过。' : '已取消永久保留。', 'success')
      } }
    },
  })
  return commands
}
