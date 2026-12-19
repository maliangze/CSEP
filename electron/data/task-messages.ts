/**
 * electron/data/task-messages.ts — 消息投影
 *
 * 本模块不持有状态、不直接访问文件系统，只投影首轮输入、run 记录和事件时间线。
 *
 * 每个 run 产出至多两条消息：真实用户输入（若有）和最终助手回复。
 * 首个 run 的提示可能没落在 run 记录里（早期数据），
 * 用任务本身的 prompt 兜底。
 */
import type { ClientTaskMessage, TaskExecutionEvent } from '../../src/shared/types'
import type { TaskRunRecord } from './task-run-store'
import { finalResponseFromEvents } from '../../src/shared/run-response'

export interface TaskMessageSources {
  listRuns(taskId: string): Promise<TaskRunRecord[]>
  getTimeline(taskId: string, runId: string): Promise<TaskExecutionEvent[]>
}

export async function projectTaskMessages(
  sources: TaskMessageSources,
  taskId: string,
  initialPrompt: string,
  initialInput?: { createdAt: number; loadAttachments(): Promise<NonNullable<ClientTaskMessage['attachments']>> },
): Promise<ClientTaskMessage[]> {
  const runs = (await sources.listRuns(taskId)).sort((a, b) => a.startedAt - b.startedAt)
  if (!runs.length && initialInput) {
    const attachments = await initialInput.loadAttachments()
    return attachments.length ? [{ id: `${taskId}-goal`, role: 'user', content: initialPrompt, createdAt: initialInput.createdAt, attachments }] : []
  }
  const messages: ClientTaskMessage[] = []
  for (const [index, run] of runs.entries()) {
    if (run.inputKind !== 'script-summary') {
      const prompt = run.prompt ?? (index === 0 ? initialPrompt : '')
      const attachments = run.attachmentMetadata?.length ? run.attachmentMetadata
        : index === 0 && prompt === initialPrompt ? await initialInput?.loadAttachments() : undefined
      if (prompt.trim() || attachments?.length) {
        messages.push({ id: `${run.id}-user`, role: 'user', content: prompt, createdAt: run.startedAt, runId: run.id,
          ...(attachments?.length ? { attachments: structuredClone(attachments) } : {}) })
      }
    }
    const content = finalResponseFromEvents(await sources.getTimeline(taskId, run.id))
    if (content) {
      messages.push({
        id: `${run.id}-assistant`,
        role: 'assistant',
        content,
        createdAt: run.endedAt ?? run.startedAt,
        runId: run.id,
      })
    }
  }
  return messages
}


