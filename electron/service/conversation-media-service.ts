import { isDeepStrictEqual } from 'node:util'
import { redactText } from '../common/redact'
import { z } from 'zod'
import { videoToolGenerationInputSchema, videoToolJobInputSchema } from '../../src/shared/video-host'
import { MAX_VIDEO_REFERENCE_BYTES, videoReferenceMimeSchema, videoReferenceViewSchema } from '../../src/shared/video-references'
import { MAX_REFERENCE_IMAGE_UPLOAD_BYTES } from '../../src/shared/media-references'
import { videoAttachmentAssetId, type VideoReferencePort } from '../domain/video-references'
import { videoOutputExtension, videoOutputSchema, videoRuntimeSchema, type VideoOutput } from '../../src/shared/video-media'
import { videoLocalIdSchema, videoOutputAssetId } from '../domain/video-media'
import { mediaToolGenerationInputSchema, mediaUnconfirmedJobsSchema, type MediaReferenceSource } from '../../src/shared/media-host'
import type { ConversationMediaPort } from '../domain/conversation-media'
import type { ArrangementMediaAssetsPort } from '../domain/arrangement-media-runtime'
import type { MediaStorePort } from '../domain/media'
import type { MediaRunPort } from '../domain/media-tools'
import type { ResolvedAttachmentInput } from '../domain/attachment-input'
import type { VideoStore } from '../data/video-store'
import type { VideoReferenceStore } from '../data/video-reference-store'
import type { MediaStore } from '../data/media-store'
import { AppError } from '../errors/app-error'
import { requireScope, type ScopeSource } from './scope-guard'

export interface ConversationMediaServiceOptions {
  scope: ScopeSource
  images: Pick<MediaStorePort, 'getAsset'> & Pick<MediaStore, 'listAssets'> & Partial<Pick<MediaStore, 'importReference' | 'verifiedAssetPath' | 'listJobs'>>
  videos?: Pick<VideoStore, 'getAsset' | 'verifiedAssetPath'> & Partial<Pick<VideoStore, 'listAssets' | 'listJobs'>>
  videoReferences?: Pick<VideoReferenceStore, 'importBound'> & Pick<VideoReferencePort, 'bindAttachment'>
  assets: Pick<ArrangementMediaAssetsPort, 'attachmentReference' | 'reference'>
  media: Pick<MediaRunPort, 'waitForRun'>
  getTask(taskId: string): Promise<{ subscriptionId?: string | null } | null>
}

const videoHistorySchema = z.object({ jobs: z.array(z.object({ jobId: videoLocalIdSchema, taskId: videoLocalIdSchema,
  savedOutputIds: z.array(videoLocalIdSchema).max(4).optional(), outputs: z.array(videoOutputSchema).max(4),
  createdAt: z.number().nonnegative() })).optional() })

const localList = z.object({ files: z.array(z.object({ attachmentId: z.string(), runId: z.string().optional(),
  kind: z.enum(['image', 'video', 'audio']), createdAt: z.number().optional() }).passthrough()) }).passthrough()

type TimelineItem = { id: string; kind: 'image' | 'video' | 'audio'; createdAt: number; origin: 'uploaded' | 'generated' | 'processed' }

function mediaPositions(items: TimelineItem[]) {
  const counts = new Map<string, number>()
  const next = (key: string) => {
    const n = (counts.get(key) ?? 0) + 1
    counts.set(key, n)
    return n
  }
  // Stable sort preserves the user's order for attachments sent in one message.
  return new Map(items.sort((a, b) => a.createdAt - b.createdAt).map(({ id, kind, origin }, i) => {
    const originOrdinal = next(origin)
    return [id, { origin, ordinal: i + 1, kindOrdinal: next(kind), originOrdinal, originKindOrdinal: next(`${origin}:${kind}`),
      ...(origin === 'generated' && { generatedOrdinal: originOrdinal }) }] as const
  }))
}

function excerpt(text: string) {
  return redactText(text).replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/(?:https?:\/\/|[a-z]:[\\/]|\\\\|\/)[^\s，。；]+/giu, '[位置]').trim().slice(0, 180)
}

// Rank before applying the per-turn verifier budget. Text overlap never authorizes a selection.
function searchTerms(text: string) {
  const terms = new Set<string>()
  for (const word of text.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9_-]+/gu) ?? []) {
    if (/^[a-z0-9_-]/.test(word)) terms.add(word)
    else for (let i = 1; i < word.length; i++) terms.add(word.slice(i - 1, i + 1))
  }
  return terms
}

// Recall hints only: the conversation decides whether an ordinal refers to a batch or the whole task.
function requestedPositions(prompt: string) {
  const positions = new Set<number>()
  const digits = '零一二三四五六七八九'
  for (const match of prompt.normalize('NFKC').matchAll(/第\s*(\d+|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九])(?![零一二三四五六七八九十百千万])/gu)) {
    const value = match[1]!
    const [tens, units] = value.split('十')
    const position = Number(value) || (units === undefined ? digits.indexOf(value)
      : 10 * digits.indexOf(tens || '一') + digits.indexOf(units || '零'))
    if (position > 0) positions.add(position)
  }
  return positions
}

/** Reference conversion is local; authorization, uploads and billing stay host-owned. */
export class ConversationMediaService implements ConversationMediaPort {
  constructor(private readonly options: ConversationMediaServiceOptions) {}

  async prepareRun(input: Parameters<ConversationMediaPort['prepareRun']>[0]): ReturnType<ConversationMediaPort['prepareRun']> {
    const scope = structuredClone(requireScope(this.options.scope))
    const validate = () => {
      input.signal.throwIfAborted()
      if (!isDeepStrictEqual(scope, requireScope(this.options.scope))) throw new AppError('AUTH_REQUIRED')
    }
    validate()
    const task = await this.options.getTask(input.taskId)
    validate()
    if (!task) throw new AppError('NOT_FOUND')
    const check = async () => {
      validate()
      const current = await this.options.getTask(input.taskId)
      validate()
      if (!current || current.subscriptionId !== task.subscriptionId) throw new AppError('AUTH_REQUIRED')
    }
    const sources = new Map<string, MediaReferenceSource>()
    const addAttachment = async (attachment: (typeof input.attachments)[number], signal: AbortSignal) => {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(attachment.mediaType) || attachment.byteLength > MAX_REFERENCE_IMAGE_UPLOAD_BYTES) return
      await check()
      if (!this.options.assets.attachmentReference) throw new AppError('SERVICE_UNAVAILABLE')
      const reference = await this.options.assets.attachmentReference(scope, input.taskId, attachment, signal, validate)
      signal.throwIfAborted()
      await check()
      sources.set(attachment.attachmentId, { localAssetId: reference.artifactId, source: 'attachment', attachmentId: attachment.attachmentId,
        displayName: attachment.displayName })
    }
    if (input.media || input.video) for (const attachment of input.attachments) await addAttachment(attachment, input.signal)
    const discovered = new Set(input.attachments.map(attachment => attachment.attachmentId))
    const discoverAttachments = async (signal: AbortSignal) => {
      for (const attachment of input.historicalAttachments ?? []) {
        if (discovered.has(attachment.attachmentId)) continue
        try { await addAttachment(attachment, signal) }
        catch (error) {
          signal.throwIfAborted()
          await check()
          if (error instanceof AppError) throw error
          // An old missing or damaged snapshot must not hide other usable references.
          continue
        }
        discovered.add(attachment.attachmentId)
      }
    }
    const generated = new Map<string, MediaReferenceSource>()
    const originals = new Map([...(input.historicalAttachments ?? []), ...input.attachments].map(item => [item.attachmentId, item]))
    const subscriptionId = input.subscriptionId ?? task.subscriptionId
    const videoScope = subscriptionId ? { ...scope, subscriptionId } : undefined
    const reference = async (id: string, signal: AbortSignal): Promise<string> => {
      signal.throwIfAborted()
      await check()
      if (id.startsWith('path_') || (id.startsWith('local_') && input.localMedia)) {
        const local = await input.localMedia?.resolveInput(id, signal)
        if (!local?.readPath || !this.options.images.importReference) throw new AppError('NOT_FOUND')
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(local.mediaType) || local.byteLength > MAX_REFERENCE_IMAGE_UPLOAD_BYTES) throw new AppError('INVALID_ARGUMENT')
        const converted = await this.options.images.importReference(scope, input.taskId, local.readPath, signal, validate)
        await check()
        if (converted.sha256 !== local.sha256) throw new AppError('INVALID_STATE')
        return converted.localAssetId
      }
      const asset = await this.options.images.getAsset(scope, input.taskId, id)
      signal.throwIfAborted()
      await check()
      if (!asset || asset.status !== 'SAVED') throw new AppError('NOT_FOUND')
      if (asset.source === 'reference') return asset.localAssetId
      const converted = await this.options.assets.reference(scope, input.taskId, id, signal, validate)
      signal.throwIfAborted()
      await check()
      generated.set(id, { localAssetId: converted.artifactId, source: 'generated', sourceArtifactId: id,
        ...(asset.jobId ? { jobId: asset.jobId } : {}), ...(asset.outputId ? { outputId: asset.outputId } : {}) })
      return converted.artifactId
    }
    const discoverGenerated = async (signal: AbortSignal) => {
      await discoverAttachments(signal)
      // Capability discovery can still use saved outputs when another image failed or remains unconfirmed.
      await this.options.media.waitForRun(input.taskId, input.runId, { allowIncomplete: true, signal })
      signal.throwIfAborted()
      await check()
      const assets = await this.options.images.listAssets(scope, input.taskId)
      signal.throwIfAborted()
      await check()
      for (const asset of assets) {
        if (asset.source === 'output' && asset.status === 'SAVED' && !generated.has(asset.localAssetId)) {
          await reference(asset.localAssetId, signal)
        }
      }
    }
    const media = input.media
    const video = input.video
    const videoAttachments = new Map<string, (typeof input.attachments)[number]>()
    if (video && this.options.videoReferences && videoScope) {
      for (const attachment of [...input.attachments, ...(input.historicalAttachments ?? [])]) {
        if (!videoReferenceMimeSchema.safeParse(attachment.mediaType).success ||
          attachment.byteLength <= 0 || attachment.byteLength > MAX_VIDEO_REFERENCE_BYTES) continue
        const id = videoAttachmentAssetId(attachment)
        if (!videoAttachments.has(id)) videoAttachments.set(id, attachment)
      }
    }
    const store = this.options.videos
    const videoOutputInput = (jobId: string, output: VideoOutput): ResolvedAttachmentInput | undefined => {
      const extension = videoOutputExtension(output.mimeType)
      if (extension !== 'mp4' && extension !== 'webm') return
      const id = videoOutputAssetId(jobId, output.outputId)
      return { attachmentId: id, sha256: output.sha256.toLowerCase(), displayName: `生成片段-${id.slice(-8)}.${extension}`,
        mediaType: output.mimeType, byteLength: output.byteLength, extractionStatus: 'not-required' }
    }
    const readVideoOutput = async (jobId: string, outputId: string, signal: AbortSignal): Promise<ResolvedAttachmentInput | undefined> => {
      if (!videoScope || !store) return undefined
      signal.throwIfAborted(); await check()
      const asset = await store.getAsset(videoScope, input.taskId, jobId, outputId)
      const output = asset?.status === 'SAVED' && videoOutputInput(jobId, asset.output)
      if (!output) return undefined
      const readPath = await store.verifiedAssetPath(videoScope, input.taskId, jobId, outputId)
      signal.throwIfAborted(); await check()
      return { ...output, readPath }
    }
    const local = input.localMedia
    const currentAttachmentNumbers = new Map<string, number>()
    input.attachments.forEach(({ attachmentId }, i) => {
      if (!currentAttachmentNumbers.has(attachmentId)) currentAttachmentNumbers.set(attachmentId, i + 1)
    })
    const messageInfo = (runId?: string) => {
      const message = runId && input.userMessages?.get(runId)
      return message ? { messageId: message.id, userRequest: excerpt(message.content) } : {}
    }
    const index = new Map<string, { createdAt: number; durationSeconds?: number; creativeBrief?: string;
      operation?: string; userRequest?: string; messageId?: string; sourceIds?: string[] }>()
    let truncated = false
    const uploads = new Map<string, number>()
    for (const message of input.userMessages?.values() ?? []) {
      for (const ref of message.attachmentRefs ?? []) {
        if (!uploads.has(ref.attachmentId) && message.createdAt !== undefined) uploads.set(ref.attachmentId, message.createdAt)
      }
    }
    for (const id of originals.keys()) if (!uploads.has(id)) uploads.set(id, 0)
    let generatedItems: TimelineItem[] = []
    const numberFiles = (files: z.infer<typeof localList>['files']) => {
      const listed = new Map(files.map(file => [file.attachmentId, file]))
      const items: TimelineItem[] = []
      for (const [id, createdAt] of uploads) {
        const file = listed.get(id)
        if (file && originals.has(id)) items.push({ id, createdAt, kind: file.kind, origin: 'uploaded' })
      }
      for (const file of files) {
        if (file.createdAt !== undefined && file.attachmentId.startsWith('local_')) {
          items.push({ id: file.attachmentId, kind: file.kind, createdAt: file.createdAt, origin: 'processed' })
        }
      }
      return mediaPositions([...items, ...generatedItems])
    }
    const discoverLocalOutputs = async (files: z.infer<typeof localList>['files']) => {
      if (!local) return
      await check()
      const { images } = this.options
      const imagePath = images.verifiedAssetPath?.bind(images)
      const listVideos = store?.listAssets?.bind(store)
      const [imageAssets, videoAssets, imageJobs, videoJobs] = await Promise.all([
        imagePath ? images.listAssets(scope, input.taskId, { recoverableOutputs: true }) : [],
        videoScope && listVideos ? listVideos(videoScope, input.taskId) : [],
        imagePath ? images.listJobs?.(scope, input.taskId) ?? [] : [],
        videoScope && listVideos ? store?.listJobs?.(videoScope, input.taskId) ?? [] : [],
      ])
      await check()
      const byImage = new Map(imageJobs.filter(job => job.taskId === input.taskId && job.subscriptionId === subscriptionId).map(job => [job.jobId, job]))
      const byVideo = new Map(videoJobs.filter(job => job.taskId === input.taskId && isDeepStrictEqual(job.scope, videoScope)).map(job => [job.jobId, job]))
      const query = searchTerms(input.prompt?.slice(0, 4096) ?? '')
      const requested = requestedPositions(input.prompt ?? '')
      // Keep missing manifests in the sequence so unavailable outputs never shift later numbers.
      const generatedItem = (asset: { localAssetId: string; createdAt: number }, kind: TimelineItem['kind']): TimelineItem =>
        ({ id: asset.localAssetId, createdAt: asset.createdAt, origin: 'generated', kind })
      generatedItems = [
        ...imageAssets.filter(asset => asset.source === 'output').map(asset => generatedItem(asset, 'image')),
        ...videoAssets.map(asset => generatedItem(asset, 'video')),
      ].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      const positions = numberFiles(files)
      const candidates = <T extends { createdAt: number }>(assets: T[], describe: (asset: T) => string) => {
        if (assets.length > 16) truncated = true
        return assets.map(asset => {
          const id = describe(asset), info = index.get(id)!
          const terms = searchTerms(`${id} ${info.userRequest ?? ''} ${info.creativeBrief ?? ''}`)
          const score = [...terms].filter(term => query.has(term)).length
          const position = positions.get(id)!
          const pinned = requested.has(position.ordinal) || requested.has(position.kindOrdinal) ||
            requested.has(position.originOrdinal) || requested.has(position.originKindOrdinal)
          return { asset, pinned, score: query.has(id.toLowerCase()) ? Infinity : score }
        }).sort((a, b) => b.score - a.score || b.asset.createdAt - a.asset.createdAt)
          .filter((item, i) => i < 16 || item.pinned).map(item => item.asset)
      }
      const originalIds = new Map(imageAssets.map(asset => [asset.localAssetId, asset.derivedFrom?.localAssetId ?? asset.localAssetId]))
      for (const asset of candidates(imageAssets.filter(item => item.source === 'output' && item.status === 'SAVED'), item => {
        const job = item.jobId && byImage.get(item.jobId)
        index.set(item.localAssetId, { createdAt: item.createdAt, ...(job && { ...messageInfo(job.runId),
          creativeBrief: excerpt(job.input.creativeBrief), operation: job.input.operation,
          sourceIds: job.input.localAssetIds.map(id => originalIds.get(id) ?? id) }) })
        return item.localAssetId
      })) {
        const source: ResolvedAttachmentInput = { attachmentId: asset.localAssetId, sha256: asset.sha256,
          displayName: `生成图片-${asset.localAssetId.slice(-8)}.${asset.mime.split('/')[1]}`,
          mediaType: asset.mime, byteLength: asset.size, extractionStatus: 'not-required' }
        local.addSavedInput(source, async signal => {
          signal.throwIfAborted(); await check()
          const readPath = await imagePath!(scope, input.taskId, asset.localAssetId)
          signal.throwIfAborted(); await check()
          return { ...source, readPath }
        })
      }
      for (const asset of candidates(videoAssets.filter(item => item.status === 'SAVED'), item => {
        const job = byVideo.get(item.jobId)
        index.set(item.localAssetId, { createdAt: item.createdAt, durationSeconds: item.output.durationSeconds,
          ...(job && { ...messageInfo(job.runId), creativeBrief: excerpt(job.request.creativeBrief), operation: job.request.operation,
            sourceIds: job.localReferenceIds?.map(id => originalIds.get(id) ?? id) }) })
        return item.localAssetId
      })) {
        const source = videoOutputInput(asset.jobId, asset.output)
        if (source) local.addSavedInput(source, signal => readVideoOutput(asset.jobId, asset.output.outputId, signal))
      }
    }
    const savedVideos = (view: unknown) => {
      if (!videoScope || !store || !video?.names.includes('video_from_video')) return []
      // The host's task-scoped snapshot already verified which outputs still exist.
      return (videoHistorySchema.parse(view).jobs ?? []).filter(job => job.taskId === input.taskId)
        .sort((a, b) => b.createdAt - a.createdAt).flatMap(job => job.outputs.flatMap(output => {
          if (!job.savedOutputIds?.includes(output.outputId) || !videoReferenceMimeSchema.safeParse(output.mimeType).success ||
            output.byteLength > MAX_VIDEO_REFERENCE_BYTES) return []
          const source = videoOutputInput(job.jobId, output)
          return source ? [{ source, jobId: job.jobId, outputId: output.outputId }] : []
        }))
    }
    const bindVideoSources = async (raw: unknown, signal: AbortSignal) => {
      const parsed = videoToolGenerationInputSchema.parse(raw)
      if (parsed.protocolVersion !== 3 || parsed.localAssetIds.length || !parsed.localVideoAssetIds?.length ||
        (parsed.operation !== undefined && parsed.operation !== 'video-to-video')) throw new AppError('INVALID_ARGUMENT')
      const ids = parsed.localVideoAssetIds ?? []
      if (videoScope && this.options.videoReferences) {
        for (const id of ids) {
          const attachment = videoAttachments.get(id)
          if (!attachment) continue
          await check()
          await this.options.videoReferences.bindAttachment(videoScope, input.taskId, attachment, signal, validate)
        }
      }
      if (!ids.some(id => !id.startsWith('vref_'))) return parsed
      if (!videoScope || !this.options.videoReferences || !video?.names.includes('video_get_job')) throw new AppError('SERVICE_UNAVAILABLE')
      const snapshot = await video.execute('video_get_job', {}, signal)
      await check()
      const view = z.object({ runtime: videoRuntimeSchema }).parse(snapshot)
      const profiles = view.runtime.profiles.filter(item => item.operations.includes('video-to-video') && item.videoReferenceSupport)
      const profile = parsed.profileId ? profiles.find(item => item.profileId === parsed.profileId)
        : profiles.find(item => item.profileId === view.runtime.defaultProfileId) ?? profiles[0]
      const support = profile?.videoReferenceSupport
      if (!profile || !support) throw new AppError('PERMISSION_DENIED')
      if (ids.length > support.maxCount) throw new AppError('INVALID_ARGUMENT')
      const supported = (item: ResolvedAttachmentInput) => support.mimeTypes.some(mime => mime === item.mediaType) && item.byteLength <= support.maxInputBytes
      const history = ids.some(id => id.startsWith('vout_')) ? savedVideos(snapshot) : []
      const sources: Array<{ path: string; name: string; sha256: string }> = []
      for (const id of ids) {
        if (id.startsWith('vref_')) continue
        const original = originals.get(id)
        let item = await input.localMedia?.resolveInput(id, signal) ?? (original && await input.resolveAttachment?.(original))
        const saved = !item && history.find(asset => asset.source.attachmentId === id)
        if (saved && store) item = { ...saved.source, readPath: await store.verifiedAssetPath(videoScope, input.taskId, saved.jobId, saved.outputId) }
        await check()
        if (!item?.readPath || !supported(item)) {
          throw new AppError('INVALID_ARGUMENT', { message: '参考视频不可用或不符合当前模型的格式、大小限制。' })
        }
        sources.push({ path: item.readPath, name: item.displayName, sha256: item.sha256 })
      }
      const imported = await this.options.videoReferences.importBound(videoScope, input.taskId, sources, support, signal, validate)
      await check()
      let ordinal = 0
      return { ...parsed, profileId: profile.profileId, localVideoAssetIds: ids.map(id => id.startsWith('vref_') ? id : imported[ordinal++]!.localAssetId) }
    }
    const registerVideoOutputs = async (result: unknown, signal: AbortSignal): Promise<unknown> => {
      const local = input.localMedia
      if (!local || !videoScope || !store) return result
      const job = z.object({ jobId: z.string(), taskId: z.string(), savedOutputIds: z.array(z.string()).max(4) }).passthrough().safeParse(result)
      if (!job.success || job.data.taskId !== input.taskId) return result
      const { jobId, savedOutputIds } = job.data
      const chainAssetIds: string[] = []
      for (const outputId of savedOutputIds) {
        const read = (bounded: AbortSignal) => readVideoOutput(jobId, outputId, bounded)
        const saved = await read(signal)
        if (saved) { local.addSavedInput(saved, read); chainAssetIds.push(saved.attachmentId) }
      }
      if (chainAssetIds.length) localDiscovery = undefined
      return { ...job.data, chainAssetIds }
    }
    let localDiscovery: Promise<void> | undefined
    return {
      localMedia: local && { ...local, execute: async (raw, signal, onProgress) => {
        signal?.throwIfAborted()
        if (typeof raw === 'object' && raw !== null && 'operation' in raw && raw.operation === 'list') {
          localDiscovery ??= local.execute(raw, signal, onProgress).then(result => discoverLocalOutputs(localList.parse(result).files))
            .catch(error => { localDiscovery = undefined; throw error })
          await localDiscovery
          const result = localList.parse(await local.execute(raw, signal, onProgress))
          await check()
          const positions = numberFiles(result.files)
          return { ...result, ...(truncated && { truncated: true }), files: result.files.map(({ runId, ...file }) => ({
            ...file, ...messageInfo(runId), ...index.get(file.attachmentId), ...positions.get(file.attachmentId),
            currentAttachmentNumber: currentAttachmentNumbers.get(file.attachmentId),
          })) }
        }
        return local.execute(raw, signal, onProgress)
      } },
      media: media ? { names: media.names, execute: async (name, raw, parent) => {
        const signal = parent ? AbortSignal.any([input.signal, parent]) : input.signal
        signal.throwIfAborted()
        await check()
        if (!media.names.includes(name)) throw new AppError('PERMISSION_DENIED')
        if (name === 'media_generate_image') {
          const parsed = mediaToolGenerationInputSchema.parse(raw)
          const selected = parsed.localAssetIds ?? []
          const operation = parsed.operation ?? (selected.length ? 'edit' : 'generate')
          if (operation === 'edit' && selected.length === 0) throw new AppError('INVALID_ARGUMENT', {
            message: '图生图请通过 localAssetIds 明确选择参考图片并保留顺序；候选来源不明确时先询问用户。',
          })
          if (operation === 'generate' && selected.length) throw new AppError('INVALID_ARGUMENT', {
            message: '使用参考图修改图片请指定 operation=edit；文生图不应传入参考图。',
          })
          const ids: string[] = []
          for (const id of selected) ids.push(await reference(id, signal))
          await check()
          const result = await media.execute(name, { ...parsed, operation, localAssetIds: ids }, signal)
          localDiscovery = undefined
          signal.throwIfAborted()
          await check()
          return result
        }
        if (name === 'media_get_capabilities') {
          await discoverGenerated(signal)
          localDiscovery = undefined
        }
        const result = await media.execute(name, raw, signal)
        signal.throwIfAborted()
        await check()
        if (name !== 'media_get_capabilities') return result
        const view = z.object({ capabilities: z.unknown(), referenceAssets: z.array(z.object({ localAssetId: z.string() }).passthrough()),
          unconfirmedJobs: mediaUnconfirmedJobsSchema.optional() }).parse(result)
        const mappedSources = [...sources.values(), ...generated.values()]
        const ids = new Set([...view.referenceAssets.map(asset => asset.localAssetId), ...mappedSources.map(source => source.localAssetId)])
        const referenceAssets = []
        for (const id of ids) {
          const asset = await this.options.images.getAsset(scope, input.taskId, id)
          signal.throwIfAborted()
          await check()
          if (asset?.source !== 'reference' || asset.status !== 'SAVED') continue
          referenceAssets.push({ localAssetId: asset.localAssetId, taskId: asset.taskId, jobId: asset.jobId, outputId: asset.outputId,
            source: asset.source, mime: asset.mime, size: asset.size, width: asset.width, height: asset.height, status: asset.status })
        }
        const available = new Set(referenceAssets.map(asset => asset.localAssetId))
        return { ...view, referenceAssets, referenceSources: mappedSources.filter(source => available.has(source.localAssetId)) }
      } } : undefined,
      video: video ? { names: video.names, execute: async (name, raw, parent) => {
        const signal = parent ? AbortSignal.any([input.signal, parent]) : input.signal
        signal.throwIfAborted()
        await check()
        if (!video.names.includes(name)) throw new AppError('PERMISSION_DENIED')
        let args = raw
        const query = name === 'video_get_job' ? videoToolJobInputSchema.parse(raw) : undefined
        if (query && !query.jobId) {
          await discoverGenerated(signal)
        } else if (name === 'video_from_image') {
          const parsed = videoToolGenerationInputSchema.parse(raw)
          const ids: string[] = []
          for (const id of parsed.localAssetIds) ids.push(await reference(id, signal))
          args = { ...parsed, localAssetIds: ids }
        } else if (name === 'video_from_video') args = await bindVideoSources(raw, signal)
        signal.throwIfAborted()
        await check()
        const result = await video.execute(name, args, signal)
        signal.throwIfAborted()
        await check()
        if (!query || query.jobId) return registerVideoOutputs(result, signal)
        const view = z.object({ referenceAssets: z.array(z.object({ localAssetId: z.string(), status: z.string() }).passthrough()).optional(),
          referenceVideos: z.array(videoReferenceViewSchema).optional() }).passthrough().parse(result)
        const available = new Set(view.referenceAssets?.filter(asset => asset.status === 'SAVED').map(asset => asset.localAssetId))
        const referenceVideos: Array<{ localAssetId: string; taskId: string; name: string; mime: string; size: number; status: string;
          sourceJobId?: string; sourceOutputId?: string }> = [...videoAttachments].map(([localAssetId, attachment]) => ({
          localAssetId, taskId: input.taskId, name: attachment.displayName.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 256) || 'video',
          mime: attachment.mediaType, size: attachment.byteLength, status: 'SAVED',
        }))
        for (const { source, jobId, outputId } of savedVideos(result)) {
          referenceVideos.push({ localAssetId: source.attachmentId, taskId: input.taskId, name: source.displayName,
            mime: source.mediaType, size: source.byteLength, status: 'SAVED', sourceJobId: jobId, sourceOutputId: outputId })
        }
        return { ...view, referenceSources: [...sources.values(), ...generated.values()].filter(source => available.has(source.localAssetId)),
          referenceVideos: [...referenceVideos, ...(view.referenceVideos ?? []).filter(asset => !videoAttachments.has(asset.localAssetId))].slice(0, 100) }
      } } : undefined,
    }
  }
}
