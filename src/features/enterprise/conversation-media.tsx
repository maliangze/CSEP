import { useEffect, useMemo, useRef, useState } from 'react'
import type { MediaAssetView, MediaTaskView } from '../../shared/media'
import { imageExtension, savedImageResults } from '../../shared/media-result-naming'
import type { VideoTaskView } from '../../shared/video-host'
import { savedConversationVideos, type ConversationResult } from './conversation-results'

export function groupSavedConversationImages(taskId: string, view: MediaTaskView): Map<string, MediaAssetView[]> {
  const byRun = new Map<string, MediaAssetView[]>()
  for (const { asset, runId } of savedImageResults(taskId, view).values()) {
    if (runId) byRun.set(runId, [...(byRun.get(runId) ?? []), asset])
  }
  return byRun
}

export function savedConversationImages(taskId: string, view: MediaTaskView): ConversationResult[] {
  const results: ConversationResult[] = []
  for (const { asset, name, runId } of savedImageResults(taskId, view).values()) {
    const format = imageExtension(asset.mime)
    results.push({ runId, file: { id: asset.localAssetId, name, format, path: '', note: '',
      sourceArtifact: { kind: 'image', artifactId: asset.localAssetId, sha256: '' } }, request: { taskId, assetId: asset.localAssetId } })
  }
  return results
}

export function useConversationMedia(taskId: string, scopeKey: string) {
  const [images, setImages] = useState<MediaTaskView | null>(null)
  const [videos, setVideos] = useState<VideoTaskView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const identity = useRef('')
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const nextIdentity = JSON.stringify([taskId, scopeKey])
    if (identity.current !== nextIdentity) { setImages(null); setVideos(null); identity.current = nextIdentity }
    setError(null)
    const refresh = async () => {
      const results = await Promise.allSettled([
        Promise.resolve().then(() => window.electronAPI.getTaskMedia(taskId)), Promise.resolve().then(() => window.electronAPI.getTaskVideo(taskId)),
      ])
      if (!active) return
      const [imageResult, videoResult] = results
      if (imageResult.status === 'fulfilled' && imageResult.value.success) setImages(imageResult.value.data ?? null)
      if (videoResult.status === 'fulfilled' && videoResult.value.success) setVideos(videoResult.value.data ?? null)
      setError(results.some(result => result.status === 'rejected' || !result.value.success) ? '部分媒体成果暂时无法读取' : null)
      timer = setTimeout(() => { void refresh() }, 3000)
    }
    void refresh()
    return () => { active = false; if (timer) clearTimeout(timer) }
  }, [taskId, scopeKey, attempt])
  const results = useMemo<ConversationResult[]>(() => {
    const imageResults = images ? savedConversationImages(taskId, images) : []
    return [...imageResults, ...(videos ? savedConversationVideos(taskId, videos) : [])]
  }, [taskId, images, videos])
  return { results, videos, error, retry: () => setAttempt(value => value + 1) }
}
