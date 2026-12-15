import { FileText, ListChecks, RotateCcw } from 'lucide-react'
import React from 'react'

export const scheduledRerunMessage = '沿用本次执行的原输入，将这个定时任务立即重新执行一次。'
const scheduledPrompts = [
  { label: '总结成果', message: '总结本次定时执行的成果和交付物。', Icon: FileText },
  { label: '查看执行过程', message: '梳理本次定时任务的执行过程。', Icon: ListChecks },
  { label: '重新执行', message: scheduledRerunMessage, Icon: RotateCcw },
]

export function ScheduledFollowupPrompts({ draft, disabled, rerunDisabled, onSelect, prompts = scheduledPrompts, label = '定时任务快捷操作' }: {
  draft: string; disabled: boolean; rerunDisabled?: boolean; onSelect: (message: string) => void
  prompts?: typeof scheduledPrompts; label?: string
}): React.JSX.Element {
  const hasCustomDraft = Boolean(draft.trim()) && !prompts.some(prompt => prompt.message === draft)
  return <div className="ent-arr-discussion-prompts ent-scheduled-followup-prompts" role="group" aria-label={label}>
    {prompts.map(({ label, message, Icon }) => <button key={label} type="button" disabled={disabled || hasCustomDraft || (rerunDisabled && message === scheduledRerunMessage)}
      title={`填入：${message}`} onClick={() => onSelect(message)}><Icon size={14} aria-hidden />{label}</button>)}
  </div>
}
