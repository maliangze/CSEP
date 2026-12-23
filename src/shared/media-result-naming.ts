import type { ImageMime, MediaAssetView, MediaTaskView } from './media'
import { videoOutputExtension } from './video-media'

interface Generation {
  taskId: string
  jobId: string
  createdAt: number
}

/** Reserve the request number before filtering unfinished jobs or unsaved outputs. */
export function orderedGenerations<T extends Generation>(taskId: string, jobs: readonly T[]): T[] {
  const ordered = jobs.filter(job => job.taskId === taskId)
    .sort((a, b) => a.createdAt - b.createdAt || a.jobId.localeCompare(b.jobId))
  const unique = new Map<string, T>()
  for (const job of ordered) if (!unique.has(job.jobId)) unique.set(job.jobId, job)
  return [...unique.values()]
}

function resultNumber(jobIndex: number, outputIndex: number, count: number): string {
  return count > 1 ? `${jobIndex + 1}-${outputIndex + 1}` : String(jobIndex + 1)
}

export function videoResultName(jobIndex: number, outputIndex: number, count: number, mime: string): string {
  return `视频成果${resultNumber(jobIndex, outputIndex, count)}.${videoOutputExtension(mime)}`
}

export function imageExtension(mime: ImageMime): string {
  return mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png'
}

export function imageResultName(jobIndex: number, outputIndex: number, count: number, mime: ImageMime): string {
  return `图片成果${resultNumber(jobIndex, outputIndex, count)}.${imageExtension(mime)}`
}

export function historicalImageName(asset: MediaAssetView, assets: readonly MediaAssetView[]): string {
  const ids = new Set(assets.filter(item => item.taskId === asset.taskId && item.source === 'output').map(item => item.localAssetId))
  ids.add(asset.localAssetId)
  const index = [...ids].sort().indexOf(asset.localAssetId)
  return `图片成果历史${index + 1}.${imageExtension(asset.mime)}`
}

export function savedImageResults(taskId: string, view: MediaTaskView): Map<string, { asset: MediaAssetView; name: string; runId?: string }> {
  const jobs = orderedGenerations(taskId, view.jobs)
  const all = [...view.assets, ...jobs.flatMap(job => job.assets)]
  const outputs = new Map<string, MediaAssetView>()
  for (const asset of all) {
    if (asset.taskId === taskId && asset.source === 'output') outputs.set(asset.localAssetId, asset)
  }
  const results = new Map<string, { asset: MediaAssetView; name: string; runId?: string }>()
  jobs.forEach((job, jobIndex) => {
    const assets = [...outputs.values()].filter(asset => asset.jobId === job.jobId)
    const ids = job.outputIds ?? assets.map(asset => asset.outputId)
    for (const asset of assets) {
      const index = ids.indexOf(asset.outputId)
      if (asset.status !== 'SAVED' || index < 0) continue
      const name = imageResultName(jobIndex, index, ids.length, asset.mime)
      results.set(asset.localAssetId, { asset, name, runId: job.runId })
    }
  })
  const historical = [...outputs.values()].filter(asset => !jobs.some(job => job.jobId === asset.jobId))
  for (const asset of historical) {
    if (asset.status === 'SAVED') {
      results.set(asset.localAssetId, { asset, name: historicalImageName(asset, historical) })
    }
  }
  return results
}
