import type { AttachmentFolderPreview, AttachmentImportSession, AttachmentImportTarget, AttachmentPreview, AttachmentPreviewRequest, AttachmentRef, AttachmentView } from '../../src/shared/attachment-contracts'
import { attachmentAudioVideoType, attachmentPreviewKind } from '../../src/shared/attachment-media-formats'
import { attachmentDocumentFormat, DOCUMENT_PREVIEW_FULL_FILE_BYTES } from '../../src/shared/document-preview'
import { DOCUMENT_PREVIEW_FAILURES } from '../errors/document-preview-error'
import type { InputSnapshotRef as SharedInputSnapshotRef } from '../../src/shared/attachment-contracts'
import type { TaskOwnerScope } from '../data/scope-path'
import { AttachmentStore } from '../data/attachment-store'
import type { AttachmentStorePort, DiscussionFiles } from '../data/attachment-store'
import { createHash, randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import { ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES, type AttachmentExtractor } from '../domain/attachment-extraction'
import type { AttachmentInputPort, BoundOriginalFile, ResolvedAttachmentInput } from '../domain/attachment-input'
import { PDF_MEDIA_TYPE, type RunPdfPage } from '../domain/pdf-page'
import type { RunXlsxQuery, XlsxQuery } from '../domain/xlsx-analysis'
import { isEmptyAttachment, localAttachment, scanAttachment, selectedAttachmentOriginal } from '../data/attachment-original'
import type { AttachmentStorageAction } from '../../src/shared/attachment-contracts'
import { inspectMediaImage } from '../data/media-image'
import { AppError } from '../errors/app-error'
import { attachmentImportLimits, skippedAttachmentName, referenceAttachmentSelectionSchema, referenceTextLimit, type ReferenceAttachmentSelection, type ReferenceMaterials } from '../../src/shared/attachment-contracts'
import { attachmentSpreadsheetFormat, documentMediaType, fileExtension, type SpreadsheetFormat } from '../../src/shared/document-formats'
import { assertAttachmentFolderEntry, scanAttachmentFolder, type AttachmentFolderEntry } from '../data/attachment-folder'
import type { WechatShareFile, WechatShareFilePreviewRequest, WechatShareOwner, WechatTranscriptPreview } from '../../src/shared/attachment-contracts'
import { WechatShareInbox } from './wechat-share-inbox'


export interface AttachmentImportResult {
  item: AttachmentView
  session: AttachmentImportSession
}

function checkAttachmentCapacity(existing: number, incoming: number) {
  if (existing + incoming > attachmentImportLimits.maxFiles) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'attachment-capacity', existing } })
}

export interface PlannerAttachmentMaterial {
  attachmentId: string
  sha256: string
  displayName: string
  mediaType: string
  byteLength: number
  summary: string
  warnings: string[]
}

function readIsoBmffBox(data: Buffer, offset: number, limit: number): { type: string; end: number } | undefined {
  if (offset + 8 > limit) return undefined
  let size = data.readUInt32BE(offset)
  const type = data.toString('ascii', offset + 4, offset + 8)
  let headerSize = 8
  if (size === 1) {
    if (offset + 16 > limit) return undefined
    const largeSize = data.readBigUInt64BE(offset + 8)
    if (largeSize > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
    size = Number(largeSize)
    headerSize = 16
  }
  if (size < headerSize || offset + size > limit) return undefined
  return { type, end: offset + size }
}

function isAppendedMotionPhotoVideo(data: Buffer): boolean {
  const boxes: Array<{ type: string; start: number; end: number }> = []
  for (let offset = 0; offset < data.length;) {
    const box = readIsoBmffBox(data, offset, data.length)
    if (!box) return false
    boxes.push({ type: box.type, start: offset, end: box.end })
    if (boxes.length > 3) return false
    offset = box.end
  }
  if (boxes.length !== 3 || boxes[0].type !== 'ftyp' || boxes[1].type !== 'mdat' || boxes[2].type !== 'moov') return false

  const ftyp = boxes[0]
  if (ftyp.end - ftyp.start < 16 || (ftyp.end - ftyp.start - 16) % 4 !== 0) return false
  const brands = [ftyp.start + 8, ...Array.from({ length: (ftyp.end - ftyp.start - 16) / 4 }, (_, index) => ftyp.start + 16 + index * 4)]
  if (!brands.some(offset => ['isom', 'iso2', 'mp41', 'mp42', 'avc1'].includes(data.toString('ascii', offset, offset + 4)))) return false
  if (boxes[1].end - boxes[1].start <= 8) return false

  let hasMovieHeader = false
  let hasTrack = false
  for (let offset = boxes[2].start + 8; offset < boxes[2].end;) {
    const child = readIsoBmffBox(data, offset, boxes[2].end)
    if (!child) return false
    if (child.type === 'mvhd') hasMovieHeader = true
    if (child.type === 'trak') hasTrack = true
    offset = child.end
  }
  return hasMovieHeader && hasTrack
}

function appendedMotionPhotoStill(bytes: Buffer): Buffer | undefined {
  let candidateCount = 0
  for (let marker = bytes.indexOf('ftyp', 2, 'ascii'); marker >= 0; marker = bytes.indexOf('ftyp', marker + 4, 'ascii')) {
    const boxStart = marker - 4
    if (boxStart < 4 || bytes[boxStart - 2] !== 0xff || bytes[boxStart - 1] !== 0xd9) continue
    if (++candidateCount > 8) return undefined
    const jpeg = bytes.subarray(0, boxStart)
    try {
      inspectMediaImage(jpeg, attachmentImportLimits.maxFileBytes)
      if (isAppendedMotionPhotoVideo(bytes.subarray(boxStart))) return jpeg
    } catch { /* Candidate marker was not a complete JPEG. */ }
  }
  return undefined
}

function looksLikeSupportedImage(bytes: Buffer): boolean {
  return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
    (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
}

function withImageExtension(name: string, extension: string): string {
  const originalExtension = extname(name)
  const stem = originalExtension ? name.slice(0, -originalExtension.length) : name
  return `${stem || '微信图片'}${extension}`
}

function normalizeWechatImageName(file: { displayName: string; bytes: Buffer }) {
  const extension = extname(file.displayName).toLowerCase()
  const imageName = ['.png', '.jpg', '.jpeg', '.webp'].includes(extension)
  const imageSignature = looksLikeSupportedImage(file.bytes)
  if (!imageName && !imageSignature) return file
  try {
    const image = inspectMediaImage(file.bytes, attachmentImportLimits.maxFileBytes)
    const actualExtension = image.mime === 'image/png' ? '.png' : image.mime === 'image/webp' ? '.webp' : '.jpg'
    if (actualExtension === extension || (actualExtension === '.jpg' && extension === '.jpeg')) return file
    return { ...file, displayName: withImageExtension(file.displayName, actualExtension) }
  } catch {
    if (imageName || (file.bytes[0] === 0xff && file.bytes[1] === 0xd8)) {
      const still = appendedMotionPhotoStill(file.bytes)
      if (still) return { displayName: withImageExtension(file.displayName, '.jpg'), bytes: still }
    }
    if (imageSignature) throw new Error('ATTACHMENT_IMAGE_SIGNATURE_INVALID')
    return file
  }
}

function uniqueWechatDisplayNames(files: Array<{ displayName: string; bytes: Buffer }>): Array<{ displayName: string; bytes: Buffer }> {
  const used = new Set<string>()
  return files.map(file => {
    const extension = extname(file.displayName)
    const stem = extension ? file.displayName.slice(0, -extension.length) : file.displayName
    let displayName = file.displayName
    for (let suffix = 2; used.has(displayName.normalize('NFC').toLowerCase()); suffix++) {
      const marker = ` (${suffix})`
      displayName = `${stem.slice(0, Math.max(1, 255 - marker.length - extension.length))}${marker}${extension}`
    }
    used.add(displayName.normalize('NFC').toLowerCase())
    return displayName === file.displayName ? file : { ...file, displayName }
  })
}

function describeWechatFile(file: { displayName: string; bytes: Buffer }): WechatShareFile {
  const { displayName, bytes } = file
  const byteLength = bytes.byteLength
  const extension = fileExtension(displayName)
  const media = attachmentPreviewKind(attachmentAudioVideoType(`.${extension}`) ?? '')
  const kind = (preview: NonNullable<WechatShareFile['preview']>) => ({ displayName, byteLength, kind: preview, preview })
  if (media === 'video' || media === 'audio') return kind(media)
  if (/^(?:avif|bmp|gif|heic|heif|ico|jpe?g|png|svg|tiff?|webp)$/.test(extension)) {
    const mime = documentMediaType(extension)
    return mime && attachmentPreviewKind(mime) === 'image' && looksLikeSupportedImage(bytes)
      ? kind('image') : { displayName, byteLength, kind: 'image' }
  }
  if (attachmentDocumentFormat(displayName)) return extension === 'xlsx' || byteLength <= DOCUMENT_PREVIEW_FULL_FILE_BYTES
    ? kind('document') : { displayName, byteLength, kind: 'document' }
  if (/^(?:avi|flv|m4v|mpeg|mpg|3gp|wmv)$/.test(extension)) return { displayName, byteLength, kind: 'video' }
  if (/^(?:amr|ape|opus|wma)$/.test(extension)) return { displayName, byteLength, kind: 'audio' }
  if (/^(?:7z|bz2|gz|rar|tar|xz|zip)$/.test(extension)) return { displayName, byteLength, kind: 'archive' }
  if (/^(?:odt|odp|ppt|rtf|wps)$/.test(extension)) return { displayName, byteLength, kind: 'document' }
  return { displayName, byteLength, kind: 'other' }
}

export type InputSnapshotRef = SharedInputSnapshotRef

/** Scope-aware attachment use cases. The service delegates all filesystem paths to data. */
export class AttachmentService {
  private readonly selectedOriginals = new Map<string, BoundOriginalFile>()
  private readonly folderPreviews = new Map<string, { id: string; scope: TaskOwnerScope; expiresAt: number; entries: AttachmentFolderEntry[] }>()
  private readonly wechatPreviews = new Map<string, { scope: TaskOwnerScope; expiresAt: number; data: WechatTranscriptPreview; files: Array<{ displayName: string; bytes: Buffer }>; confirming: boolean }>()
  readonly wechatShares = new WechatShareInbox(() => this.scopeProvider?.() ?? null)

  readonly queryTaskXlsx?: (scope: TaskOwnerScope, taskId: string, ref: AttachmentRef, query: XlsxQuery, signal?: AbortSignal) => ReturnType<RunXlsxQuery>
  readonly renderTaskPdfPage?: (scope: TaskOwnerScope, taskId: string, ref: AttachmentRef, page: number, signal?: AbortSignal) => ReturnType<RunPdfPage>
  private epoch = 0

  constructor(private readonly store: AttachmentStorePort, private readonly scopeProvider?: () => TaskOwnerScope | null,
    private readonly runXlsx?: (bytes: Uint8Array, query: XlsxQuery, signal: AbortSignal | undefined, validate: () => void, format: SpreadsheetFormat) => ReturnType<RunXlsxQuery>,
    private readonly runPdfPage?: (...args: [...Parameters<RunPdfPage>, validate: () => void]) => ReturnType<RunPdfPage>) {
    if (runXlsx) this.queryTaskXlsx = async (scope, taskId, ref, query, signal) => {
      const validate = this.taskAttachmentGuard(scope, signal)
      validate()
      const { bytes, item } = await this.readTaskAttachment(taskId, ref.attachmentId, ref.sha256, {
        accepts: item => !!attachmentSpreadsheetFormat(item), typeError: 'XLSX_INVALID_REQUEST',
        maxBytes: ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES, sizeError: 'XLSX_BUDGET_EXCEEDED',
      })
      validate()
      const result = await runXlsx(bytes, query, signal, validate, attachmentSpreadsheetFormat(item)!)
      validate()
      return result
    }
    if (runPdfPage) this.renderTaskPdfPage = async (scope, taskId, ref, page, signal) => {
      const validate = this.taskAttachmentGuard(scope, signal)
      validate()
      const { bytes } = await this.readTaskAttachment(taskId, ref.attachmentId, ref.sha256, {
        mediaType: PDF_MEDIA_TYPE, typeError: 'Choose a PDF attachment.', maxBytes: ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES,
      })
      validate()
      const result = await runPdfPage(bytes, page, signal, validate)
      validate()
      return result
    }
  }

  private taskAttachmentGuard(scope: TaskOwnerScope, signal?: AbortSignal) {
    const epoch = this.epoch
    return () => {
      signal?.throwIfAborted()
      if (epoch !== this.epoch || !this.sameOwner(scope, this.currentScope())) throw new AppError('AUTH_REQUIRED')
    }
  }

  static fromUserData(userDataDir: string, scopeProvider?: () => TaskOwnerScope | null, extractor?: AttachmentExtractor): AttachmentService { return new AttachmentService(new AttachmentStore(userDataDir, undefined, extractor), scopeProvider) }

  private currentScope(): TaskOwnerScope {
    const scope = this.scopeProvider?.()
    if (!scope) throw new AppError('AUTH_REQUIRED')
    return scope
  }

  beginSession(target: AttachmentImportTarget): Promise<AttachmentImportSession> { return this.begin(this.currentScope(), target) }
  listSession(sessionId: string): Promise<AttachmentImportSession | null> { return this.get(this.currentScope(), sessionId) }
  async importFiles(sessionId: string, operationId: string, paths: readonly string[], source: AttachmentView['importSource'] = 'picker'): Promise<AttachmentImportResult[]> {
    const results: AttachmentImportResult[] = []
    await this.importBatch(sessionId, operationId, paths, { source, results })
    return results
  }
  importPastedFiles(sessionId: string, operationId: string, paths: readonly string[], additionalImages = 0) {
    return this.importBatch(sessionId, operationId, paths, { source: 'paste-file', additionalImages })
  }
  importSelectedFiles(sessionId: string, operationId: string, paths: readonly string[]) {
    return this.importBatch(sessionId, operationId, paths, { source: 'picker', bindOriginal: true })
  }
  importDroppedFiles(sessionId: string, operationId: string, composerId: string, paths: readonly string[]) {
    return this.importBatch(sessionId, operationId, paths, { source: 'paste-file', bindOriginal: true, dropComposerId: composerId })
  }
  private async importBatch(sessionId: string, operationId: string, paths: readonly string[], options: {
    source: AttachmentView['importSource']; bindOriginal?: boolean; dropComposerId?: string; additionalImages?: number; results?: AttachmentImportResult[]
  }): Promise<string[]> {
    const scope = this.currentScope()
    const assertOwner = this.taskAttachmentGuard(scope)
    const session = await this.require(scope, sessionId)
    assertOwner()
    const { dropComposerId, additionalImages = 0 } = options
    if (dropComposerId !== undefined && (session.target.kind !== 'compose' || session.target.composerId !== dropComposerId || session.status !== 'open' || session.expiresAt <= Date.now())) {
      throw new AppError('INVALID_STATE')
    }
    if (session.status !== 'open' || session.expiresAt <= Date.now()) throw new Error('ATTACHMENT_SESSION_EXPIRED')
    const existing = session.attachments.length
    const empty = new Set<string>()
    // Only an otherwise oversized batch needs a metadata pass before the first write.
    if (existing + paths.length + additionalImages > attachmentImportLimits.maxFiles) {
      for (const path of paths) {
        assertOwner()
        if (await isEmptyAttachment(path)) empty.add(path)
      }
      assertOwner()
      checkAttachmentCapacity(existing, paths.filter(path => !empty.has(path)).length + additionalImages)
    }
    const skipped: string[] = []
    for (const path of paths) {
      assertOwner()
      if (empty.has(path)) { skipped.push(skippedAttachmentName(path)); continue }
      const original = options.bindOriginal ? await selectedAttachmentOriginal(path) : undefined
      assertOwner()
      let result: AttachmentImportResult
      try {
        result = await this.importFile(scope, sessionId, operationId, path, options.source)
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'ATTACHMENT_EMPTY') throw error
        skipped.push(skippedAttachmentName(path))
        continue
      }
      options.results?.push(result)
      const after = original && await selectedAttachmentOriginal(path)
      assertOwner()
      if (original && after?.path === original.path && after.identity === original.identity) {
        this.selectedOriginals.set(this.selectedOriginalKey(scope, result.item), original)
        if (this.selectedOriginals.size > 512) this.selectedOriginals.delete(this.selectedOriginals.keys().next().value!)
      }
    }
    assertOwner()
    return skipped
  }
  private selectedOriginalKey(scope: TaskOwnerScope, ref: AttachmentRef) {
    return JSON.stringify([scope.memberId, scope.enterpriseId, ref.attachmentId])
  }
  importImageForSession(sessionId: string, operationId: string, bytes: Uint8Array, displayName: string, mediaType: string): Promise<AttachmentImportResult> { return this.importImage(this.currentScope(), sessionId, operationId, bytes, displayName, mediaType) }
  removeFromSession(sessionId: string, attachmentId: string, expectedRevision?: number): Promise<AttachmentImportSession> { return this.remove(this.currentScope(), sessionId, attachmentId, expectedRevision) }
  cancelSession(sessionId: string): Promise<boolean> {
    const scope = this.currentScope()
    const preview = this.folderPreviews.get(sessionId)
    if (preview && this.sameOwner(preview.scope, scope)) this.folderPreviews.delete(sessionId)
    const wechat = this.wechatPreviews.get(sessionId)
    if (wechat && this.sameOwner(wechat.scope, scope)) this.wechatPreviews.delete(sessionId)
    return this.cancel(scope, sessionId)
  }

  async openWechatShare(input: WechatShareOwner & { shareId: string; sessionId: string; composerId: string }): Promise<WechatTranscriptPreview & { expiresAt: number }> {
    const scope = this.currentScope(), epoch = this.epoch
    if (!this.sameOwner(scope, input)) throw new AppError('AUTH_REQUIRED')
    const session = await this.openWechatTranscriptSession(scope, epoch, input.sessionId)
    if (session.target.kind !== 'compose' || session.target.composerId !== input.composerId || !input.composerId.startsWith('home-')) throw new AppError('INVALID_STATE')
    const parsed = this.wechatShares.take(input, input.shareId)
    if (!parsed) throw new Error('WECHAT_TRANSCRIPT_EXPIRED')
    this.wechatPreviews.clear()
    const { files: archivedFiles, ...transcript } = parsed
    const files = uniqueWechatDisplayNames(archivedFiles.map(normalizeWechatImageName))
    const data = { ...transcript, previewId: randomUUID(), files: files.map(describeWechatFile) }
    const expiresAt = Date.now() + 120_000
    const record = { scope, data, expiresAt, files, confirming: false }
    this.wechatPreviews.set(input.sessionId, record)
    setTimeout(() => {
      if (this.wechatPreviews.get(input.sessionId) === record) this.wechatPreviews.delete(input.sessionId)
    }, expiresAt - Date.now()).unref()
    return { ...data, expiresAt }
  }

  private async accessWechatShareFile(input: WechatShareFilePreviewRequest) {
    const scope = this.currentScope(), epoch = this.epoch
    const read = () => {
      if (epoch !== this.epoch || !this.sameOwner(scope, this.currentScope())) throw new AppError('AUTH_REQUIRED')
      const record = this.wechatPreviews.get(input.sessionId)
      if (!record || record.data.previewId !== input.wechatPreviewId || record.expiresAt <= Date.now() || record.confirming ||
          !this.sameOwner(scope, record.scope)) throw new Error('WECHAT_TRANSCRIPT_EXPIRED')
      const file = record.files[input.fileIndex], info = record.data.files[input.fileIndex]
      if (!file || !info) throw new AppError('NOT_FOUND')
      return { file, info }
    }
    const validate = async () => {
      await this.openWechatTranscriptSession(scope, epoch, input.sessionId)
      read()
    }
    await validate()
    return { read, validate }
  }

  async resolveWechatMediaPreview(input: WechatShareFilePreviewRequest) {
    const { read, validate } = await this.accessWechatShareFile(input)
    const { info } = read()
    const extension = fileExtension(info.displayName)
    const mime = info.preview === 'image' ? documentMediaType(extension) : attachmentAudioVideoType(`.${extension}`)
    const kind = mime && attachmentPreviewKind(mime)
    if (!mime || !kind || kind !== info.preview) throw new Error('ATTACHMENT_PREVIEW_UNSUPPORTED')
    return { mime, kind, size: info.byteLength, validate, read: () => read().file.bytes }
  }

  async readWechatDocumentPreview(input: WechatShareFilePreviewRequest) {
    const { read, validate } = await this.accessWechatShareFile(input)
    const { file, info } = read()
    const format = attachmentDocumentFormat(file.displayName)
    if (!format || info.preview !== 'document') throw new Error('ATTACHMENT_PREVIEW_UNSUPPORTED')
    return { name: file.displayName, version: `${input.wechatPreviewId}:${input.fileIndex}`, format, bytes: file.bytes, validate }
  }

  async confirmWechatShare(input: WechatShareOwner & { sessionId: string; composerId: string; previewId: string }): Promise<AttachmentImportSession | undefined> {
    const scope = this.currentScope(), epoch = this.epoch
    if (!this.sameOwner(scope, input)) throw new AppError('AUTH_REQUIRED')
    const session = await this.openWechatTranscriptSession(scope, epoch, input.sessionId)
    if (session.target.kind !== 'compose' || session.target.composerId !== input.composerId || !input.composerId.startsWith('home-')) throw new AppError('INVALID_STATE')
    const preview = this.wechatPreviews.get(input.sessionId)
    if (!preview || preview.data.previewId !== input.previewId || !this.sameOwner(scope, preview.scope) || preview.expiresAt <= Date.now()) {
      throw new Error('WECHAT_TRANSCRIPT_EXPIRED')
    }
    if (preview.confirming) throw new Error('WECHAT_TRANSCRIPT_EXPIRED')
    preview.confirming = true
    const { text, displayName } = preview.data
    const files = uniqueWechatDisplayNames(text
      ? [{ displayName, bytes: Buffer.from(text, 'utf8') }, ...preview.files]
      : preview.files)
    const validate = () => {
      if (epoch !== this.epoch || !this.sameOwner(scope, this.currentScope())) throw new AppError('AUTH_REQUIRED')
      if (this.wechatPreviews.get(input.sessionId) !== preview || preview.expiresAt <= Date.now()) throw new Error('WECHAT_TRANSCRIPT_EXPIRED')
    }
    try {
      const committed = await this.store.importFileBatch(scope, input.sessionId, files, validate)
      validate()
      if (this.wechatPreviews.get(input.sessionId) === preview) this.wechatPreviews.delete(input.sessionId)
      return committed
    } catch (error) {
      if (this.wechatPreviews.get(input.sessionId) === preview) preview.confirming = false
      throw error
    }
  }

  cancelWechatSharePreview(owner: WechatShareOwner, sessionId: string, previewId: string): void {
    if (!this.sameOwner(this.currentScope(), owner)) return
    const preview = this.wechatPreviews.get(sessionId)
    if (preview?.data.previewId === previewId && this.sameOwner(owner, preview.scope)) this.wechatPreviews.delete(sessionId)
  }

  private async openWechatTranscriptSession(scope: TaskOwnerScope, epoch: number, sessionId: string): Promise<AttachmentImportSession> {
    const session = await this.get(scope, sessionId)
    if (epoch !== this.epoch || !this.sameOwner(scope, this.currentScope())) throw new AppError('AUTH_REQUIRED')
    if (!session || session.target.kind !== 'compose' || session.status !== 'open' || session.expiresAt <= Date.now()) throw new Error('ATTACHMENT_SESSION_EXPIRED')
    return session
  }

  private sameOwner(a: TaskOwnerScope, b: TaskOwnerScope): boolean {
    return a.memberId === b.memberId && a.enterpriseId === b.enterpriseId
  }

  private async openFolderSession(scope: TaskOwnerScope, sessionId: string): Promise<AttachmentImportSession> {
    const session = await this.get(scope, sessionId)
    if (!this.sameOwner(scope, this.currentScope())) throw new AppError('AUTH_REQUIRED')
    if (!session || session.target.kind !== 'compose' || session.status !== 'open' || session.expiresAt <= Date.now()) throw new Error('ATTACHMENT_SESSION_EXPIRED')
    return session
  }

  async previewFolder(sessionId: string, path: string): Promise<AttachmentFolderPreview> {
    const scope = this.currentScope()
    await this.openFolderSession(scope, sessionId)
    const { folderName, entries, truncated } = await scanAttachmentFolder(path)
    await this.openFolderSession(scope, sessionId)
    const previewId = randomUUID()
    const now = Date.now()
    for (const [key, value] of this.folderPreviews) if (value.expiresAt <= now) this.folderPreviews.delete(key)
    this.folderPreviews.delete(sessionId)
    if (this.folderPreviews.size >= 32) {
      const oldest = this.folderPreviews.keys().next().value
      if (oldest) this.folderPreviews.delete(oldest)
    }
    this.folderPreviews.set(sessionId, { id: previewId, scope, expiresAt: now + 5 * 60_000, entries })
    return { previewId, folderName, candidates: entries.map(entry => entry.candidate), truncated }
  }

  async importFolderSelection(sessionId: string, previewId: string, candidateIds: readonly string[]): Promise<AttachmentImportSession> {
    const scope = this.currentScope()
    const session = await this.openFolderSession(scope, sessionId)
    const preview = this.folderPreviews.get(sessionId)
    if (!preview || preview.id !== previewId || preview.expiresAt <= Date.now() || !this.sameOwner(scope, preview.scope)) throw new Error('ATTACHMENT_FOLDER_PREVIEW_EXPIRED')
    const selected = new Set(candidateIds)
    const entries = preview.entries.filter(entry => selected.has(entry.candidate.id))
    if (entries.length !== selected.size || !entries.length || entries.length > attachmentImportLimits.maxImportFiles) throw new Error('ATTACHMENT_FOLDER_PREVIEW_EXPIRED')
    for (const { candidate } of entries) {
      if (candidate.unavailable === 'empty') throw new Error('ATTACHMENT_EMPTY')
      if (candidate.unavailable === 'too-large') throw new Error('ATTACHMENT_TOO_LARGE')
    }
    checkAttachmentCapacity(session.attachments.length, entries.length)
    this.folderPreviews.delete(sessionId)
    for (const entry of entries) await assertAttachmentFolderEntry(entry)
    for (const entry of entries) {
      await this.openFolderSession(scope, sessionId)
      await this.store.importPath(scope, sessionId, entry.path, 'paste-file', entry.candidate.name, entry)
    }
    return this.openFolderSession(scope, sessionId)
  }

  async referenceMaterials(scope: TaskOwnerScope, raw: ReferenceAttachmentSelection): Promise<ReferenceMaterials> {
    const selection = referenceAttachmentSelectionSchema.parse(raw)
    const assertOwner = () => {
      const current = this.currentScope()
      if (current.memberId !== scope.memberId || current.enterpriseId !== scope.enterpriseId) throw new AppError('AUTH_REQUIRED')
    }
    assertOwner()
    const session = await this.get(scope, selection.sessionId)
    if (!session || session.target.kind !== 'compose' || session.status !== 'open' || session.expiresAt <= Date.now()) {
      throw new AppError('INVALID_ARGUMENT', { message: '文件引用已失效，请重新选择。' })
    }
    const materials: ReferenceMaterials = []
    const seen = new Set<string>()
    for (const ref of selection.attachments) {
      const item = session.attachments.find(candidate => candidate.attachmentId === ref.attachmentId && candidate.sha256 === ref.sha256)
      if (!item) throw new AppError('INVALID_ARGUMENT', { message: '文件引用已变化，请重新选择。' })
      if (seen.has(item.attachmentId)) continue
      seen.add(item.attachmentId)
      if (!item.localReference) await this.store.read(scope, selection.sessionId, item.attachmentId)
      const extraction = await this.store.readExtraction?.(scope, selection.sessionId, item.attachmentId)
      if (!extraction?.text.trim() || !['ready', 'partial'].includes(extraction.status)) throw new AppError('INVALID_ARGUMENT', { message: `无法读取「${item.displayName}」的文本，请选择可提取文本的文件。` })
      materials.push({ name: item.displayName, text: extraction.text.slice(0, referenceTextLimit), truncated: extraction.status === 'partial' || extraction.text.length > referenceTextLimit })
      assertOwner()
    }
    return materials
  }

  async previewTaskAttachment(taskId: string, attachmentId: string, sha256: string): Promise<AttachmentPreview> {
    const { item, bytes } = await this.readTaskAttachment(taskId, attachmentId, sha256)
    return this.imagePreview(item, bytes)
  }

  async previewDraftAttachment(sessionId: string, attachmentId: string, sha256: string): Promise<AttachmentPreview> {
    const scope = this.currentScope()
    const epoch = this.epoch
    const input = { sessionId, attachmentId, sha256 }
    const item = await this.findPreviewItem(scope, input)
    if (attachmentPreviewKind(item.mediaType) !== 'image') throw new Error('ATTACHMENT_PREVIEW_UNSUPPORTED')
    const bytes = await this.store.read(scope, sessionId, attachmentId)
    await this.findPreviewItem(scope, input)
    if (epoch !== this.epoch) throw new AppError('AUTH_REQUIRED')
    return this.imagePreview(item, bytes)
  }

  private async findPreviewItem(scope: TaskOwnerScope, input: AttachmentPreviewRequest): Promise<AttachmentView> {
    const matches = (candidate: AttachmentRef) => candidate.attachmentId === input.attachmentId && candidate.sha256 === input.sha256
    let item: AttachmentView | undefined
    if ('sessionId' in input) {
      const session = await this.get(scope, input.sessionId)
      if (session?.status === 'open' && session.expiresAt > Date.now()) item = session.attachments.find(matches)
    } else {
      const metadata = await this.store.readTaskMetadata(scope, input.taskId)
      item = metadata.items.find(matches)
      if (item && !(await this.store.readTaskRefs(scope, input.taskId)).some(matches)) item = undefined
    }
    if (!this.sameOwner(scope, this.currentScope())) throw new AppError('AUTH_REQUIRED')
    if (!item || item.byteLength <= 0) throw new AppError('NOT_FOUND')
    return item
  }

  async resolveMediaPreview(scope: TaskOwnerScope, input: AttachmentPreviewRequest) {
    if (!this.sameOwner(scope, this.currentScope())) throw new AppError('AUTH_REQUIRED')
    const item = await this.findPreviewItem(scope, input)
    if (!attachmentPreviewKind(item.mediaType)) throw new Error('ATTACHMENT_PREVIEW_UNSUPPORTED')
    if ('sessionId' in input && item.localReference) {
      const source = await this.store.sessionLocalSource?.(scope, input.sessionId, input)
      if (!source) throw new AppError('NOT_FOUND')
      return { path: source.path, mime: item.mediaType, size: source.size, sourceVersion: source.version }
    }
    const path = 'sessionId' in input ? await this.store.sessionReadPath(scope, input.sessionId, input.attachmentId)
      : await this.store.taskReadPath?.(scope, input.taskId, input.attachmentId)
    if (!path) throw new AppError('NOT_FOUND')
    return { path, mime: item.mediaType, size: item.byteLength }
  }

  private imagePreview(item: AttachmentView, bytes: Buffer): AttachmentPreview {
    const { attachmentId, sha256, mediaType } = item
    if (mediaType !== 'image/png' && mediaType !== 'image/jpeg' && mediaType !== 'image/webp') throw new Error('ATTACHMENT_PREVIEW_UNSUPPORTED')
    return { attachmentId, sha256, mediaType, bytes: new Uint8Array(bytes),
      ...(item.width ? { width: item.width } : {}), ...(item.height ? { height: item.height } : {}) }
  }

  async readTaskDocument(taskId: string, attachmentId: string, sha256: string) {
    const { item, bytes } = await this.readTaskAttachment(taskId, attachmentId, sha256)
    const format = extname(item.displayName).slice(1).toLowerCase()
    if (format !== 'doc' && format !== 'docx') throw new AppError('INVALID_ARGUMENT')
    return { name: item.displayName, version: item.sha256, format, bytes }
  }

  async readDocumentPreview(input: AttachmentPreviewRequest) {
    const scope = this.currentScope(), epoch = this.epoch
    const find = async () => {
      try { return await this.findPreviewItem(scope, input) }
      catch (error) {
        if (error instanceof AppError && error.code === 'NOT_FOUND') throw new AppError('NOT_FOUND', { message: DOCUMENT_PREVIEW_FAILURES.ATTACHMENT_UNAVAILABLE })
        throw error
      }
    }
    const item = await find()
    const format = attachmentDocumentFormat(item.displayName)
    if (!format || attachmentPreviewKind(item.mediaType)) throw new Error('ATTACHMENT_PREVIEW_UNSUPPORTED')
    if (format !== 'xlsx' && item.byteLength > DOCUMENT_PREVIEW_FULL_FILE_BYTES) {
      throw new AppError('INVALID_ARGUMENT', { message: DOCUMENT_PREVIEW_FAILURES.ATTACHMENT_TOO_LARGE })
    }
    const validate = async () => {
      const current = await find()
      if (epoch !== this.epoch) throw new AppError('AUTH_REQUIRED')
      if (current.displayName !== item.displayName || current.byteLength !== item.byteLength) throw new AppError('INVALID_STATE')
    }
    const bytes = 'sessionId' in input ? await this.store.read(scope, input.sessionId, input.attachmentId)
      : await this.store.readTask(scope, input.taskId, input.attachmentId)
    if (bytes.byteLength !== item.byteLength || (!('sessionId' in input && item.localReference) && createHash('sha256').update(bytes).digest('hex') !== input.sha256)) throw new Error('ATTACHMENT_INTEGRITY_MISMATCH')
    await validate()
    return { name: item.displayName, version: item.sha256, format, bytes, validate }
  }

  async resolveTaskFile(scope: TaskOwnerScope, taskId: string, attachmentId: string, sha256: string) {
    const current = this.currentScope()
    if (current.memberId !== scope.memberId || current.enterpriseId !== scope.enterpriseId) throw new AppError('AUTH_REQUIRED')
    const item = await this.findPreviewItem(scope, { taskId, attachmentId, sha256 })
    const path = await this.store.taskReadPath?.(scope, taskId, attachmentId)
    if (!path) throw new AppError('NOT_FOUND')
    const source = await localAttachment(path)
    if (source.size !== item.byteLength) throw new Error('ATTACHMENT_INTEGRITY_MISMATCH')
    await scanAttachment(source, { expected: sha256 })
    if (!this.sameOwner(scope, this.currentScope())) throw new AppError('AUTH_REQUIRED')
    return { path, name: item.displayName, size: item.byteLength }
  }

  async externalFile(scope: TaskOwnerScope, file: AttachmentRef & { taskId: string }) {
    if (!this.sameOwner(scope, this.currentScope()) || !this.store.pool) throw new AppError('AUTH_REQUIRED')
    const metadata = await this.store.readTaskMetadata(scope, file.taskId)
    if (!metadata.items.some(item => item.attachmentId === file.attachmentId && item.sha256 === file.sha256)) throw new AppError('NOT_FOUND')
    const path = await this.store.pool.original(scope, file.taskId, file)
    if (!this.sameOwner(scope, this.currentScope())) throw new AppError('AUTH_REQUIRED')
    if (path) return { path, fallback: false }
    const item = await this.findPreviewItem(scope, file)
    const fallback = await this.store.taskReadPath?.(scope, file.taskId, file.attachmentId)
    if (!fallback) throw new AppError('NOT_FOUND')
    return this.store.pool.external(scope, item, { source: await localAttachment(fallback), expected: file.sha256 })
  }

  async storage(action: AttachmentStorageAction, selected?: string) {
    const scope = this.currentScope(), epoch = this.epoch
    if (!this.store.pool) throw new AppError('SERVICE_UNAVAILABLE')
    if (action.action === 'pin') {
      const { taskId, attachmentId, sha256 } = action.file
      const item = await this.findPreviewItem(scope, action.file)
      const path = await this.store.taskReadPath?.(scope, taskId, attachmentId)
      if (!path) throw new AppError('NOT_FOUND')
      await this.store.pool.bind(scope, taskId, item, { source: await localAttachment(path), expected: sha256 })
    }
    const result = await this.store.pool.settings(scope, action, selected)
    if (epoch !== this.epoch || !this.sameOwner(scope, this.currentScope())) throw new AppError('AUTH_REQUIRED')
    return result
  }

  async attachResultFile(scope: TaskOwnerScope, sessionId: string, path: string, name: string,
    expected?: { size: number; sha256: string }): Promise<AttachmentImportSession> {
    const session = await this.require(scope, sessionId)
    const current = this.currentScope()
    if (current.memberId !== scope.memberId || current.enterpriseId !== scope.enterpriseId) throw new AppError('AUTH_REQUIRED')
    if (session.status !== 'open' || session.target.kind !== 'compose') throw new AppError('INVALID_STATE')
    await this.store.importPath(scope, sessionId, path, 'picker', name, undefined, expected, true)
    return this.require(scope, sessionId)
  }

  private async readTaskAttachment(taskId: string, attachmentId: string, sha256: string,
    expected?: { mediaType?: string; accepts?: (item: AttachmentView) => boolean; typeError: string; maxBytes?: number; sizeError?: string }) {
    const scope = this.currentScope()
    const metadata = await this.store.readTaskMetadata(scope, taskId)
    const item = metadata.items.find(candidate => candidate.attachmentId === attachmentId && candidate.sha256 === sha256)
    if (!item) throw new Error('ATTACHMENT_REFERENCE_INVALID')
    if (expected && !(expected.accepts ? expected.accepts(item) : item.mediaType === expected.mediaType)) throw new Error(expected.typeError)
    if (expected?.maxBytes !== undefined && item.byteLength > expected.maxBytes) throw new Error(expected.sizeError ?? 'This PDF exceeds the 20 MiB page rendering limit.')
    if (item.byteLength > attachmentImportLimits.maxFileBytes) throw new Error('ATTACHMENT_TOO_LARGE')
    const bytes = await this.store.readTask(scope, taskId, attachmentId)
    if (bytes.byteLength !== item.byteLength || createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw new Error('ATTACHMENT_INTEGRITY_MISMATCH')
    }
    const current = this.scopeProvider?.()
    if (!current || current.memberId !== scope.memberId || current.enterpriseId !== scope.enterpriseId) throw new AppError('AUTH_REQUIRED')
    return { item, bytes }
  }

  // Draft/task claims are intentionally explicit. The arrangement service should call these
  // only after its own revision and task ownership checks; this layer validates source refs.
  async claimDraft(sessionId: string, draftId: string, revision: number, refs: readonly AttachmentRef[]): Promise<void> {
    const scope = this.currentScope()
    await this.validateRefs(scope, sessionId, refs)
    await this.store.claimDraft(scope, draftId, sessionId, refs, revision, `draft-${draftId}-${revision}`)
  }

  async validateDraft(draftId: string, refs: readonly AttachmentRef[]): Promise<void> {
    const snapshot = await this.store.readDraftClaim(this.currentScope(), draftId)
    if (!snapshot || JSON.stringify(snapshot.attachments) !== JSON.stringify(refs)) throw new Error('ATTACHMENT_REFERENCE_INVALID')
  }

  async plannerMaterials(sessionId: string, refs: readonly (AttachmentRef | { attachment: AttachmentRef })[]): Promise<PlannerAttachmentMaterial[]> {
    const normalized = refs.map(ref => 'attachment' in ref ? ref.attachment : ref)
    const scope = this.currentScope()
    const claim = await this.store.readDraftClaim(scope, sessionId)
    const session = claim ? await this.get(scope, claim.sessionId) : null
    if (!session) throw new Error('ATTACHMENT_REFERENCE_INVALID')
    if (claim && JSON.stringify(claim.attachments) !== JSON.stringify(normalized)) throw new Error('ATTACHMENT_REFERENCE_INVALID')
    const items = normalized.map(ref => session.attachments.find(item => item.attachmentId === ref.attachmentId && item.sha256 === ref.sha256))
    if (items.some(item => !item)) throw new Error('ATTACHMENT_REFERENCE_INVALID')
    return items.filter((item): item is AttachmentView => item !== undefined).map(item => ({ attachmentId: item.attachmentId, sha256: item.sha256, displayName: item.displayName, mediaType: item.mediaType, byteLength: item.byteLength, summary: item.extractionSummary || `附件 ${item.displayName}（${item.byteLength} bytes，${item.mediaType}）`, warnings: [...item.warnings] }))
  }

  async withDiscussionInputs<T>(owner: TaskOwnerScope, taskId: string, sessionId: string, refs: readonly AttachmentRef[],
    signal: AbortSignal, vision: boolean | null | undefined, use: (inputs: AttachmentInputPort) => Promise<T>): Promise<T> {
    const guard = this.taskAttachmentGuard(owner, signal)
    guard()
    if (!refs.length || new Set(refs.map(ref => ref.attachmentId)).size !== refs.length) throw new AppError('INVALID_ARGUMENT')
    const session = await this.store.get(owner, sessionId)
    guard()
    if (!session || session.status !== 'open' || session.expiresAt <= Date.now() || session.target.kind !== 'compose') {
      throw new AppError('INVALID_STATE', { message: '附件会话已失效，请重新添加附件。' })
    }
    const items = refs.map(ref => {
      const item = session.attachments.find(value => value.attachmentId === ref.attachmentId && value.sha256 === ref.sha256)
      if (!item || item.byteLength > attachmentImportLimits.maxFileBytes) throw new AppError('INVALID_ARGUMENT')
      if (vision === false && item.mediaType.startsWith('image/')) {
        throw new AppError('INVALID_ARGUMENT', { message: '当前模型不支持读取图片，请更换模型。' })
      }
      return item
    })
    const texts = new Map<string, string>()
    for (const item of items) {
      const extraction = await this.store.readExtraction?.(owner, sessionId, item.attachmentId)
      guard()
      if (extraction?.text) texts.set(item.attachmentId, extraction.text.slice(0, 100000))
    }
    return this.store.withDiscussionFiles(owner, sessionId, items, guard, async files => {
      const lifetime = new AbortController()
      const turn = AbortSignal.any([signal, lifetime.signal])
      try {
        return await use(this.discussionInputs(owner, taskId, items, texts, files, turn))
      } finally {
        lifetime.abort()
      }
    })
  }

  private discussionInputs(owner: TaskOwnerScope, taskId: string, items: AttachmentView[], texts: Map<string, string>,
    files: DiscussionFiles, signal: AbortSignal): AttachmentInputPort {
    const guard = this.taskAttachmentGuard(owner, signal)
    const read = async (scope: TaskOwnerScope, id: string, ref: AttachmentRef, accepts?: (item: AttachmentView) => boolean) => {
      guard()
      if (!this.sameOwner(owner, scope) || id !== taskId) throw new AppError('INVALID_ARGUMENT')
      const item = items.find(value => value.attachmentId === ref.attachmentId && value.sha256 === ref.sha256)
      if (!item || item.byteLength > attachmentImportLimits.maxFileBytes ||
        (accepts && (!accepts(item) || item.byteLength > ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES))) throw new AppError('INVALID_ARGUMENT')
      const bytes = await files.read(ref.attachmentId)
      guard()
      if (bytes.length !== item.byteLength || createHash('sha256').update(bytes).digest('hex') !== ref.sha256) {
        throw new Error('ATTACHMENT_INTEGRITY_MISMATCH')
      }
      return { item, bytes }
    }
    const { runXlsx, runPdfPage } = this
    return {
      describeTaskInputs: async () => [],
      resolvePlannerMaterials: async () => [],
      resolveTaskInputs: async (scope, id, selected) => {
        const attachments: ResolvedAttachmentInput[] = []
        const images: Array<ResolvedAttachmentInput & { bytes: Uint8Array }> = []
        for (const ref of selected) {
          if (!('attachmentId' in ref)) throw new AppError('INVALID_ARGUMENT')
          const { item, bytes } = await read(scope, id, ref)
          guard()
          const file = { ...ref, displayName: item.displayName, mediaType: item.mediaType, byteLength: item.byteLength,
            extractionStatus: item.extractionStatus, extractionWarnings: item.warnings, extractedText: texts.get(item.attachmentId),
            readPath: files.path(item.attachmentId) }
          attachments.push(file)
          if (item.mediaType.startsWith('image/')) images.push({ ...file, bytes })
        }
        return { attachments, images, digest: createHash('sha256').update(JSON.stringify(selected)).digest('hex') }
      },
      queryTaskXlsx: runXlsx && (async (scope, id, ref, query, operation) => {
        const active = operation ? AbortSignal.any([signal, operation]) : signal
        const validate = () => { guard(); active.throwIfAborted() }
        validate()
        const { bytes, item } = await read(scope, id, ref, item => !!attachmentSpreadsheetFormat(item))
        validate()
        const result = await runXlsx(bytes, query, active, validate, attachmentSpreadsheetFormat(item)!)
        validate()
        return result
      }),
      renderTaskPdfPage: runPdfPage && (async (scope, id, ref, page, operation) => {
        const active = operation ? AbortSignal.any([signal, operation]) : signal
        const validate = () => { guard(); active.throwIfAborted() }
        validate()
        const { bytes } = await read(scope, id, ref, item => item.mediaType === PDF_MEDIA_TYPE)
        validate()
        const result = await runPdfPage(bytes, page, active, validate)
        validate()
        return result
      }),
    }
  }

  async claimTask(sessionId: string, _taskId: string, refs: readonly AttachmentRef[]): Promise<InputSnapshotRef> {
    const scope = this.currentScope()
    const items = await this.validateRefs(scope, sessionId, refs)
    return this.store.freeze(scope, _taskId, sessionId, items.map(item => ({ attachmentId: item.attachmentId, sha256: item.sha256 })))
  }

  async freezeDraft(draftId: string, taskId: string, refs: readonly AttachmentRef[]): Promise<InputSnapshotRef> {
    const scope = this.currentScope()
    const claim = await this.store.readDraftClaim(scope, draftId)
    if (!claim || JSON.stringify(claim.attachments) !== JSON.stringify(refs)) throw new Error('ATTACHMENT_REFERENCE_INVALID')
    return this.store.freeze(scope, taskId, claim.sessionId, refs)
  }

  copyTaskInputs(scope: TaskOwnerScope, sourceTaskId: string, taskId: string, snapshot: InputSnapshotRef): Promise<InputSnapshotRef> {
    if (!this.store.copyTaskInputs) throw new Error('ATTACHMENT_COPY_UNAVAILABLE')
    return this.store.copyTaskInputs(scope, sourceTaskId, taskId, snapshot)
  }

  async latestTaskSnapshot(scope: TaskOwnerScope, taskId: string): Promise<InputSnapshotRef | null> {
    return this.store.readTaskSnapshot(scope, taskId)
  }

  async listTaskInputViews(scope: TaskOwnerScope, taskId: string, refs: readonly AttachmentRef[]): Promise<AttachmentView[]> {
    const { items } = await this.store.readTaskMetadata(scope, taskId)
    return refs.flatMap(ref => {
      const item = items.find(item => item.attachmentId === ref.attachmentId && item.sha256 === ref.sha256)
      if (!item) return []
      const { attachmentId, sha256, displayName, mediaType, byteLength, width, height, importSource, extractionStatus } = item
      return [{ attachmentId, sha256, displayName, mediaType, byteLength, width, height, importSource, extractionStatus, warnings: [] }]
    })
  }

  async describeTaskInputs(scope: TaskOwnerScope, taskId: string, refs: readonly AttachmentRef[]): Promise<ResolvedAttachmentInput[]> {
    const items = (await this.store.readTaskMetadata(scope, taskId)).items
    return this.describeInputs(scope, taskId, refs, items, await this.store.pool?.describe(scope, taskId, refs))
  }

  private async describeInputs(scope: TaskOwnerScope, taskId: string, refs: readonly AttachmentRef[], views: readonly AttachmentView[],
    paths?: Map<string, { path: string; version?: string }>, active = false): Promise<ResolvedAttachmentInput[]> {
    const items = new Map(views.map(item => [item.attachmentId, item]))
    const resolved: ResolvedAttachmentInput[] = []
    for (const ref of refs) {
      const item = items.get(ref.attachmentId)
      if (!item || item.sha256 !== ref.sha256) continue
      const bound = paths?.get(item.attachmentId)
      const readPath = bound?.path ?? (active || !paths ? await this.store.taskReadPath?.(scope, taskId, item.attachmentId) : undefined)
      resolved.push({ attachmentId: item.attachmentId, sha256: item.sha256, displayName: item.displayName, mediaType: item.mediaType, byteLength: item.byteLength, width: item.width, height: item.height, extractionStatus: item.extractionStatus, extractionWarnings: item.warnings, readPath, readVersion: bound?.version,
        originalFile: readPath ? this.selectedOriginals.get(this.selectedOriginalKey(scope, item)) : undefined })
    }
    return resolved
  }

  async resolveTaskInputs(scope: TaskOwnerScope, taskId: string, inputRefs: readonly (AttachmentRef | { kind: string; attachment?: AttachmentRef })[]): Promise<{ attachments: ResolvedAttachmentInput[]; images: Array<ResolvedAttachmentInput & { bytes: Uint8Array }>; digest: string }> {
    const refs = inputRefs.flatMap(ref => 'attachmentId' in ref ? [ref] : ref.kind === 'attachment' && ref.attachment ? [ref.attachment] : [])
    const metadata = await this.store.readTaskMetadata(scope, taskId)
    const paths = await this.store.pool?.describe(scope, taskId, refs, true)
    const attachments = (await this.describeInputs(scope, taskId, refs, metadata.items, paths, true))
      .map(item => ({ ...item, extractedText: metadata.extractionTextById[item.attachmentId] }))
    if (attachments.length !== refs.length) throw new Error('ATTACHMENT_REFERENCE_INVALID')
    const images: Array<ResolvedAttachmentInput & { bytes: Uint8Array }> = []
    let remaining = attachmentImportLimits.maxTotalBytes
    for (const item of attachments) {
      const image = item.mediaType.startsWith('image/')
      if (image && item.byteLength <= Math.min(remaining, attachmentImportLimits.maxFileBytes)) {
        const bytes = await this.store.readTask(scope, taskId, item.attachmentId)
        if (bytes.length !== item.byteLength || createHash('sha256').update(bytes).digest('hex') !== item.sha256) throw new Error('ATTACHMENT_INTEGRITY_MISMATCH')
        images.push({ ...item, bytes })
        remaining -= bytes.length
      } else {
        if (image) item.extractionWarnings = [...(item.extractionWarnings ?? []), '图片超出本轮自动读取预算，未自动发送给模型。']
        if (item.readVersion) continue
        if (item.readPath) {
          const source = await localAttachment(item.readPath)
          if (source.size !== item.byteLength) throw new Error('ATTACHMENT_INTEGRITY_MISMATCH')
          await scanAttachment(source, { expected: item.sha256 })
        } else {
          const bytes = await this.store.readTask(scope, taskId, item.attachmentId)
          if (createHash('sha256').update(bytes).digest('hex') !== item.sha256) throw new Error('ATTACHMENT_INTEGRITY_MISMATCH')
        }
      }
    }
    return { attachments, images, digest: createHash('sha256').update(JSON.stringify(refs)).digest('hex') }
  }

  async plannerMaterialsForDraft(draftId: string, candidates: readonly { attachment: AttachmentRef }[]): Promise<PlannerAttachmentMaterial[]> {
    return this.plannerMaterials(draftId, candidates)
  }

  async resolvePlannerMaterials(scope: TaskOwnerScope, refs: readonly AttachmentRef[]): Promise<PlannerAttachmentMaterial[]> {
    const claim = await this.store.findDraftClaim(scope, refs)
    if (!claim) throw new Error('ATTACHMENT_REFERENCE_INVALID')
    const session = await this.get(scope, claim.sessionId)
    if (!session) throw new Error('ATTACHMENT_REFERENCE_INVALID')
    const items = refs.map(ref => session.attachments.find(item => item.attachmentId === ref.attachmentId && item.sha256 === ref.sha256)!)
    return items.map(item => ({ attachmentId: item.attachmentId, sha256: item.sha256, displayName: item.displayName, mediaType: item.mediaType, byteLength: item.byteLength, summary: item.extractionSummary || `附件 ${item.displayName}（${item.byteLength} bytes，${item.mediaType}）`, warnings: [...item.warnings] }))
  }

  async releaseDraft(draftId: string): Promise<void> { await this.store.releaseDraft(this.currentScope(), draftId) }
  async stop(): Promise<void> { this.epoch++; this.selectedOriginals.clear(); this.wechatPreviews.clear() }

  begin(scope: TaskOwnerScope, target: AttachmentImportTarget): Promise<AttachmentImportSession> { return this.store.begin(scope, target) }
  get(scope: TaskOwnerScope, sessionId: string): Promise<AttachmentImportSession | null> { return this.store.get(scope, sessionId) }
  list(scope: TaskOwnerScope): Promise<AttachmentImportSession[]> { return this.store.list(scope) }

  async importFile(scope: TaskOwnerScope, sessionId: string, operationId: string, path: string, source: AttachmentView['importSource'] = 'picker'): Promise<AttachmentImportResult> {
    if (!operationId) throw new Error('ATTACHMENT_OPERATION_REQUIRED')
    const item = await this.store.importPath(scope, sessionId, path, source)
    const session = await this.require(scope, sessionId)
    return { item, session }
  }

  async importImage(scope: TaskOwnerScope, sessionId: string, operationId: string, bytes: Uint8Array, displayName: string, mediaType: string): Promise<AttachmentImportResult> {
    if (!operationId) throw new Error('ATTACHMENT_OPERATION_REQUIRED')
    const item = await this.store.importBytes(scope, sessionId, bytes, displayName, mediaType, 'paste-image')
    const session = await this.require(scope, sessionId)
    return { item, session }
  }

  async remove(scope: TaskOwnerScope, sessionId: string, attachmentId: string, expectedRevision?: number): Promise<AttachmentImportSession> {
    return this.store.remove(scope, sessionId, attachmentId, expectedRevision)
  }

  cancel(scope: TaskOwnerScope, sessionId: string): Promise<boolean> { return this.store.cancel(scope, sessionId) }

  async validateRefs(scope: TaskOwnerScope, sessionId: string, refs: readonly AttachmentRef[]): Promise<AttachmentView[]> {
    const session = await this.require(scope, sessionId)
    const items = refs.map(ref => session.attachments.find(item => item.attachmentId === ref.attachmentId && item.sha256 === ref.sha256))
    if (items.some(item => !item)) throw new Error('ATTACHMENT_REFERENCE_INVALID')
    return items as AttachmentView[]
  }

  private async require(scope: TaskOwnerScope, sessionId: string): Promise<AttachmentImportSession> {
    const session = await this.store.get(scope, sessionId)
    if (!session) throw new Error('ATTACHMENT_SESSION_NOT_FOUND')
    return session
  }
}
