import type { OpenDialogOptions, OpenDialogReturnValue } from 'electron'
import type { MacDirectGrants } from '../runtime/conversation-script-runtime'

export const macDirectLabels = { conversation: '对话', arrangement: '工作编排', scheduled: '定时任务' } as const

// Host-only. No path, entry name or confirmation is accepted from the renderer.
export async function pickMacDirectDirectory(grants: MacDirectGrants, entry: keyof typeof macDirectLabels,
  show: (options: OpenDialogOptions) => Promise<OpenDialogReturnValue>): Promise<boolean> {
  const label = macDirectLabels[entry]
  return grants.select(entry, async () => {
    const result = await show({
      properties: ['openDirectory', 'noResolveAliases'],
      title: `选择${label}目录`,
      message: `${label}脚本可直接修改目录内的原件，停止后不会回滚。${entry === 'scheduled' ? '定时任务可在无人值守时运行。' : ''}取消后本入口保持未授权。`,
      buttonLabel: `授权给${label}`,
    })
    if (result.canceled === true) return undefined
    if (result.canceled !== false || !Array.isArray(result.filePaths) || result.filePaths.length !== 1 ||
        typeof result.filePaths[0] !== 'string' || !result.filePaths[0]) throw new Error('Invalid directory selection.')
    return result.filePaths[0]
  })
}
