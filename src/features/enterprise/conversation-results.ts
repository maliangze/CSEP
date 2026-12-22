import { orderedGenerations, videoResultName } from '../../shared/media-result-naming'
import { videoOutputExtension } from '../../shared/video-media'
import type { ResultFileRequest } from '../../shared/result-files'
import type { VideoTaskView } from '../../shared/video-host'
import type { ConversationReplyItem } from './conversation-transcript'
import type { WorkDeliverable, WorkItem } from './types'

export interface ConversationResult {
  file: WorkDeliverable
  request?: ResultFileRequest
  runId?: string
  createdAt?: number
}

/** Match only paths to files registered for this reply, including workspace-relative aliases. */
export function conversationResultPaths(results: readonly ConversationResult[], workDir: string | null): string[] {
  const workspace = workDir?.replace(/\\/g, '/').replace(/\/+$/, '')
  return results.flatMap(({ file }) => {
    if (!file.path) return []
    const path = file.path.replace(/\\/g, '/').replace(/^\.\//, '')
    if (!workspace) return [path]
    if (path.startsWith(`${workspace}/`)) return [path, path.slice(workspace.length + 1)]
    return /^(?:\/|[a-z][a-z0-9+.-]*:)/i.test(path) ? [path] : [path, `${workspace}/${path}`]
  })
}

function readableResultText(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, encoded => {
    try { return decodeURIComponent(encoded) } catch { return encoded }
  }).replace(/\\/g, '/')
}

export function savedConversationVideos(taskId: string, view: VideoTaskView): ConversationResult[] {
  const seen = new Set<string>()
  return orderedGenerations(taskId, view.jobs).flatMap((job, jobIndex) => job.outputs.flatMap((output, index) => {
    const key = `${job.jobId}:${output.outputId}`
    const saved = job.savedOutputIds === undefined ? job.saveStatus === 'SAVED' : job.savedOutputIds.includes(output.outputId)
    if (!saved || seen.has(key)) return []
    seen.add(key)
    const format = videoOutputExtension(output.mimeType)
    const name = videoResultName(jobIndex, index, job.outputs.length, output.mimeType)
    return [{ file: { id: key, name, format, path: '', note: '', previewVersion: output.sha256,
      sourceArtifact: { kind: 'video' as const, artifactId: output.outputId, sha256: output.sha256 } },
    request: { taskId, jobId: job.jobId, outputId: output.outputId }, createdAt: job.createdAt }]
  }))
}

/** Only registered task files become cards; reply text is used for placement, never file access. */
export function groupConversationResults(work: WorkItem, items: ConversationReplyItem[], media: ConversationResult[]): Map<string, ConversationResult[]> {
  const replies = items.filter(item => item.kind === 'reply')
  const groups = new Map<string, ConversationResult[]>()
  const append = (replyId: string | undefined, result: ConversationResult) => {
    const key = replyId ?? 'unassigned'
    groups.set(key, [...(groups.get(key) ?? []), result])
  }
  const strictRuns = new Set<string>()
  const owners = new Map<string, Set<string>>()
  for (const row of work.conversationFileDeliveries ?? []) {
    if (row.callId !== undefined) strictRuns.add(row.runId)
    for (const index of row.fileIndexes) {
      const id = `${work.id}-file-${index}`
      const runs = owners.get(id) ?? new Set<string>()
      runs.add(row.runId); owners.set(id, runs)
    }
  }
  const legacy = replies.filter(reply => !reply.runId || !strictRuns.has(reply.runId))
  const seen = new Set<string>()
  for (const file of work.deliverables ?? []) {
    const key = file.path.replace(/\\/g, '/') || file.id
    if (seen.has(key)) continue
    seen.add(key)
    const recorded = owners.get(file.id)
    if (recorded) {
      const visible = replies.filter(reply => reply.runId && recorded.has(reply.runId))
      if (!visible.length) append(undefined, { file })
      for (const reply of visible) append(reply.id, { file, runId: reply.runId })
      continue
    }
    const path = readableResultText(file.path || file.name)
    const name = readableResultText(file.name)
    const mentions = legacy.filter(reply => reply.messages.some(message => {
      const content = readableResultText(message.content)
      return content.includes(path) || content.includes(name)
    }))
    const owner = mentions.at(-1) ?? (strictRuns.size ? undefined : legacy.find(reply => reply.runId === work.lastRunId)
      ?? legacy.filter(reply => !reply.active).at(-1) ?? legacy.at(-1))
    append(owner?.id, { file })
  }
  for (const result of media) {
    const key = JSON.stringify(result.request)
    if (seen.has(key)) continue
    seen.add(key)
    const createdAt = result.createdAt
    const owner = result.runId ? replies.find(reply => reply.runId === result.runId)
      : createdAt !== undefined ? replies.filter(reply => reply.createdAt <= createdAt).at(-1)
        : replies.filter(reply => !reply.active).at(-1) ?? replies.at(-1)
    append(owner?.id, result)
  }
  return groups
}
