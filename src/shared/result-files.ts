import { z } from 'zod'
import { PYTHON_FILE_LIMIT } from './python-tool'

/** Main-process receipt for the exact bytes written by a managed conversation file tool. */
export const externalResultReceiptSchema = z.object({
  identity: z.string().regex(/^\d+:\d+:\d+$/).max(96),
  size: z.number().int().min(0).max(PYTHON_FILE_LIMIT),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
export type ExternalResultReceipt = z.infer<typeof externalResultReceiptSchema>
import { documentPreviewRequestSchema } from './document-preview'
import { attachmentPreviewRequestSchema, wechatShareFilePreviewRequestSchema } from './attachment-contracts'

const localId = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/)
export const localMediaReceiptSchema = z.object({
  assetId: z.string().regex(/^local_[a-f0-9]{32}$/), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().positive().safe(), createdAt: z.number().int().nonnegative(),
  sourceIds: z.array(localId).max(256),
  runId: localId.optional(),
  operation: z.string().regex(/^[a-z_]+$/).max(32).optional(),
  durationSeconds: z.number().positive().optional(),
  trimRange: z.tuple([z.number().nonnegative(), z.number().positive()]).optional(),
}).strict()
export type LocalMediaReceipt = z.infer<typeof localMediaReceiptSchema>
export const resultFileRequestSchema = z.union([
  documentPreviewRequestSchema,
  z.object({ taskId: localId, assetId: localId }).strict(),
  z.object({ taskId: localId, jobId: localId, outputId: localId }).strict(),
])
export type ResultFileRequest = z.infer<typeof resultFileRequestSchema>
const inlineCadPreviewRequest = z.object({ taskId: localId, fileId: localId, inlineCad: z.literal(true) }).strict()
const storedMediaPreviewRequestSchema = z.union([resultFileRequestSchema, attachmentPreviewRequestSchema, inlineCadPreviewRequest])
export type StoredMediaPreviewRequest = z.infer<typeof storedMediaPreviewRequestSchema>
export const resultMediaPreviewRequestSchema = z.union([storedMediaPreviewRequestSchema, wechatShareFilePreviewRequestSchema])
export type ResultMediaPreviewRequest = z.infer<typeof resultMediaPreviewRequestSchema>
export const resultFileActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['open', 'open-with', 'copy-path', 'save-as', 'retry-archive']), file: resultFileRequestSchema }).strict(),
  z.object({ action: z.literal('retry-archive-elsewhere'), file: resultFileRequestSchema, confirmation: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ action: z.literal('attach'), file: resultFileRequestSchema, sessionId: localId }).strict(),
])
export type ResultFileAction = z.infer<typeof resultFileActionSchema>

export interface ResultArchiveSettings {
  mode: 'off' | 'system' | 'custom'
  defaultPath: string
  path: string
  available: boolean
}
export type ResultArchiveStatus =
  | { state: 'none' | 'pending' | 'saved' | 'missing'; message?: never }
  | { state: 'failed'; message: string; alternateConfirmation?: string }

/** Saved with the original result so a missing copy record can be rebuilt. */
export const resultSaveIntentSchema = z.object({
  startedAt: z.number().nonnegative(), when: z.number().nonnegative(), title: z.string(),
  name: z.string().min(1), version: z.string().min(1),
}).strict()
export type ResultSaveIntent = z.infer<typeof resultSaveIntentSchema>

const externalLaunchExtensions = new Set('exe com scr pif cpl dll sys ocx msi msp mst msix msixbundle appx appxbundle app appref-ms application lnk url website scf desktop webloc inetloc reg'.split(' '))
const scriptExtensions = new Set('bat cmd ps1 ps1xml psc1 psd1 psm1 js jse mjs cjs jsx ts tsx vbs vbe wsf wsh hta sct sh bash zsh fish command terminal tool py pyw rb pl php'.split(' '))
export type ResultFileOpenAction = 'open' | 'open-with'

export function canOpenResultFile(name: string, action: ResultFileOpenAction): boolean {
  // Windows can ignore trailing spaces/dots and interpret a colon as a stream separator.
  if (/[:/\\]/u.test(name)) return false
  const normalized = name.replace(/[ .]+$/u, '').toLowerCase()
  if (!normalized) return false
  const extension = normalized.includes('.') ? normalized.slice(normalized.lastIndexOf('.') + 1) : ''
  return !externalLaunchExtensions.has(extension) && (action === 'open-with' || !scriptExtensions.has(extension))
}
export const resultFileReleaseSchema = z.object({ url: z.string().regex(/^sep-result:\/\/preview\/[a-f0-9]{64}$/) }).strict()
export const cadPreviewToolRequestSchema = resultFileReleaseSchema.extend({
  name: z.enum(['cad_sync', 'cad_http']),
  arguments: z.record(z.string(), z.unknown()),
})
export type CadPreviewToolRequest = z.infer<typeof cadPreviewToolRequestSchema>
export interface CadPreviewToolResult { content: unknown[]; structuredContent?: Record<string, unknown>; isError?: boolean }
export interface CadInlinePreview { url: string; toolResult: CadPreviewToolResult }
export const stepPreviewMime = 'model/step'
export const stepPreviewMaxBytes = 24 * 1024 * 1024
export function isStepFile(name: string): boolean { return /\.(?:step|stp)$/i.test(name) }
export interface ResultFilePreview { url: string; mime: string; kind: 'image' | 'video' | 'audio' | 'cad'; cadApp?: CadInlinePreview }
