import { randomUUID } from 'node:crypto'
import { dialog } from 'electron'
import { z } from 'zod'
import { attachmentStorageAction } from '../../../src/shared/attachment-contracts'
import { attachmentImportLimits, attachmentImportTargetSchema, attachmentPreviewRequestSchema, pastedAttachmentFolderPath } from '../../../src/shared/attachment-contracts'
import { wechatShareActionSchema, wechatShareFinishInputSchema, wechatShareOwnerSchema, wechatSharePreviewInputSchema } from '../../../src/shared/attachment-contracts'
import { AppError } from '../../errors/app-error'
import { recordWechatShare } from '../../common/wechat-share-log'
import { INVOKE_CHANNELS } from '../channels'
import { route } from '../router'

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const sessionInput = z.object({ sessionId: id }).strict()
const operationInput = sessionInput.extend({ operationId: id })
const localPaths = z.array(z.string().min(1).max(4096)).max(attachmentImportLimits.maxImportFiles)
const pastedFiles = operationInput.extend({ paths: localPaths, additionalImages: z.number().int().positive().max(attachmentImportLimits.maxImportFiles).optional() }).strict()
  .refine(({ paths, additionalImages = 0 }) => paths.length + additionalImages > 0 && paths.length + additionalImages <= attachmentImportLimits.maxImportFiles)
const trusted = { trustedMainFrame: true }
const trustedAttachmentPaths = { ...trusted, invalidFeedback: (issues: z.ZodError['issues']) =>
  issues.some(issue => issue.code === 'too_big' && issue.origin === 'array' && issue.path.length === 1 && issue.path[0] === 'paths')
    ? { reason: 'attachment-import-limit' as const } : undefined }

export const attachmentRoutes = [
  route(INVOKE_CHANNELS.ATTACHMENT_STORAGE, attachmentStorageAction, async (ctx, input) => {
    const owner = ctx.backend.currentScope()
    if (!owner) throw new AppError('AUTH_REQUIRED')
    const assert = ctx.backend.resultArchive.assertOwner(owner)
    let selected: string | undefined
    if (input.action === 'choose') {
      const window = ctx.window()
      if (!window) throw new AppError('INVALID_STATE')
      const result = await dialog.showOpenDialog(window, { title: '选择附件副本存储位置', properties: ['openDirectory', 'createDirectory'] })
      if (result.canceled || !result.filePaths[0]) return { success: true }
      selected = result.filePaths[0]
    }
    if ('file' in input) await ctx.backend.tasks.get(input.file.taskId)
    assert()
    const data = await ctx.attachments.storage(input, selected)
    assert()
    return { success: true, data }
  }, trusted),
  route(INVOKE_CHANNELS.WECHAT_SHARE_STATE, wechatShareOwnerSchema, (ctx, input) => ({ success: true, data: ctx.attachments.wechatShares.state(input) }), trusted),
  route(INVOKE_CHANNELS.WECHAT_SHARE_OPEN, wechatSharePreviewInputSchema, async (ctx, input) => {
    recordWechatShare('preview_requested')
    try {
      const data = await ctx.attachments.openWechatShare(input)
      recordWechatShare('preview_prepared')
      return { success: true, data }
    } catch (error) {
      recordWechatShare('preview_failed')
      throw error
    }
  }, trusted),
  route(INVOKE_CHANNELS.WECHAT_SHARE_DISMISS, wechatShareActionSchema, (ctx, input) => {
    ctx.attachments.wechatShares.take(input, input.shareId)
    return { success: true }
  }, trusted),
  route(INVOKE_CHANNELS.WECHAT_SHARE_FINISH, wechatShareFinishInputSchema, async (ctx, input) => {
    if (input.add) return { success: true, data: await ctx.attachments.confirmWechatShare(input) }
    ctx.attachments.cancelWechatSharePreview(input, input.sessionId, input.previewId)
    return { success: true }
  }, trusted),
  route(INVOKE_CHANNELS.ATTACHMENT_BEGIN, z.object({ target: attachmentImportTargetSchema, idempotencyKey: id.optional() }).strict(), async (ctx, input) => {
    if (input.target.kind === 'draft' || input.target.kind === 'draft-node') {
      const draft = await ctx.arrangements.getDraft(input.target.draftId)
      if (draft.revision !== input.target.expectedRevision) throw new AppError('DRAFT_REVISION_CONFLICT')
      if (draft.confirmedWorkPlanId || draft.status === 'planning') throw new AppError('INVALID_STATE')
      const target = input.target
      if (target.kind === 'draft-node' && !draft.nodes.some(node => node.id === target.nodeId)) throw new AppError('NOT_FOUND')
    } else if (input.target.kind === 'conversation') {
      if (!await ctx.tasks.get(input.target.taskId)) throw new AppError('NOT_FOUND')
    }
    return { success: true, data: await ctx.attachments.beginSession(input.target) }
  }, trusted),
  route(INVOKE_CHANNELS.ATTACHMENT_LIST, sessionInput, async (ctx, input) => ({ success: true, data: await ctx.attachments.listSession(input.sessionId) }), trusted),
  route(INVOKE_CHANNELS.ATTACHMENT_SELECT, sessionInput.extend({ single: z.boolean().optional() }), async (ctx, input) => {
    const session = await ctx.attachments.listSession(input.sessionId)
    if (!session || session.status !== 'open') throw new AppError('INVALID_STATE')
    const window = ctx.window()
    if (!window) throw new AppError('INTERNAL_ERROR')
    const selected = await dialog.showOpenDialog(window, { title: input.single ? '引用文件' : '添加附件', properties: input.single ? ['openFile'] : ['openFile', 'multiSelections'] })
    if (selected.canceled) return { success: true, cancelled: true, data: session }
    if (selected.filePaths.length > (input.single ? 1 : attachmentImportLimits.maxImportFiles)) {
      throw new AppError('INVALID_ARGUMENT', { feedback: { reason: input.single ? 'attachment-single-limit' : 'attachment-import-limit' } })
    }
    const skippedEmpty = await ctx.attachments.importSelectedFiles(input.sessionId, randomUUID(), selected.filePaths)
    return { success: true, data: await ctx.attachments.listSession(input.sessionId), ...(skippedEmpty.length && { skippedEmpty }) }
  }, trusted),
  route(INVOKE_CHANNELS.ATTACHMENT_IMPORT_FILES, pastedFiles, async (ctx, input) => {
    const skippedEmpty = await ctx.attachments.importPastedFiles(input.sessionId, input.operationId, input.paths, input.additionalImages)
    return { success: true, data: await ctx.attachments.listSession(input.sessionId), ...(skippedEmpty.length && { skippedEmpty }) }
  }, trustedAttachmentPaths),
  route(INVOKE_CHANNELS.ATTACHMENT_IMPORT_DROP, operationInput.extend({ composerId: id, paths: localPaths.min(1) }).strict(), async (ctx, input) => {
    const skippedEmpty = await ctx.attachments.importDroppedFiles(input.sessionId, input.operationId, input.composerId, input.paths)
    return { success: true, data: await ctx.attachments.listSession(input.sessionId), ...(skippedEmpty.length && { skippedEmpty }) }
  }, trustedAttachmentPaths),
  route(INVOKE_CHANNELS.ATTACHMENT_FOLDER_PREVIEW, sessionInput.extend({ path: z.string().max(4096).refine(value => pastedAttachmentFolderPath(value) === value) }).strict(), async (ctx, input) => {
    if (process.platform !== 'win32') throw new AppError('INVALID_STATE')
    return { success: true, data: await ctx.attachments.previewFolder(input.sessionId, input.path) }
  }, trusted),
  route(INVOKE_CHANNELS.ATTACHMENT_FOLDER_IMPORT, sessionInput.extend({ previewId: id,
    candidateIds: z.array(id).min(1).max(attachmentImportLimits.maxImportFiles).refine(ids => new Set(ids).size === ids.length),
  }).strict(), async (ctx, input) => {
    if (process.platform !== 'win32') throw new AppError('INVALID_STATE')
    return { success: true, data: await ctx.attachments.importFolderSelection(input.sessionId, input.previewId, input.candidateIds) }
  }, trusted),
  route(INVOKE_CHANNELS.ATTACHMENT_IMPORT_IMAGE, operationInput.extend({
    name: z.string().min(1).max(255), type: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    bytes: z.custom<Uint8Array>(value => value instanceof Uint8Array && value.byteLength > 0 && value.byteLength <= attachmentImportLimits.maxFileBytes),
  }).strict(), async (ctx, input) => {
    await ctx.attachments.importImageForSession(input.sessionId, input.operationId, input.bytes, input.name, input.type)
    return { success: true, data: await ctx.attachments.listSession(input.sessionId) }
  }, trusted),
  route(INVOKE_CHANNELS.ATTACHMENT_PREVIEW, attachmentPreviewRequestSchema, async (ctx, input) => {
    if ('sessionId' in input) {
      return { success: true, data: await ctx.attachments.previewDraftAttachment(input.sessionId, input.attachmentId, input.sha256) }
    }
    await ctx.tasks.get(input.taskId)
    return { success: true, data: await ctx.attachments.previewTaskAttachment(input.taskId, input.attachmentId, input.sha256) }
  }, trusted),
  route(INVOKE_CHANNELS.ATTACHMENT_REMOVE, sessionInput.extend({ attachmentId: id, expectedRevision: z.number().int().nonnegative().optional() }).strict(), async (ctx, input) => ({
    success: true, data: await ctx.attachments.removeFromSession(input.sessionId, input.attachmentId, input.expectedRevision),
  }), trusted),
  route(INVOKE_CHANNELS.ATTACHMENT_CANCEL, sessionInput, async (ctx, input) => ({ success: true, cancelled: await ctx.attachments.cancelSession(input.sessionId) }), trusted),
]
