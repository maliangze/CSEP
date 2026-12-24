import { documentPreviewRequestSchema, readableDocumentPreviewRequestSchema, supportsDocumentPreview, type DocumentPreview, type DocumentPreviewContent, type DocumentPreviewRequest, type ReadableDocumentPreviewRequest } from '../../src/shared/document-preview'
import type { AttachmentPreviewRequest, WechatShareFilePreviewRequest } from '../../src/shared/attachment-contracts'
import type { FinalDeliveryFile } from '../domain/arrangement-delivery'
import type { TaskOwnerScope } from '../data/scope-path'
import { AppError } from '../errors/app-error'
import { requireScope, type ScopeSource } from './scope-guard'

interface Options {
  scope: ScopeSource
  getDelivery(scope: TaskOwnerScope, taskId: string, nodeId: string, deliverableId: string): Promise<{ status: string; file: FinalDeliveryFile; workspace: string } | null>
  getDeliveryPath(scope: TaskOwnerScope, taskId: string, nodeId: string, deliverableId: string): Promise<string | null>
  getConversationPath?(scope: TaskOwnerScope, taskId: string, fileId: string): Promise<string | null>
  openFileDirectory(filePath: string): Promise<void>
  read(scope: TaskOwnerScope, taskId: string, file: FinalDeliveryFile, workspace: string): Promise<{ bytes: Uint8Array; source: DocumentPreview['source'] }>
  readConversation?(scope: TaskOwnerScope, taskId: string, fileId: string): Promise<{ name: string; format: string; version: string; bytes: Uint8Array; source?: 'arrangement-output' } | null>
  readAttachment?(taskId: string, attachmentId: string, sha256: string): Promise<{ name: string; format: string; version: string; bytes: Uint8Array }>
  readAttachmentPreview?(input: AttachmentPreviewRequest): Promise<{ name: string; format: string; version: string; bytes: Uint8Array; validate(): Promise<void> }>
  readWechatDocument?(input: WechatShareFilePreviewRequest): Promise<{ name: string; format: string; version: string; bytes: Uint8Array; validate(): Promise<void> }>
  writeCopy?(path: string, bytes: Uint8Array, format: string): Promise<void>
  render(format: string, bytes: Uint8Array, validate: () => void): Promise<DocumentPreviewContent>
  stop?: () => void
}

const version = (file: FinalDeliveryFile) => file.snapshot?.sha256 ?? file.sha256
const CACHE_BYTES = 32 * 1024 * 1024

export class DocumentPreviewService {
  private epoch = 0
  private cacheBytes = 0
  private readonly cache = new Map<string, { content: DocumentPreviewContent; size: number }>()
  private readonly pending = new Map<string, Promise<DocumentPreviewContent>>()
  constructor(private readonly options: Options) {}

  clear(): void {
    this.epoch++
    this.cache.clear()
    this.cacheBytes = 0
    this.pending.clear()
    this.options.stop?.()
  }

  async preview(raw: ReadableDocumentPreviewRequest): Promise<DocumentPreview> {
    const input = readableDocumentPreviewRequestSchema.parse(raw)
    const scope = requireScope(this.options.scope), epoch = this.epoch
    const assert = () => {
      const current = requireScope(this.options.scope)
      if (epoch !== this.epoch || current.memberId !== scope.memberId || current.enterpriseId !== scope.enterpriseId) throw new AppError('AUTH_REQUIRED')
    }
    const wechat = 'wechatPreviewId' in input
    if (wechat || 'attachmentId' in input) {
      const file = await (wechat ? this.options.readWechatDocument?.(input) : this.options.readAttachmentPreview?.(input))
      assert()
      if (!file) throw new AppError('NOT_FOUND')
      const content = await this.convert(JSON.stringify([scope, input, file.format, file.version]), file.format, file.bytes, assert, !wechat)
      await file.validate()
      assert()
      return { name: file.name, format: file.format, version: file.version, source: 'attachment', content }
    }
    if ('fileId' in input) {
      const read = async () => {
        try {
          const file = await this.options.readConversation?.(scope, input.taskId, input.fileId)
          assert()
          if (!file) throw new AppError('NOT_FOUND', { feedback: { reason: 'preview-output-unavailable' } })
          if (!supportsDocumentPreview(file.format)) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'preview-format-unsupported' } })
          return file
        } catch (error) {
          assert()
          if (error instanceof AppError) throw error
          throw new AppError('NOT_FOUND', { feedback: { reason: 'preview-output-unreadable' }, cause: error })
        }
      }
      const file = await read()
      const key = JSON.stringify([scope, input, file.format, file.version])
      const content = await this.convert(key, file.format, file.bytes, assert)
      const current = await read()
      if (current.version !== file.version || current.name !== file.name || current.format !== file.format) {
        throw new AppError('INVALID_STATE', { feedback: { reason: 'preview-output-changed' } })
      }
      return { name: file.name, format: file.format, version: file.version, source: file.source ?? 'conversation-file', content }
    }
    const delivery = await this.options.getDelivery(scope, input.taskId, input.nodeId, input.deliverableId)
    assert()
    if (!delivery || delivery.status !== 'completed') throw new AppError('NOT_FOUND', { feedback: { reason: 'preview-delivery-pending' } })
    const { file, workspace } = delivery
    if (!supportsDocumentPreview(file.format) || file.sourceArtifact) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'preview-format-unsupported' } })
    let local: Awaited<ReturnType<Options['read']>>
    try { local = await this.options.read(scope, input.taskId, file, workspace) }
    catch (cause) { assert(); throw new AppError('NOT_FOUND', { feedback: { reason: 'preview-delivery-unreadable' }, cause }) }
    assert()
    const key = JSON.stringify([scope, input, file.format, version(file)])
    const content = await this.convert(key, file.format, local.bytes, assert)
    const current = await this.options.getDelivery(scope, input.taskId, input.nodeId, input.deliverableId)
    assert()
    if (!current || current.status !== 'completed' || version(current.file) !== version(file) || current.file.nodeRunId !== file.nodeRunId) {
      throw new AppError('INVALID_STATE', { feedback: { reason: 'preview-delivery-changed' } })
    }
    return { name: file.path.split(/[\\/]/).pop() || file.id, format: file.format, version: version(file), source: local.source, content }
  }

  async openDirectory(raw: DocumentPreviewRequest): Promise<void> {
    const input = documentPreviewRequestSchema.parse(raw)
    if ('attachmentId' in input) throw new AppError('INVALID_ARGUMENT')
    const scope = requireScope(this.options.scope), epoch = this.epoch
    const assert = () => {
      const current = requireScope(this.options.scope)
      if (epoch !== this.epoch || current.memberId !== scope.memberId || current.enterpriseId !== scope.enterpriseId) throw new AppError('AUTH_REQUIRED')
    }
    try {
      const filePath = 'fileId' in input
        ? await this.options.getConversationPath?.(scope, input.taskId, input.fileId)
        : await this.options.getDeliveryPath(scope, input.taskId, input.nodeId, input.deliverableId)
      assert()
      if (!filePath) throw new AppError('INTERNAL_ERROR')
      await this.options.openFileDirectory(filePath)
    } catch (error) {
      assert()
      if (error instanceof AppError) throw error
      throw new AppError('INTERNAL_ERROR', { cause: error })
    }
    assert()
  }

  async saveCopy(raw: DocumentPreviewRequest, choose: (name: string, format: string) => Promise<string | null>): Promise<boolean> {
    const input = documentPreviewRequestSchema.parse(raw)
    const scope = requireScope(this.options.scope), epoch = this.epoch
    const assert = () => {
      const current = requireScope(this.options.scope)
      if (epoch !== this.epoch || current.memberId !== scope.memberId || current.enterpriseId !== scope.enterpriseId) throw new AppError('AUTH_REQUIRED')
    }
    const file = 'attachmentId' in input ? await this.options.readAttachment?.(input.taskId, input.attachmentId, input.sha256)
      : 'fileId' in input ? await this.options.readConversation?.(scope, input.taskId, input.fileId)
        : await this.options.getDelivery(scope, input.taskId, input.nodeId, input.deliverableId).then(async delivery => {
          assert()
          if (delivery?.status !== 'completed' || delivery.file.sourceArtifact || !['doc', 'docx'].includes(delivery.file.format.toLowerCase())) return null
          const { bytes } = await this.options.read(scope, input.taskId, delivery.file, delivery.workspace)
          return { name: delivery.file.path.split(/[\\/]/).pop() ?? 'document', format: delivery.file.format, bytes }
        })
    assert()
    const format = file?.format.toLowerCase()
    if (!file || (format !== 'doc' && format !== 'docx') || !this.options.writeCopy) throw new AppError('NOT_FOUND', { feedback: { reason: 'preview-word-copy-unavailable' } })
    const name = file.name.split(/[\\/]/).pop()?.replace(/[<>:"|?*]/g, '_') || 'document.' + format
    const selected = await choose(name, format)
    assert()
    if (!selected) return false
    await this.options.writeCopy(selected, file.bytes, format)
    return true
  }

  private async convert(key: string, format: string, bytes: Uint8Array, assert: () => void, cacheResult = true): Promise<DocumentPreviewContent> {
    let content = this.cache.get(key)?.content
    if (content) {
      const entry = this.cache.get(key)!
      this.cache.delete(key); this.cache.set(key, entry)
    } else {
      let pending = this.pending.get(key)
      if (!pending) {
        pending = format.toLowerCase() === 'pdf'
          ? Promise.resolve({ kind: 'pdf', bytes: new Uint8Array(bytes) })
          : this.options.render(format, bytes, assert)
        this.pending.set(key, pending)
      }
      try { content = await pending }
      finally { if (this.pending.get(key) === pending) this.pending.delete(key) }
      assert()
      if (cacheResult && content.kind !== 'pdf' && !this.cache.has(key)) {
        const size = content.kind === 'html' ? content.sections.reduce((sum, section) => sum + section.html.length * 2, 0) : content.text.length * 2
        if (size <= CACHE_BYTES) {
          while (this.cacheBytes + size > CACHE_BYTES && this.cache.size) {
            const oldest = this.cache.keys().next().value!
            this.cacheBytes -= this.cache.get(oldest)!.size
            this.cache.delete(oldest)
          }
          this.cache.set(key, { content, size }); this.cacheBytes += size
        }
      }
    }
    assert()
    return content
  }
}
