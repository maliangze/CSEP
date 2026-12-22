import { historicalImageName, imageResultName, orderedGenerations, videoResultName } from '../../src/shared/media-result-naming'
import type { LocalMediaJob, LocalMediaAsset, MediaStorePort } from './media'
import type { LocalVideoJob } from './video-media'
import type { TaskOwnerScope } from '../data/scope-path'

export function storedImageName(jobs: LocalMediaJob[], taskId: string, jobId: string | null, outputId: string | null): string | undefined {
  const ordered = orderedGenerations(taskId, jobs)
  const index = ordered.findIndex(job => job.jobId === jobId)
  const outputs = ordered[index]?.outputs
  const position = outputs?.findIndex(output => output.outputId === outputId)
  if (!outputs || position === undefined || position < 0) return
  return imageResultName(index, position, outputs.length, outputs[position].mime)
}

export async function savedImageName(store: MediaStorePort, scope: TaskOwnerScope, asset: LocalMediaAsset): Promise<string> {
  const jobs = await store.listJobs(scope, asset.taskId)
  const name = storedImageName(jobs, asset.taskId, asset.jobId, asset.outputId)
  if (name) return name
  const assets = await store.listAssets(scope, asset.taskId)
  return historicalImageName(asset, assets.filter(item => !jobs.some(job => job.jobId === item.jobId)))
}

export function storedVideoName(jobs: LocalVideoJob[], job: LocalVideoJob, outputId: string): string {
  const mode = job.executionMode ?? 'mock'
  const ordered = orderedGenerations(job.taskId, jobs.filter(item => (item.executionMode ?? 'mock') === mode))
  const index = ordered.findIndex(item => item.jobId === job.jobId)
  const outputs = job.receipt?.outputs ?? []
  const position = outputs.findIndex(output => output.outputId === outputId)
  if (index < 0 || position < 0) throw new Error('Video output is missing from the task.')
  return videoResultName(index, position, outputs.length, outputs[position].mimeType)
}
