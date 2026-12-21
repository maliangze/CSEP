import { constants, openAsBlob } from 'node:fs'
import { lstat, open, rm } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { z } from 'zod'
import { MAX_VIDEO_REFERENCES, MAX_VIDEO_REFERENCE_BYTES, videoReferenceMimeSchema, videoReferenceViewSchema, uploadedVideoReferenceSchema, videoReferenceIssue, type UploadedVideoReference, type VideoReferenceSupport } from '../../src/shared/video-references'
import { videoAttachmentAssetId, type LocalVideoReference, type VideoAttachment, type VideoReferencePort } from '../domain/video-references'
import { attachmentRefSchema } from '../../src/shared/attachment-contracts'
import { videoLocalIdSchema, videoScopeSchema, type VideoScope } from '../domain/video-media'
import { AppError } from '../errors/app-error'
import { VideoFiles } from './video-files'
import { ScopePath } from './scope-path'
import { AttachmentPool } from './attachment-pool'
import { WriteChain } from './write-chain'

const manifestSchema = videoReferenceViewSchema.omit({ uploadStatus: true, uploadProgress: true, uploadError: true, uploadProfileId: true, uploadConfigVersion: true, uploadExpiresAt: true }).extend({
  sha256: z.string().regex(/^[a-f0-9]{64}$/), uploaded: uploadedVideoReferenceSchema.optional(),
  createdAt: z.number().int().nonnegative().optional(),
  uploadSubscriptionId: z.string().min(1).max(256).optional(),
}).strict()
const writes = new WriteChain()

function referenceSourceError(cause: unknown): never {
  if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') {
    throw new AppError('NOT_FOUND', { cause, feedback: { reason: 'video-reference-source-missing' } })
  }
  throw cause
}

/** Originals are task/member owned; SEP upload credentials remain subscription bound. */
export class VideoReferenceStore implements VideoReferencePort {
  private readonly files: VideoFiles
  private readonly paths: ScopePath
  constructor(root: string, private readonly pool?: AttachmentPool) { this.files = new VideoFiles(root); this.paths = new ScopePath(this.files.root) }
  private directory(scope: VideoScope, taskId: string): string {
    videoScopeSchema.parse(scope); videoLocalIdSchema.parse(taskId)
    return join(this.paths.ownerRoot(scope), 'video-references', 'v1', taskId)
  }
  private path(scope: VideoScope, taskId: string, id: string, extension: string): string {
    videoReferenceViewSchema.shape.localAssetId.parse(id)
    return join(this.directory(scope, taskId), `${id}.${extension}`)
  }
  private async get(scope: VideoScope, taskId: string, id: string): Promise<LocalVideoReference> {
    const asset = await this.files.json(this.path(scope, taskId, id, 'json'), manifestSchema)
    if (!asset || asset.localAssetId !== id || asset.taskId !== taskId) throw new AppError('NOT_FOUND')
    const { uploadSubscriptionId, ...local } = asset
    return { ...local, ...(uploadSubscriptionId !== scope.subscriptionId ? { uploaded: undefined } : {}) }
  }
  async list(scope: VideoScope, taskId: string): Promise<LocalVideoReference[]> {
    const assets: LocalVideoReference[] = []
    for (const name of await this.files.names(this.directory(scope, taskId))) {
      if (!/^vref_[a-f0-9]{32}\.json$/.test(name)) continue
      const asset = await this.get(scope, taskId, name.slice(0, -5))
      assets.push({ ...asset, status: await this.files.exists(this.path(scope, taskId, asset.localAssetId, 'video')) ? 'SAVED' : 'MISSING' })
    }
    return assets.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.localAssetId.localeCompare(b.localAssetId))
  }
  async import(scope: VideoScope, taskId: string, paths: readonly string[], support: VideoReferenceSupport, signal: AbortSignal, validate: () => void): Promise<LocalVideoReference[]> {
    return this.importSources(scope, taskId, paths.map(path => ({ path, name: basename(path) })), support, signal, validate)
  }
  /** Task-owned snapshots may use extensionless storage paths; verify their original digest before publishing. */
  async importBound(scope: VideoScope, taskId: string, sources: readonly { path: string; name: string; sha256: string }[], support: VideoReferenceSupport, signal: AbortSignal, validate: () => void) {
    return this.importSources(scope, taskId, sources, support, signal, validate)
  }
  private async importSources(scope: VideoScope, taskId: string, sources: readonly { path: string; name: string; sha256?: string }[],
    support: VideoReferenceSupport, signal: AbortSignal, validate: () => void): Promise<LocalVideoReference[]> {
    const max = Math.min(MAX_VIDEO_REFERENCES, support.maxCount)
    if (!sources.length || sources.length > max) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'video-reference-count', min: sources.length ? 0 : Math.min(1, max), max } })
    const known = await this.list(scope, taskId)
    const assets: LocalVideoReference[] = []
    for (const source of sources) {
      const asset = await this.importFile(scope, taskId, resolve(source.path), source.name, support, signal, validate, undefined, source.sha256, known)
      if (!known.some(item => item.localAssetId === asset.localAssetId)) known.push(asset)
      assets.push(asset)
    }
    return assets
  }

  async bindAttachment(scope: VideoScope, taskId: string, attachment: VideoAttachment, signal: AbortSignal, validate: () => void): Promise<LocalVideoReference> {
    const { attachmentId, sha256 } = attachmentRefSchema.parse({ attachmentId: attachment.attachmentId, sha256: attachment.sha256 })
    const mime = videoReferenceMimeSchema.parse(attachment.mediaType)
    const id = videoAttachmentAssetId(attachment)
    return writes.run(this.directory(scope, taskId), async () => {
      signal.throwIfAborted(); validate()
      const legacy = this.paths.attachmentTaskBlob(scope, taskId, attachmentId)
      const path = await (this.pool ?? new AttachmentPool(this.paths)).resolve(scope, { task: taskId }, { attachmentId, sha256 }, legacy)
      await (path === legacy ? this.files : new VideoFiles(dirname(path))).assertPath(path)
      signal.throwIfAborted(); validate()
      const existing = await this.files.json(this.path(scope, taskId, id, 'json'), manifestSchema)
      if (existing) {
        if (existing.sha256 !== sha256 || existing.mime !== mime || existing.size !== attachment.byteLength || existing.taskId !== taskId || existing.localAssetId !== id) throw new AppError('INVALID_STATE')
        if (await this.files.exists(this.path(scope, taskId, id, 'video'))) return existing
      } else if ((await this.files.names(this.directory(scope, taskId))).filter(name => /^vref_[a-f0-9]{32}\.json$/.test(name)).length >= 100) {
        throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'video-reference-task-limit' } })
      }
      return this.importFile(scope, taskId, path, attachment.displayName,
        { maxCount: 1, maxInputBytes: MAX_VIDEO_REFERENCE_BYTES, mimeTypes: [mime] }, signal, validate, { id, sha256, byteLength: attachment.byteLength })
    })
  }

  private async importFile(scope: VideoScope, taskId: string, path: string, name: string, support: VideoReferenceSupport,
    signal: AbortSignal, validate: () => void, binding?: { id: string; sha256: string; byteLength: number },
    sourceSha256?: string, known?: readonly LocalVideoReference[]): Promise<LocalVideoReference> {
      signal.throwIfAborted(); validate()
      const stat = await lstat(path).catch(referenceSourceError)
      if (binding && stat.size !== binding.byteLength) throw new AppError('INVALID_STATE', { feedback: { reason: 'video-reference-source-changed' } })
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'video-reference-not-regular' } })
      if (stat.size <= 0) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'video-reference-empty' } })
      if (stat.size > support.maxInputBytes) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'video-reference-size', limit: support.maxInputBytes } })
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(referenceSourceError)
      const id = binding?.id ?? `vref_${randomUUID().replace(/-/g, '')}`
      const part = this.path(scope, taskId, id, 'part'), target = this.path(scope, taskId, id, 'video')
      try {
        const actual = await handle.stat()
        if (actual.dev !== stat.dev || actual.ino !== stat.ino || actual.size !== stat.size || !actual.isFile() || actual.nlink !== 1) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'video-reference-source-changed' } })
        const header = Buffer.alloc(32)
        const { bytesRead } = await handle.read(header, 0, header.length, 0)
        const extension = extname(name).toLowerCase()
        const quicktime = header.toString('ascii', 8, 12) === 'qt  '
        const mime = quicktime ? 'video/quicktime' : 'video/mp4'
        if (bytesRead < 16 || header.toString('ascii', 4, 8) !== 'ftyp' || !/^(qt {2}|isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV)$/.test(header.toString('ascii', 8, 12)) || !['.mp4', '.mov'].includes(extension)
          || (extension === '.mov') !== quicktime) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'video-reference-invalid-file' } })
        async function* chunks() {
          const buffer = Buffer.alloc(64 * 1024)
          let offset = 0
          for (;;) {
            signal.throwIfAborted(); validate()
            const read = await handle.read(buffer, 0, buffer.length, offset)
            if (!read.bytesRead) return
            offset += read.bytesRead
            if (offset > stat.size) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'video-reference-source-changed' } })
            yield buffer.subarray(0, read.bytesRead)
          }
        }
        const hash = createHash('sha256')
        if (!binding) for await (const chunk of chunks()) hash.update(chunk)
        const sha256 = binding?.sha256 ?? hash.digest('hex')
        if (sourceSha256 && sourceSha256 !== sha256) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'video-reference-source-changed' } })
        const asset: LocalVideoReference = { localAssetId: id, taskId, name: basename(name).replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 256) || 'video', mime, size: stat.size, status: 'SAVED', sha256, createdAt: Date.now() }
        const issue = videoReferenceIssue([asset], support)
        if (issue) throw new AppError('INVALID_ARGUMENT', { feedback: issue })
        const prior = sourceSha256 && known?.find(ref => ref.sha256 === sha256 && ref.mime === mime && ref.size === stat.size && ref.status === 'SAVED')
        if (prior) return prior
        if (known && known.length >= 100) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'video-reference-task-limit' } })
        await this.files.stream(part, chunks(), { byteLength: stat.size, sha256 }, signal)
        signal.throwIfAborted(); validate()
        await this.files.publish(part, target)
        await this.files.writeJson(this.path(scope, taskId, id, 'json'), asset)
        return asset
      } finally { await handle.close(); await rm(part, { force: true }) }
  }
  async open(scope: VideoScope, taskId: string, id: string) {
    const asset = await this.get(scope, taskId, id)
    const path = this.path(scope, taskId, id, 'video')
    await this.files.verify(path, { byteLength: asset.size, sha256: asset.sha256, mimeType: asset.mime })
    return { asset, file: await openAsBlob(path, { type: asset.mime }) }
  }
  async saveUpload(scope: VideoScope, taskId: string, id: string, uploaded: UploadedVideoReference): Promise<void> {
    await writes.run(this.directory(scope, taskId), async () => {
      const asset = await this.get(scope, taskId, id)
      const value = uploadedVideoReferenceSchema.parse(uploaded)
      if (value.sha256.toLowerCase() !== asset.sha256 || value.byteLength !== asset.size || value.mimeType !== asset.mime) throw new AppError('INVALID_STATE')
      await this.files.writeJson(this.path(scope, taskId, id, 'json'), { ...asset, uploaded: value, uploadSubscriptionId: scope.subscriptionId })
    })
  }
  async remove(scope: VideoScope, taskId: string, id: string): Promise<void> {
    await writes.run(this.directory(scope, taskId), async () => {
      await this.get(scope, taskId, id)
      for (const extension of ['json', 'video']) {
        const path = this.path(scope, taskId, id, extension)
        await this.files.assertPath(path)
        await rm(path, { force: true })
      }
    })
  }
}
