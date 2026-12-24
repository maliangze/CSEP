import { z } from 'zod'
import { attachmentSpreadsheetFormat } from './document-formats'

const safeId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)

export const ATTACHMENT_MAX_FILE_MIB = 90
export const WECHAT_TRANSCRIPT_TEXT_LIMIT = 100_000
export const WECHAT_SHARE_FILE_LIMIT = 32
const wechatShareFileSchema = z.object({
  displayName: z.string().min(1).max(255),
  byteLength: z.number().int().positive(),
  kind: z.enum(['image', 'video', 'audio', 'document', 'archive', 'other']),
  preview: z.enum(['image', 'video', 'audio', 'document']).optional(),
}).strict()
export const wechatTranscriptPreviewSchema = z.object({
  previewId: safeId,
  displayName: z.string().min(1).max(255),
  text: z.string().max(WECHAT_TRANSCRIPT_TEXT_LIMIT),
  truncated: z.boolean(),
  files: z.array(wechatShareFileSchema).max(WECHAT_SHARE_FILE_LIMIT),
}).strict().refine(value => value.text.length > 0 || value.files.length > 0)
export type WechatTranscriptPreview = z.infer<typeof wechatTranscriptPreviewSchema>
export type WechatShareFile = z.infer<typeof wechatShareFileSchema>
export const wechatShareFilePreviewRequestSchema = z.object({
  sessionId: safeId, wechatPreviewId: z.uuid(), fileIndex: z.number().int().min(0).max(WECHAT_SHARE_FILE_LIMIT - 1),
}).strict()
export type WechatShareFilePreviewRequest = z.infer<typeof wechatShareFilePreviewRequestSchema>
export const wechatShareOwnerSchema = z.object({ enterpriseId: z.string().min(1).max(256), memberId: z.string().min(1).max(256) }).strict()
export const wechatShareActionSchema = wechatShareOwnerSchema.extend({ shareId: z.uuid() })
export const wechatSharePreviewInputSchema = wechatShareActionSchema.extend({ sessionId: safeId, composerId: safeId })
export const wechatShareFinishInputSchema = wechatShareOwnerSchema.extend({ sessionId: safeId, composerId: safeId, previewId: safeId, add: z.boolean() })
export type WechatShareOwner = z.infer<typeof wechatShareOwnerSchema>
export type WechatShareState = { shareId: string; requiresOpen: boolean; expiresAt: number }
const maxAttachmentsPerSession = 128
export const attachmentImportLimits = Object.freeze({ maxFiles: maxAttachmentsPerSession, maxImportFiles: maxAttachmentsPerSession, maxFileBytes: ATTACHMENT_MAX_FILE_MIB * 1024 * 1024, maxTotalBytes: 100 * 1024 * 1024 })

export function skippedAttachmentName(path: string): string {
  return path.split(/[\\/]/).pop()?.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, '').trim().slice(0, 255) || '未命名文件'
}

export interface AttachmentFolderPreview {
  previewId: string
  folderName: string
  candidates: Array<{ id: string; name: string; byteLength: number; kind: 'image' | 'video' | 'audio'; unavailable?: 'empty' | 'too-large' }>
  truncated: boolean
}

/** A single local Windows folder candidate, never a device path, share, URL or sentence. */
export function pastedAttachmentFolderPath(text: string): string | undefined {
  const raw = text.trim().replace(/^"([^"\r\n]+)"$/, '$1')
  if (raw.length > 4096 || !/^[A-Za-z]:[\\/]/.test(raw) || /[<>:"|?*]/.test(raw.slice(2)) || Array.from(raw).some(char => char.charCodeAt(0) < 32)) return undefined
  const segments = raw.slice(3).replace(/[\\/]+$/, '').split(/[\\/]/)
  if (segments.some(part => !part || /[. ]$/.test(part) || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part))) return undefined
  return raw
}

export const attachmentRefSchema = z.object({ attachmentId: safeId, sha256 }).strict()
export type AttachmentRef = z.infer<typeof attachmentRefSchema>
export const referenceFileLimit = 6

export const attachmentStorageOptions = z.object({
  limitGB: z.number().int().min(1).max(1024).default(20),
  automatic: z.boolean().default(true),
  days: z.number().int().min(1).max(365).default(30),
}).strict()
export const attachmentStorageAction = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['get', 'clean', 'choose', 'use-default']) }).strict(),
  z.object({ action: z.literal('configure'), options: attachmentStorageOptions }).strict(),
  z.object({ action: z.enum(['pin-status', 'pin', 'unpin']), file: attachmentRefSchema.extend({ taskId: safeId }).strict() }).strict(),
])
export type AttachmentStorageAction = z.infer<typeof attachmentStorageAction>
export type AttachmentStorageState = z.infer<typeof attachmentStorageOptions> & {
  path: string; custom: boolean; usedBytes: number; legacyBytes?: number; freedBytes: number; pinned?: boolean
}
export const referenceTextLimit = 4_000
export const referenceAttachmentSelectionSchema = z.object({ sessionId: safeId, attachments: z.array(attachmentRefSchema).min(1).max(referenceFileLimit) }).strict()
export type ReferenceAttachmentSelection = z.infer<typeof referenceAttachmentSelectionSchema>
export const referenceMaterialsSchema = z.array(z.object({ name: z.string().min(1).max(255), text: z.string().min(1).max(referenceTextLimit), truncated: z.boolean() }).strict()).min(1).max(referenceFileLimit)
export type ReferenceMaterials = z.infer<typeof referenceMaterialsSchema>
export interface InputSnapshotRef {
  snapshotId: string
  attachments: AttachmentRef[]
  inputDigest: string
}

export const draftAttachmentCandidateSchema = z.object({
  attachment: attachmentRefSchema,
  mustUse: z.boolean(),
  purposeHint: z.string().max(512).optional(),
}).strict()
export type DraftAttachmentCandidate = z.infer<typeof draftAttachmentCandidateSchema>

export const nodeInputRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('attachment'), attachment: attachmentRefSchema, required: z.boolean(), purpose: z.enum(['reference', 'analysis', 'vision', 'media-source']) }).strict(),
  z.object({ kind: z.literal('deliverable'), nodeId: safeId, deliverableId: safeId, required: z.boolean() }).strict(),
])
export type NodeInputRef = z.infer<typeof nodeInputRefSchema>

export const attachmentImportTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('compose'), composerId: safeId, clientNodeId: safeId.optional() }).strict(),
  z.object({ kind: z.literal('draft'), draftId: safeId, expectedRevision: z.number().int().positive() }).strict(),
  z.object({ kind: z.literal('draft-node'), draftId: safeId, nodeId: safeId, expectedRevision: z.number().int().positive() }).strict(),
  z.object({ kind: z.literal('conversation'), taskId: safeId }).strict(),
])
export type AttachmentImportTarget = z.infer<typeof attachmentImportTargetSchema>

export const attachmentViewSchema = z.object({
  attachmentId: safeId,
  displayName: z.string().min(1).max(255),
  // A local draft uses a version digest until the task acquires a content digest.
  localReference: z.literal(true).optional(),
  mediaType: z.string().min(1).max(128),
  byteLength: z.number().int().nonnegative(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  sha256,
  importSource: z.enum(['picker', 'paste-file', 'paste-image']),
  extractionStatus: z.enum(['pending', 'ready', 'partial', 'not-required', 'unsupported', 'failed']),
  warnings: z.array(z.string().max(512)).max(32),
  extractionSummary: z.string().max(2000).optional(),
}).strict()
export type AttachmentView = z.infer<typeof attachmentViewSchema>
export { XLSX_MEDIA_TYPE } from './document-formats'

export function hasTruncatedXlsxSummary(item: AttachmentView): boolean {
  return !!attachmentSpreadsheetFormat(item) && item.extractionStatus === 'partial' &&
    item.warnings.includes('TEXT_TRUNCATED') && item.warnings.every(warning => warning === 'TEXT_TRUNCATED' || warning === 'FORMULAS_NOT_EXECUTED')
}

export type AttachmentPreviewMediaType = 'image/png' | 'image/jpeg' | 'image/webp'
export const attachmentPreviewRequestSchema = z.union([
  attachmentRefSchema.extend({ taskId: safeId }).strict(),
  attachmentRefSchema.extend({ sessionId: safeId }).strict(),
])
export type AttachmentPreviewRequest = z.infer<typeof attachmentPreviewRequestSchema>
export interface AttachmentPreview {
  attachmentId: string
  sha256: string
  mediaType: AttachmentPreviewMediaType
  bytes: Uint8Array
  width?: number
  height?: number
}

export const attachmentImportSessionSchema = z.object({
  schemaVersion: z.literal(1),
  sessionId: safeId,
  owner: z.object({ memberId: z.string().min(1), enterpriseId: z.string().min(1) }).strict(),
  target: attachmentImportTargetSchema,
  status: z.enum(['open', 'cancelled', 'claimed', 'expired']),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  attachments: z.array(attachmentViewSchema).max(attachmentImportLimits.maxFiles),
  revision: z.number().int().nonnegative().default(0),
}).strict()
export type AttachmentImportSession = z.infer<typeof attachmentImportSessionSchema>
