import { FileText, ListChecks, RotateCcw, Shield } from 'lucide-react'
import React from 'react'
import { RUN_PERMISSIONS } from '../../../features/enterprise/run-settings'
import type { ArrangementPermissionPreset } from '../../../shared/types'

export const scheduledRerunMessage = '沿用本次执行的原输入，将这个定时任务立即重新执行一次。'
const scheduledPrompts = [
  { label: '总结成果', message: '总结本次定时执行的成果和交付物。', Icon: FileText },
  { label: '查看执行过程', message: '梳理本次定时任务的执行过程。', Icon: ListChecks },
  { label: '重新执行', message: scheduledRerunMessage, Icon: RotateCcw },
]

export function ScheduledFollowupPrompts({ draft, disabled, rerunDisabled, onSelect, filePermission, prompts = scheduledPrompts, label = '定时任务快捷操作' }: {
  draft: string; disabled: boolean; rerunDisabled?: boolean; onSelect: (message: string) => void
  filePermission?: ArrangementPermissionPreset | 'unknown'
  prompts?: typeof scheduledPrompts; label?: string
}): React.JSX.Element {
  const hasCustomDraft = Boolean(draft.trim()) && !prompts.some(prompt => prompt.message === draft)
  return <div className="ent-arr-discussion-prompts ent-scheduled-followup-prompts" role="group" aria-label={label}>
    {prompts.map(({ label, message, Icon }) => <button key={label} type="button" disabled={disabled || hasCustomDraft || (rerunDisabled && message === scheduledRerunMessage)}
      title={`填入：${message}`} onClick={() => onSelect(message)}><Icon size={14} aria-hidden />{label}</button>)}
    {filePermission && <span className="ent-followup-permission">
      <Shield size={14} aria-hidden />
      <span>追问文件权限 · {filePermission === 'full-local' ? '本机可读，写入需确认' : RUN_PERMISSIONS.find(item => item.id === filePermission)?.label ?? '待确认'}</span>
    </span>}
  </div>
}
