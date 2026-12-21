import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { AttachmentPool, type AttachmentBusy, type TaskAttachment } from './attachment-pool'
import { attachmentWrites, taskManifest, taskView } from './legacy-attachments'
import { attachmentSourceError, localAttachment, scanAttachment, selectedAttachmentOriginal, verifyLocalAttachment, type LocalAttachment } from './attachment-original'
import { ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES } from '../domain/attachment-extraction'
import { z } from 'zod'
import type { BoundOriginalFile } from '../domain/attachment-input'
import { constants as fsConstants } from 'node:fs'
import { basename, dirname, extname } from 'node:path'
import type { AttachmentImportSession, AttachmentImportTarget, AttachmentRef, AttachmentView } from '../../src/shared/attachment-contracts'
import { attachmentImportSessionSchema, attachmentImportLimits } from '../../src/shared/attachment-contracts'
import type { TaskOwnerScope } from './scope-path'
import { ScopePath } from './scope-path'
import { readJsonWithBackup, writeJsonAtomic } from './atomic-file'
import type { InputSnapshotRef } from '../../src/shared/attachment-contracts'
import type { AttachmentExtractor, AttachmentExtraction } from '../domain/attachment-extraction'
import { attachmentExtractionSchema } from '../domain/attachment-extraction'
import { inspectMediaImage } from './media-image'
import { LEGACY_WORD_MIME } from '../common/legacy-word-format'
import { attachmentAudioVideoType, isAttachmentAudioVideo } from '../../src/shared/attachment-media-formats'
import { assertAttachmentFolderEntry, sameAttachmentFile, type AttachmentFolderEntry } from './attachment-folder'

const MIME: Record<string, string> = { txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }

type InMemoryAttachment = { bytes: Uint8Array; displayName: string; original?: BoundOriginalFile }
const draftSource = z.object({ path: z.string(), identity: z.string(), size: z.number().int().positive(), version: z.string(),
  binding: z.string(), contentHash: z.string().optional() }).strict()
function draftDigest(source: LocalAttachment, id: string) {
  return createHash('sha256').update(JSON.stringify([id, source.path, source.identity, source.size, source.version])).digest('hex')
}

export interface DiscussionFiles {
  path(attachmentId: string): string
  read(attachmentId: string): Promise<Buffer>
}

export interface AttachmentStorePort {
  pool?: AttachmentPool
  withDiscussionFiles<T>(scope: TaskOwnerScope, sessionId: string, files: readonly AttachmentView[],
    check: () => void, use: (files: DiscussionFiles) => Promise<T>): Promise<T>
  copyTaskInputs?(scope: TaskOwnerScope, sourceTaskId: string, taskId: string, snapshot: InputSnapshotRef): Promise<InputSnapshotRef>
  begin(scope: TaskOwnerScope, target: AttachmentImportTarget, now?: number): Promise<AttachmentImportSession>
  get(scope: TaskOwnerScope, sessionId: string): Promise<AttachmentImportSession | null>
  list(scope: TaskOwnerScope): Promise<AttachmentImportSession[]>
  importPath(scope: TaskOwnerScope, sessionId: string, path: string, source: AttachmentView['importSource'], displayName?: string,
    entry?: AttachmentFolderEntry, expected?: { size: number; sha256: string }, snapshot?: boolean): Promise<AttachmentView>
  checkImportSpace?(scope: TaskOwnerScope, sessionId: string, bytes: number): Promise<void>
  importBytes(scope: TaskOwnerScope, sessionId: string, bytes: Uint8Array, displayName: string, mediaType: string, source?: AttachmentView['importSource']): Promise<AttachmentView>
  importFileBatch(scope: TaskOwnerScope, sessionId: string, files: readonly InMemoryAttachment[], validate: () => void): Promise<AttachmentImportSession>
  remove(scope: TaskOwnerScope, sessionId: string, attachmentId: string, expectedRevision?: number): Promise<AttachmentImportSession>
  cancel(scope: TaskOwnerScope, sessionId: string): Promise<boolean>
  read(scope: TaskOwnerScope, sessionId: string, attachmentId: string): Promise<Buffer>
  readExtraction?(scope: TaskOwnerScope, sessionId: string, attachmentId: string): Promise<AttachmentExtraction | null>
  freeze(scope: TaskOwnerScope, taskId: string, sessionId: string, refs: readonly { attachmentId: string; sha256: string }[]): Promise<InputSnapshotRef>
  readTask(scope: TaskOwnerScope, taskId: string, attachmentId: string): Promise<Buffer>
  readTaskRefs(scope: TaskOwnerScope, taskId: string): Promise<AttachmentRef[]>
  sessionReadPath(scope: TaskOwnerScope, sessionId: string, attachmentId: string): Promise<string> | string
  sessionLocalSource?(scope: TaskOwnerScope, sessionId: string, ref: AttachmentRef): Promise<LocalAttachment>
  taskReadPath?(scope: TaskOwnerScope, taskId: string, attachmentId: string): Promise<string> | string
  readTaskMetadata(scope: TaskOwnerScope, taskId: string): Promise<{ items: AttachmentView[]; extractionTextById: Record<string, string> }>
  claimDraft(scope: TaskOwnerScope, draftId: string, sessionId: string, refs: readonly { attachmentId: string; sha256: string }[], revision: number, journalKey: string): Promise<void>
  releaseDraft(scope: TaskOwnerScope, draftId: string): Promise<void>
  readTaskSnapshot(scope: TaskOwnerScope, taskId: string): Promise<InputSnapshotRef | null>
  readDraftClaim(scope: TaskOwnerScope, draftId: string): Promise<{ revision: number; sessionId: string; attachments: Array<{ attachmentId: string; sha256: string }> } | null>
  findDraftClaim(scope: TaskOwnerScope, refs: readonly { attachmentId: string; sha256: string }[]): Promise<{ draftId: string; revision: number; sessionId: string; attachments: Array<{ attachmentId: string; sha256: string }> } | null>
}

export function mimeFor(name: string): string {
  const extension = extname(name).slice(1).toLowerCase()
  return extension === 'doc' ? LEGACY_WORD_MIME : MIME[extension] ?? attachmentAudioVideoType(`.${extension}`) ?? 'application/octet-stream'
}
function clone<T>(value: T): T { return structuredClone(value) }
function verifiedMediaType(bytes: Uint8Array, declared: string): string {
  const type = declared.toLowerCase().split(';')[0].trim()
  const b = bytes
  let actual: string | undefined
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) actual = 'image/png'
  else if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) actual = 'image/jpeg'
  else if (b.length >= 12 && String.fromCharCode(...b.slice(0, 4)) === 'RIFF' && String.fromCharCode(...b.slice(8, 12)) === 'WEBP') actual = 'image/webp'
  if (type.startsWith('image/')) { try { const image = inspectMediaImage(bytes, attachmentImportLimits.maxFileBytes); if (image.mime !== type) throw new Error('ATTACHMENT_IMAGE_SIGNATURE_INVALID'); return image.mime } catch (error) { if ((error as Error).message === 'ATTACHMENT_IMAGE_SIGNATURE_INVALID') throw error; throw new Error('ATTACHMENT_IMAGE_SIGNATURE_INVALID') } }
  if (actual) throw new Error('ATTACHMENT_MEDIA_TYPE_MISMATCH')
  return declared
}

export class AttachmentStore implements AttachmentStorePort {
  private readonly paths: ScopePath
  private readonly writes = attachmentWrites
  readonly pool: AttachmentPool
  constructor(userDataDir: string, private readonly ttlMs = 24 * 60 * 60 * 1000, private readonly extractor?: AttachmentExtractor, busy?: AttachmentBusy) {
    this.paths = new ScopePath(userDataDir)
    this.pool = new AttachmentPool(this.paths, busy)
  }

  async begin(scope: TaskOwnerScope, target: AttachmentImportTarget, now = Date.now()): Promise<AttachmentImportSession> {
    const session: AttachmentImportSession = { schemaVersion: 1, sessionId: `attach-${randomUUID()}`, owner: { ...scope }, target: clone(target), status: 'open', createdAt: now, expiresAt: now + this.ttlMs, attachments: [], revision: 0 }
    await this.save(scope, session)
    return clone(session)
  }

  async get(scope: TaskOwnerScope, sessionId: string): Promise<AttachmentImportSession | null> {
    return readJsonWithBackup(this.paths.attachmentImportManifest(scope, sessionId), value => {
      const parsed = attachmentImportSessionSchema.safeParse(value)
      if (!parsed.success || parsed.data.owner.memberId !== scope.memberId || parsed.data.owner.enterpriseId !== scope.enterpriseId || parsed.data.sessionId !== sessionId) return null
      return parsed.data
    })
  }

  async list(scope: TaskOwnerScope): Promise<AttachmentImportSession[]> {
    let entries: import('node:fs').Dirent[]
    try { entries = await readdir(this.paths.attachmentImportsRoot(scope), { withFileTypes: true }) } catch { return [] }
    const sessions = await Promise.all(entries.filter(entry => entry.isDirectory()).map(entry => this.get(scope, entry.name)))
    return sessions.filter((item): item is AttachmentImportSession => item !== null)
  }

  async checkImportSpace(scope: TaskOwnerScope, _sessionId: string, bytes: number): Promise<void> {
    await this.pool.checkSpace(scope, bytes)
  }

  async importPath(scope: TaskOwnerScope, sessionId: string, path: string, source: AttachmentView['importSource'],
    displayName = basename(path), entry?: AttachmentFolderEntry, expected?: { size: number; sha256: string }, snapshot = false): Promise<AttachmentView> {
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      if (entry) await assertAttachmentFolderEntry(entry)
      const original = entry ? undefined : await lstat(path).catch(attachmentSourceError)
      if (original && !original.isFile()) throw new Error('ATTACHMENT_NOT_REGULAR_FILE')
      handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)).catch(error => {
        if (entry && error.code === 'ENOENT') throw error
        return attachmentSourceError(error)
      })
      const info = await handle.stat()
      if (!info.isFile()) throw new Error('ATTACHMENT_NOT_REGULAR_FILE')
      if ((original && !sameAttachmentFile(info, original)) || (entry && (!sameAttachmentFile(info, entry.identity) || info.nlink !== 1))) {
        throw new Error(entry ? 'ATTACHMENT_FOLDER_CHANGED' : 'ATTACHMENT_SOURCE_CHANGED')
      }
      if (info.size <= 0) throw new Error('ATTACHMENT_EMPTY')
      if (!snapshot && !expected && await selectedAttachmentOriginal(path)) {
        const local = await localAttachment(path)
        if (!sameAttachmentFile(info, await lstat(path))) throw new Error('ATTACHMENT_SOURCE_CHANGED')
        if (entry) await assertAttachmentFolderEntry(entry)
        return await this.registerLocal(scope, sessionId, local, displayName, source)
      }
      if (info.size > attachmentImportLimits.maxFileBytes) throw new Error('ATTACHMENT_TOO_LARGE')
      const chunks: Buffer[] = []
      let total = 0
      const limit = attachmentImportLimits.maxFileBytes + 1
      while (total < limit) {
        const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, limit - total))
        const result = await handle.read(buffer, 0, buffer.length, total)
        if (result.bytesRead <= 0) break
        chunks.push(buffer.subarray(0, result.bytesRead))
        total += result.bytesRead
        if (result.bytesRead < buffer.length) break
      }
      const after = await handle.stat()
      if (!sameAttachmentFile(info, after) || total > attachmentImportLimits.maxFileBytes) throw new Error('ATTACHMENT_SOURCE_CHANGED')
      if (entry) await assertAttachmentFolderEntry(entry)
      if (total <= 0) throw new Error('ATTACHMENT_EMPTY')
      const bytes = Buffer.concat(chunks, total)
      if (expected && (total !== expected.size || createHash('sha256').update(bytes).digest('hex') !== expected.sha256.toLowerCase())) {
        throw new Error('ATTACHMENT_SOURCE_CHANGED')
      }
      const selected = !snapshot && !expected && basename(path) === displayName ? await selectedAttachmentOriginal(path) : undefined
      const bound = selected && sameAttachmentFile(info, await lstat(path)) ? selected : undefined
      return await this.importBuffer(scope, sessionId, bytes, displayName, mimeFor(displayName), source, bound)
    } catch (error) {
      if (['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new Error('ATTACHMENT_DISK_FULL')
      if (entry && (error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('ATTACHMENT_FOLDER_CHANGED')
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new Error('ATTACHMENT_NOT_REGULAR_FILE')
      throw error
    } finally { await handle?.close().catch(() => undefined) }
  }

  private sourceFile(scope: TaskOwnerScope, session: string, id: string) {
    return this.paths.attachmentBlobFile(scope, session, id) + '.reference.json'
  }

  private async draftLocal(scope: TaskOwnerScope, session: string, item: AttachmentView) {
    const source = await readJsonWithBackup(this.sourceFile(scope, session, item.attachmentId), value => draftSource.safeParse(value).data ?? null)
    if (!source || source.size !== item.byteLength || draftDigest(source, item.attachmentId) !== source.binding ||
      (source.contentHash ?? source.binding) !== item.sha256) throw new Error('ATTACHMENT_REFERENCE_INVALID')
    await verifyLocalAttachment(source)
    return source
  }

  private registerLocal(scope: TaskOwnerScope, sessionId: string, local: LocalAttachment, name: string, source: AttachmentView['importSource']) {
    return this.writes.run(this.paths.scopeKey(scope), async () => {
      const session = await this.get(scope, sessionId)
      if (!session || session.status !== 'open' || session.expiresAt <= Date.now()) throw new Error('ATTACHMENT_SESSION_EXPIRED')
      if (session.attachments.length >= attachmentImportLimits.maxFiles) throw new Error('ATTACHMENT_TOTAL_TOO_LARGE')
      const attachmentId = `att-${randomUUID()}`
      const mediaType = mimeFor(name)
      const binding = draftDigest(local, attachmentId)
      const media = isAttachmentAudioVideo(mediaType)
      const image = mediaType.startsWith('image/')
      const extract = !media && local.size <= ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES
      let item: AttachmentView = { attachmentId, displayName: name.slice(0, 255), mediaType, byteLength: local.size,
        sha256: binding, importSource: source, localReference: true, warnings: [],
        extractionStatus: media || image ? 'not-required' : extract ? 'pending' : 'unsupported' }
      const file = this.sourceFile(scope, sessionId, attachmentId)
      try {
        if (extract) item = (await this.prepareLocal(scope, sessionId, item, local)).item
        await verifyLocalAttachment(local)
        await writeJsonAtomic(file, { ...local, binding, contentHash: extract ? item.sha256 : undefined }, { backup: false })
        session.attachments.push(item)
        session.revision++
        await this.saveUnlocked(scope, session)
      } catch (error) {
        await Promise.allSettled([file, this.paths.attachmentExtractionFile(scope, sessionId, attachmentId)].map(path => rm(path, { force: true })))
        throw error
      }
      return item
    })
  }

  private async prepareLocal(scope: TaskOwnerScope, sessionId: string, draft: AttachmentView, source: LocalAttachment) {
    const image = draft.mediaType.startsWith('image/')
    const media = isAttachmentAudioVideo(draft.mediaType)
    const capture = !media && source.size <= (image ? attachmentImportLimits.maxFileBytes : ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES)
    const { sha256, bytes } = await scanAttachment(source, { capture })
    const item = { ...draft, sha256 }
    if (bytes) verifiedMediaType(bytes, item.mediaType)
    if (image && bytes) {
      const { width, height } = inspectMediaImage(bytes, attachmentImportLimits.maxFileBytes)
      Object.assign(item, { width, height })
    }
    let extraction: AttachmentExtraction | undefined
    if (!media && !bytes) extraction = { status: 'unsupported', text: '', warnings: [image ? '图片过大，不自动发送给模型。' : '超过 20 MiB 的文档不自动提取内容。'] }
    else if (bytes && this.extractor) {
      try { extraction = await this.extractor(item.mediaType, bytes) }
      catch { extraction = { status: 'failed', text: '', warnings: ['提取失败'] } }
    }
    if (extraction) {
      item.extractionStatus = extraction.status
      item.extractionSummary = extraction.text.slice(0, 2000)
      item.warnings = extraction.warnings.slice(0, 32)
      await writeJsonAtomic(this.paths.attachmentExtractionFile(scope, sessionId, item.attachmentId), { ...extraction, text: extraction.text.slice(0, 100000), warnings: item.warnings }, { backup: false })
    }
    return { item, source }
  }

  async importBytes(scope: TaskOwnerScope, sessionId: string, bytes: Uint8Array, displayName: string, mediaType: string, source: AttachmentView['importSource'] = 'paste-image'): Promise<AttachmentView> {
    if (bytes.byteLength <= 0) throw new Error('ATTACHMENT_EMPTY')
    if (bytes.byteLength > attachmentImportLimits.maxFileBytes) throw new Error('ATTACHMENT_TOO_LARGE')
    return this.importBuffer(scope, sessionId, Buffer.from(bytes), displayName, mediaType, source)
  }

  private async importBuffer(scope: TaskOwnerScope, sessionId: string, bytes: Buffer, displayName: string, mediaType: string, source: AttachmentView['importSource'], original?: BoundOriginalFile): Promise<AttachmentView> {
    const { attachments } = await this.commitImport(scope, sessionId, [{ bytes, displayName, mediaType, original }], source)
    return attachments.at(-1)!
  }

  importFileBatch(scope: TaskOwnerScope, sessionId: string, files: readonly InMemoryAttachment[], validate: () => void): Promise<AttachmentImportSession> {
    return this.commitImport(scope, sessionId, files.map(file => ({ ...file, mediaType: mimeFor(file.displayName) })), 'picker', validate)
  }

  private async commitImport(scope: TaskOwnerScope, sessionId: string, files: readonly (InMemoryAttachment & { mediaType: string })[], source: AttachmentView['importSource'], validate?: () => void): Promise<AttachmentImportSession> {
    return this.writes.run(this.paths.scopeKey(scope), async () => {
      validate?.()
      const session = await this.get(scope, sessionId)
      if (!session || session.status !== 'open' || session.expiresAt <= Date.now()) throw new Error('ATTACHMENT_SESSION_EXPIRED')
      if (!files.length || files.some(file => !file.bytes.byteLength)) throw new Error('ATTACHMENT_EMPTY')
      if (files.some(file => file.bytes.byteLength > attachmentImportLimits.maxFileBytes)) throw new Error('ATTACHMENT_TOO_LARGE')
      const total = files.reduce((sum, file) => sum + file.bytes.byteLength, 0)
      if (session.attachments.length + files.length > attachmentImportLimits.maxFiles || session.attachments.reduce((n, item) => n + (item.localReference ? 0 : item.byteLength), total) > attachmentImportLimits.maxTotalBytes) throw new Error('ATTACHMENT_TOTAL_TOO_LARGE')
      if (validate) await this.checkImportSpace(scope, sessionId, total)
      const verified = files.map(file => ({ ...file, mediaType: verifiedMediaType(file.bytes, file.mediaType) }))
      const staged: string[] = []
      const added: string[] = []
      try {
        for (const { bytes, displayName, mediaType, original } of verified) {
          validate?.()
          const attachmentId = `att-${randomUUID()}`
          const sha256 = createHash('sha256').update(bytes).digest('hex')
          let extraction: AttachmentExtraction | undefined
          if (isAttachmentAudioVideo(mediaType)) extraction = { status: 'not-required', text: '', warnings: [] }
          else if (this.extractor) {
            try { extraction = await this.extractor(mediaType, bytes) } catch { extraction = { status: 'failed', text: '', warnings: ['提取失败'] } }
          }
          validate?.()
          const image = mediaType.startsWith('image/') ? inspectMediaImage(bytes, attachmentImportLimits.maxFileBytes) : undefined
          const item: AttachmentView = { attachmentId, displayName: displayName.slice(0, 255) || 'attachment', mediaType: mediaType.slice(0, 128) || 'application/octet-stream', byteLength: bytes.length, sha256, importSource: source, extractionStatus: extraction?.status ?? 'pending', warnings: extraction?.warnings ?? [], width: image?.width, height: image?.height }
          await this.pool.add(scope, sessionId, session.expiresAt, item, bytes, original)
          added.push(attachmentId)
          if (extraction) {
            const bounded = { ...extraction, text: extraction.text.slice(0, 100000), warnings: extraction.warnings.slice(0, 32) }
            const extractionPath = this.paths.attachmentExtractionFile(scope, sessionId, attachmentId)
            staged.push(extractionPath)
            await writeJsonAtomic(extractionPath, bounded, { backup: false })
            item.extractionSummary = bounded.text.slice(0, 2000)
          }
          session.attachments.push(item)
        }
        validate?.()
        if (session.expiresAt <= Date.now()) throw new Error('ATTACHMENT_SESSION_EXPIRED')
        session.revision += 1
        await this.saveUnlocked(scope, session)
        return clone(session)
      } catch (error) {
        await Promise.allSettled(staged.map(path => rm(path, { force: true })))
        await Promise.allSettled(added.map(id => this.pool.release(scope, { session: sessionId, id })))
        if (['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new Error('ATTACHMENT_DISK_FULL')
        throw error
      }
    })
  }

  async remove(scope: TaskOwnerScope, sessionId: string, attachmentId: string, expectedRevision?: number): Promise<AttachmentImportSession> {
    return this.writes.run(this.paths.scopeKey(scope), async () => {
      const session = await this.get(scope, sessionId)
      if (!session) throw new Error('ATTACHMENT_SESSION_NOT_FOUND')
      if (session.status === 'claimed') throw new Error('ATTACHMENT_SESSION_CLAIMED')
      if (expectedRevision !== undefined && expectedRevision !== session.revision) throw new Error('ATTACHMENT_REVISION_CONFLICT')
      if (!session.attachments.some(item => item.attachmentId === attachmentId)) return clone(session)
      session.attachments = session.attachments.filter(item => item.attachmentId !== attachmentId)
      session.revision += 1
      await rm(this.paths.attachmentBlobFile(scope, sessionId, attachmentId), { force: true })
      await this.saveUnlocked(scope, session)
      await rm(this.sourceFile(scope, sessionId, attachmentId), { force: true })
      await this.pool.release(scope, { session: sessionId, id: attachmentId })
      return clone(session)
    })
  }

  async withDiscussionFiles<T>(scope: TaskOwnerScope, sessionId: string, files: readonly AttachmentView[],
    check: () => void, use: (files: DiscussionFiles) => Promise<T>): Promise<T> {
    check()
    const turnId = `discussion-${randomUUID()}`
    const dir = this.paths.attachmentImportDir(scope, turnId)
    const path = (id: string) => this.paths.attachmentBlobFile(scope, turnId, id)
    await this.checkImportSpace(scope, sessionId, files.reduce((sum, item) => sum + item.byteLength, 0))
    await mkdir(dir, { mode: 0o700 })
    try {
      for (const item of files) {
        check()
        const bytes = await this.read(scope, sessionId, item.attachmentId)
        check()
        if (bytes.length !== item.byteLength || createHash('sha256').update(bytes).digest('hex') !== item.sha256) {
          throw new Error('ATTACHMENT_INTEGRITY_MISMATCH')
        }
        const target = path(item.attachmentId)
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, bytes, { flag: 'wx', mode: 0o600 })
      }
      check()
      return await use({ path, read: id => readFile(path(id)) })
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  }

  async cancel(scope: TaskOwnerScope, sessionId: string): Promise<boolean> {
    return this.writes.run(this.paths.scopeKey(scope), async () => {
      const session = await this.get(scope, sessionId)
      if (!session) return false
      if (session.status === 'claimed') return true
      session.status = 'cancelled'
      await this.saveUnlocked(scope, session)
      for (const item of session.attachments) if (item.localReference) await rm(this.sourceFile(scope, sessionId, item.attachmentId), { force: true })
      await this.pool.release(scope, { session: sessionId })
      return true
    })
  }

  async read(scope: TaskOwnerScope, sessionId: string, attachmentId: string): Promise<Buffer> {
    const session = await this.get(scope, sessionId)
    const item = session?.attachments.find(candidate => candidate.attachmentId === attachmentId)
    if (!item) throw new Error('ATTACHMENT_NOT_FOUND')
    if (item.byteLength > attachmentImportLimits.maxFileBytes) throw new Error('ATTACHMENT_TOO_LARGE')
    if (item.localReference) {
      const source = await this.draftLocal(scope, sessionId, item)
      const { bytes } = await scanAttachment(source, { capture: true, expected: source.contentHash })
      verifiedMediaType(bytes!, item.mediaType)
      return bytes!
    }
    const bytes = await readFile(await this.sessionReadPath(scope, sessionId, attachmentId))
    if (bytes.length !== item.byteLength || createHash('sha256').update(bytes).digest('hex') !== item.sha256) throw new Error('ATTACHMENT_INTEGRITY_MISMATCH')
    return bytes
  }

  async readExtraction(scope: TaskOwnerScope, sessionId: string, attachmentId: string): Promise<AttachmentExtraction | null> {
    const draft = (await this.get(scope, sessionId))?.attachments.find(item => item.attachmentId === attachmentId)
    if (draft?.localReference) await this.draftLocal(scope, sessionId, draft)
    return readJsonWithBackup(this.paths.attachmentExtractionFile(scope, sessionId, attachmentId), value => {
      const result = attachmentExtractionSchema.safeParse(value)
      return result.success ? result.data : null
    })
  }

  async freeze(scope: TaskOwnerScope, taskId: string, sessionId: string, refs: readonly { attachmentId: string; sha256: string }[]): Promise<InputSnapshotRef> {
    return this.writes.run(this.paths.scopeKey(scope), async () => {
      const session = await this.get(scope, sessionId)
      if (!session || session.status === 'cancelled' || session.expiresAt <= Date.now()) throw new Error('ATTACHMENT_SESSION_EXPIRED')
      if (session.target.kind === 'conversation' && session.target.taskId !== taskId) throw new Error('ATTACHMENT_TARGET_MISMATCH')
      const selected = refs.map(ref => session.attachments.find(item => item.attachmentId === ref.attachmentId && item.sha256 === ref.sha256))
      if (selected.some(item => !item)) throw new Error('ATTACHMENT_REFERENCE_INVALID')
      const local = []
      for (const item of selected) if (item?.localReference) {
        const source = await this.draftLocal(scope, sessionId, item)
        local.push(source.contentHash ? { item, source } : await this.prepareLocal(scope, sessionId, item, source))
      }
      const byId = new Map(local.map(entry => [entry.item.attachmentId, entry]))
      const normalized = refs.map(ref => ({ attachmentId: ref.attachmentId, sha256: byId.get(ref.attachmentId)?.item.sha256 ?? ref.sha256 }))
      const prior = await taskManifest(this.paths, scope, taskId, true)
      const existing = prior?.snapshot ?? prior?.snapshots?.at(-1)
      if (existing && JSON.stringify(existing.attachments) === JSON.stringify(normalized)) return existing
      const snapshotId = `snapshot-${randomUUID()}`
      const journal = this.paths.attachmentJournalFile(scope, `${taskId}-${snapshotId}`)
      const journalEntry = { schemaVersion: 1, status: 'prepared', kind: 'task', ledgerRecovery: true, taskId, sessionId, snapshotId, attachments: normalized }
      await writeJsonAtomic(journal, journalEntry)
      const bindings: TaskAttachment[] = []
      const metadata: AttachmentView[] = []
      const extractionTextById: Record<string, string> = {}
      for (const draft of selected as AttachmentView[]) {
        const prepared = byId.get(draft.attachmentId)
        const item = prepared?.item ?? draft
        if (prepared) bindings.push({ ...prepared, kind: 'local' })
        else {
          if (item.byteLength > attachmentImportLimits.maxFileBytes) throw new Error('ATTACHMENT_TOO_LARGE')
          const source = await localAttachment(await this.sessionReadPath(scope, sessionId, item.attachmentId))
          bindings.push({ item, source, kind: 'session' })
        }
        metadata.push(taskView(item))
        try {
          const extraction = JSON.parse(await readFile(this.paths.attachmentExtractionFile(scope, sessionId, item.attachmentId), 'utf8')) as AttachmentExtraction
          if (typeof extraction.text === 'string') extractionTextById[item.attachmentId] = extraction.text.slice(0, 100000)
          const extractionPath = this.paths.attachmentTaskExtractionFile(scope, taskId, item.attachmentId)
          await mkdir(extractionPath.replace(/[/\\][^/\\]+$/, ''), { recursive: true })
          await writeJsonAtomic(extractionPath, extraction)
        } catch { /* extraction is optional */ }
      }
      const inputDigest = createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
      const snapshot: InputSnapshotRef = { snapshotId, attachments: normalized, inputDigest }
      await mkdir(this.paths.attachmentTaskDir(scope, taskId), { recursive: true })
      const snapshots = [...(prior?.snapshots ?? (prior?.snapshot ? [prior.snapshot] : [])), snapshot]
      const mergedItems = [...(prior?.items ?? []), ...metadata].filter((item, index, all) => all.findIndex(candidate => candidate.attachmentId === item.attachmentId && candidate.sha256 === item.sha256) === index)
      const mergedText = { ...(prior?.extractionTextById ?? {}), ...extractionTextById }
      const next = { snapshot, snapshots, items: mergedItems, extractionTextById: mergedText }
      await this.pool.bindTask(scope, taskId, bindings, () => writeJsonAtomic(this.paths.attachmentTaskManifest(scope, taskId),
        next, { durable: true }), { prior, next })
      // The task manifest is the commit point. A failed journal update cannot undo a published snapshot.
      await writeJsonAtomic(journal, { ...journalEntry, status: 'committed', snapshot }).catch(() => undefined)
      return snapshot
    })
  }

  /** Copy only confirmed input bytes, never artifacts or an expiring import session. */
  async copyTaskInputs(scope: TaskOwnerScope, sourceTaskId: string, taskId: string, snapshot: InputSnapshotRef): Promise<InputSnapshotRef> {
    return this.writes.run(this.paths.scopeKey(scope), async () => {
      const metadata = await this.readTaskMetadata(scope, sourceTaskId)
      const prior = await taskManifest(this.paths, scope, taskId, true)
      if (prior && ((prior.snapshots?.length ?? 1) !== 1 ||
        JSON.stringify((prior.snapshot ?? prior.snapshots?.[0])?.attachments) !== JSON.stringify(snapshot.attachments))) {
        throw new Error('ATTACHMENT_TARGET_MISMATCH')
      }
      const bindings: TaskAttachment[] = []
      const items: AttachmentView[] = []
      const extractionTextById: Record<string, string> = {}
      for (const ref of snapshot.attachments) {
        const item = metadata.items.find(item => item.attachmentId === ref.attachmentId && item.sha256 === ref.sha256)
        if (!item) throw new Error('ATTACHMENT_REFERENCE_INVALID')
        const source = await localAttachment(await this.taskReadPath(scope, sourceTaskId, ref.attachmentId))
        if (source.size !== item.byteLength) throw new Error('ATTACHMENT_INTEGRITY_MISMATCH')
        bindings.push({ item, source, kind: 'fixed' })
        items.push(taskView(item))
        if (metadata.extractionTextById[ref.attachmentId] !== undefined) extractionTextById[ref.attachmentId] = metadata.extractionTextById[ref.attachmentId]
      }
      const copied: InputSnapshotRef = { ...clone(snapshot), snapshotId: `snapshot-${randomUUID()}` }
      const next = { snapshot: copied, snapshots: [copied], items, extractionTextById }
      await this.pool.bindTask(scope, taskId, bindings, () => writeJsonAtomic(this.paths.attachmentTaskManifest(scope, taskId),
        next, { durable: true }), { prior, next })
      return copied
    })
  }

  async readTask(scope: TaskOwnerScope, taskId: string, attachmentId: string): Promise<Buffer> {
    const source = await localAttachment(await this.taskReadPath(scope, taskId, attachmentId))
    if (source.size > attachmentImportLimits.maxFileBytes) throw new Error('ATTACHMENT_TOO_LARGE')
    const ref = (await this.readTaskRefs(scope, taskId)).find(item => item.attachmentId === attachmentId)
    if (!ref) throw new Error('ATTACHMENT_REFERENCE_INVALID')
    return (await scanAttachment(source, { capture: true, expected: ref.sha256 })).bytes!
  }

  async readTaskRefs(scope: TaskOwnerScope, taskId: string): Promise<AttachmentRef[]> {
    const data = await taskManifest(this.paths, scope, taskId)
    return (data?.snapshots ?? (data?.snapshot ? [data.snapshot] : [])).flatMap(snapshot => snapshot.attachments)
  }

  async sessionReadPath(scope: TaskOwnerScope, sessionId: string, attachmentId: string): Promise<string> {
    const item = (await this.get(scope, sessionId))?.attachments.find(candidate => candidate.attachmentId === attachmentId)
    if (!item) throw new Error('ATTACHMENT_NOT_FOUND')
    if (item.localReference) return (await this.draftLocal(scope, sessionId, item)).path
    return this.pool.resolve(scope, { session: sessionId }, item, this.paths.attachmentBlobFile(scope, sessionId, attachmentId))
  }
  async sessionLocalSource(scope: TaskOwnerScope, sessionId: string, ref: AttachmentRef): Promise<LocalAttachment> {
    const session = await this.get(scope, sessionId)
    const item = session?.status === 'open' && session.expiresAt > Date.now() && session.attachments.find(candidate =>
      candidate.localReference && candidate.attachmentId === ref.attachmentId && candidate.sha256 === ref.sha256)
    if (!item) throw new Error('ATTACHMENT_REFERENCE_INVALID')
    return this.draftLocal(scope, sessionId, item)
  }
  async taskReadPath(scope: TaskOwnerScope, taskId: string, attachmentId: string): Promise<string> {
    const item = (await this.readTaskRefs(scope, taskId)).find(candidate => candidate.attachmentId === attachmentId)
    if (!item) throw new Error('ATTACHMENT_REFERENCE_INVALID')
    return this.pool.resolve(scope, { task: taskId }, item, this.paths.attachmentTaskBlob(scope, taskId, attachmentId))
  }

  async readTaskSnapshot(scope: TaskOwnerScope, taskId: string): Promise<InputSnapshotRef | null> {
    const data = await taskManifest(this.paths, scope, taskId)
    return data?.snapshot ?? data?.snapshots?.at(-1) ?? null
  }

  async readTaskMetadata(scope: TaskOwnerScope, taskId: string): Promise<{ items: AttachmentView[]; extractionTextById: Record<string, string> }> {
    const data = await taskManifest(this.paths, scope, taskId)
    return { items: data?.items ?? [], extractionTextById: data?.extractionTextById ?? {} }
  }

  async claimDraft(scope: TaskOwnerScope, draftId: string, sessionId: string, refs: readonly { attachmentId: string; sha256: string }[], revision: number, journalKey: string): Promise<void> {
    await this.writes.run(this.paths.scopeKey(scope), async () => {
      const existing = await this.readDraftClaim(scope, draftId)
      const normalized = refs.map(ref => ({ attachmentId: ref.attachmentId, sha256: ref.sha256 }))
      if (existing && existing.revision === revision && JSON.stringify(existing.attachments) === JSON.stringify(normalized)) return
      const session = await this.get(scope, sessionId)
      if (!session || session.status === 'cancelled' || session.expiresAt <= Date.now()) throw new Error('ATTACHMENT_SESSION_EXPIRED')
      if (normalized.some(ref => !session.attachments.some(item => item.attachmentId === ref.attachmentId && item.sha256 === ref.sha256))) throw new Error('ATTACHMENT_REFERENCE_INVALID')
      const journal = this.paths.attachmentJournalFile(scope, journalKey)
      await writeJsonAtomic(journal, { schemaVersion: 1, status: 'prepared', kind: 'draft', draftId, sessionId, revision, attachments: normalized })
      await mkdir(this.paths.attachmentDraftManifest(scope, draftId).replace(/[/\\][^/\\]+$/, ''), { recursive: true })
      await writeJsonAtomic(this.paths.attachmentDraftManifest(scope, draftId), { schemaVersion: 1, revision, sessionId, attachments: normalized })
      await writeJsonAtomic(journal, { schemaVersion: 1, status: 'committed', kind: 'draft', draftId, sessionId, revision, attachments: normalized })
      session.status = 'claimed'
      await this.saveUnlocked(scope, session)
    })
  }

  async releaseDraft(scope: TaskOwnerScope, draftId: string): Promise<void> {
    await rm(this.paths.attachmentDraftManifest(scope, draftId), { force: true })
  }

  async readDraftClaim(scope: TaskOwnerScope, draftId: string) {
    try { return JSON.parse(await readFile(this.paths.attachmentDraftManifest(scope, draftId), 'utf8')) as { revision: number; sessionId: string; attachments: Array<{ attachmentId: string; sha256: string }> } } catch { return null }
  }

  async findDraftClaim(scope: TaskOwnerScope, refs: readonly { attachmentId: string; sha256: string }[]) {
    let entries: import('node:fs').Dirent[]
    try { entries = await readdir(this.paths.attachmentDraftsRoot(scope), { withFileTypes: true }) } catch { return null }
    const normalized = JSON.stringify(refs)
    for (const entry of entries.filter(item => item.isFile() && item.name.endsWith('.json'))) {
      const draftId = entry.name.slice(0, -5)
      const claim = await this.readDraftClaim(scope, draftId)
      if (claim && JSON.stringify(claim.attachments) === normalized) return { draftId, ...claim }
    }
    return null
  }

  private async save(scope: TaskOwnerScope, session: AttachmentImportSession): Promise<void> { await this.writes.run(this.paths.scopeKey(scope), () => this.saveUnlocked(scope, session)) }
  private async saveUnlocked(scope: TaskOwnerScope, session: AttachmentImportSession): Promise<void> { await mkdir(this.paths.attachmentImportDir(scope, session.sessionId), { recursive: true }); await writeJsonAtomic(this.paths.attachmentImportManifest(scope, session.sessionId), session) }
}
