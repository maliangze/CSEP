import { FileText, ListChecks, RotateCcw } from 'lucide-react'
import React from 'react'

const prompts = [
  { label: '总结成果', message: '总结本次定时执行的成果和交付物。', Icon: FileText },
  { label: '查看执行过程', message: '梳理本次定时任务的执行过程。', Icon: ListChecks },
  { label: '重新执行', message: '沿用本次执行的原输入，将这个定时任务立即重新执行一次。', Icon: RotateCcw },
]

export function ScheduledFollowupPrompts({ draft, disabled, onSelect }: {
  draft: string; disabled: boolean; onSelect: (message: string) => void
}): React.JSX.Element {
  const hasCustomDraft = Boolean(draft.trim()) && !prompts.some(prompt => prompt.message === draft)
  return <div className="ent-arr-discussion-prompts ent-scheduled-followup-prompts" role="group" aria-label="定时任务快捷操作">
    {prompts.map(({ label, message, Icon }) => <button key={label} type="button" disabled={disabled || hasCustomDraft}
      title={`填入：${message}`} onClick={() => onSelect(message)}><Icon size={14} aria-hidden />{label}</button>)}
  </div>
}
