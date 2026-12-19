import { z } from 'zod'
import type { MediaOperation, MediaProfile } from './media'

export const MAX_MEDIA_REFERENCES = 32
export const MAX_REFERENCE_IMAGE_IMPORT_COUNT = 10
export const MAX_MEDIA_REFERENCE_BYTES = 100 * 1024 * 1024
export const MAX_REFERENCE_IMAGE_UPLOAD_BYTES = 16 * 1024 * 1024
export const mediaReferenceSupportSchema = z.object({
  maxCount: z.number().int().nonnegative().safe(),
  maxInputBytes: z.number().int().positive().safe(),
  mimeTypes: z.array(z.string().trim().min(1).max(128)).max(16),
}).strict()
export type MediaReferenceSupport = z.infer<typeof mediaReferenceSupportSchema>
export interface MediaReferenceInfo { localAssetId: string; mime: string; size: number; status: string }

export function imageReferenceSupport(profile: MediaProfile, negotiated: boolean, operation: MediaOperation): MediaReferenceSupport {
  const support = profile.adapter?.referenceSupport ?? { maxCount: profile.capabilities.referenceImage ? (negotiated ? 1 : 16) : 0,
    maxInputBytes: 5 * 1024 * 1024, mimeTypes: ['image/png', 'image/jpeg', 'image/webp'] }
  const operationLimit = profile.referenceRules?.find(rule => rule.operation === operation)?.maxInputBytes
  return { ...support, maxInputBytes: Math.min(support.maxInputBytes, operationLimit ?? Infinity, MAX_REFERENCE_IMAGE_UPLOAD_BYTES) }
}

export type MediaReferenceIssue = { reason: 'count' | 'size'; max: number }
  | { reason: 'duplicate' | 'unavailable' | 'format' | 'total-size' }

export function mediaReferenceIssue(assets: readonly MediaReferenceInfo[], support: MediaReferenceSupport): MediaReferenceIssue | null {
  const maxCount = Math.min(MAX_MEDIA_REFERENCES, support.maxCount)
  const maxInputBytes = Math.min(MAX_REFERENCE_IMAGE_UPLOAD_BYTES, support.maxInputBytes)
  if (assets.length > maxCount) return { reason: 'count', max: maxCount }
  if (new Set(assets.map(asset => asset.localAssetId)).size !== assets.length) return { reason: 'duplicate' }
  let total = 0
  for (const asset of assets) {
    if (asset.status !== 'SAVED') return { reason: 'unavailable' }
    if (!support.mimeTypes.includes(asset.mime)) return { reason: 'format' }
    if (!Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > maxInputBytes) return { reason: 'size', max: maxInputBytes }
    total += asset.size
  }
  return total > MAX_MEDIA_REFERENCE_BYTES ? { reason: 'total-size' } : null
}

export function mediaReferenceMessage(issue: MediaReferenceIssue): string | null {
  switch (issue?.reason) {
    case 'count': return !Number.isSafeInteger(issue.max) || issue.max < 0 || issue.max > MAX_MEDIA_REFERENCES ? null : issue.max === 0
      ? '当前模型不支持参考图，请移除参考图或更换模型。'
      : `当前模型最多支持 ${issue.max} 张参考图，请减少选择。`
    case 'duplicate': return '参考图不能重复，请移除重复图片。'
    case 'unavailable': return '参考图尚未保存或文件已缺失，请重新导入。'
    case 'format': return '当前模型不支持所选参考图的格式，请更换参考图。'
    case 'size': return Number.isSafeInteger(issue.max) && issue.max > 0 && issue.max <= MAX_REFERENCE_IMAGE_UPLOAD_BYTES
      ? `单张参考图不能超过 ${issue.max >= 1024 * 1024 ? `${Math.round(issue.max / 1024 / 1024 * 100) / 100} MiB` : `${issue.max} 字节`}。` : null
    case 'total-size': return `参考图总大小不能超过 ${MAX_MEDIA_REFERENCE_BYTES / 1024 / 1024} MiB，请缩小图片或减少选择。`
    default: return null
  }
}

export function mediaReferenceProblem(assets: readonly MediaReferenceInfo[], support: MediaReferenceSupport): string | null {
  const issue = mediaReferenceIssue(assets, support)
  return issue && mediaReferenceMessage(issue)
}
