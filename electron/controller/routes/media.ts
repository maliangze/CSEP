import { dialog } from 'electron'
import { z } from 'zod'
import { MAX_MEDIA_REFERENCES, MAX_REFERENCE_IMAGE_IMPORT_COUNT } from '../../../src/shared/media-references'
import { mediaGenerationInputSchema, mediaId } from '../../common/platform/media-contract'
import { appError } from '../../errors/app-error'
import { imageInputFeedback } from '../../errors/business-feedback'
import { MediaQuoteDeclined } from '../../service/media-quote-approval'
import { INVOKE_CHANNELS } from '../channels'
import { route } from '../router'

const assetInput = z.object({ taskId: mediaId, assetId: mediaId }).strict()
const jobInput = z.object({ taskId: mediaId, jobId: mediaId }).strict()
const taskInput = z.union([
  mediaId.transform(taskId => ({ taskId, refreshCapabilities: false })),
  z.object({ taskId: mediaId, refreshCapabilities: z.boolean().default(false) }).strict(),
])

export const mediaRoutes = [
  route(INVOKE_CHANNELS.MEDIA_GET_TASK, taskInput, async (ctx, input) => ({ success: true, data: await ctx.media.getTaskMedia(input.taskId, { refreshCapabilities: input.refreshCapabilities }) })),
  route(INVOKE_CHANNELS.MEDIA_SET_REFERENCE_SELECTION, z.object({ taskId: mediaId, assetIds: z.array(mediaId).max(MAX_MEDIA_REFERENCES) }).strict(), async (ctx, input) => {
    await ctx.media.setReferenceSelection(input.taskId, input.assetIds)
    return { success: true }
  }, { invalidFeedback: issues => issues.some(issue => issue.code === 'too_big' && issue.origin === 'array' && issue.path.length === 1 && issue.path[0] === 'assetIds')
    ? { reason: 'reference-selection-limit' } : undefined }),
  route(INVOKE_CHANNELS.MEDIA_IMPORT_REFERENCES, mediaId, async (ctx, taskId) => {
    // Authorize before opening a dialog; renderer cannot nominate filesystem paths.
    const selection = await ctx.media.nativeSelection(taskId)
    const window = ctx.window()
    if (!window) throw appError('INTERNAL_ERROR')
    const result = await dialog.showOpenDialog(window, { title: '导入商品参考图', properties: ['openFile', 'multiSelections'], filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] })
    if (result.canceled) return { success: true, data: [] }
    if (result.filePaths.length > MAX_REFERENCE_IMAGE_IMPORT_COUNT) throw appError('INVALID_ARGUMENT', { feedback: { reason: 'reference-import-limit' } })
    return { success: true, data: await selection.import(result.filePaths) }
  }),
  route(INVOKE_CHANNELS.MEDIA_GENERATE, z.object({ taskId: mediaId, input: mediaGenerationInputSchema }).strict(), async (ctx, input) => {
    try { return { success: true, data: await ctx.media.generateTaskMedia(input.taskId, input.input) } }
    catch (error) {
      if (error instanceof MediaQuoteDeclined) return { success: true, cancelled: true }
      throw error
    }
  }, { invalidFeedback: issues => imageInputFeedback(issues, true) }),
  route(INVOKE_CHANNELS.MEDIA_PREVIEW, assetInput, async (ctx, input) => ({ success: true, data: await ctx.media.preview(input.taskId, input.assetId) })),
  route(INVOKE_CHANNELS.MEDIA_EXPORT, assetInput, async (ctx, input) => {
    const selection = await ctx.media.nativeSelection(input.taskId)
    const preview = await ctx.media.preview(input.taskId, input.assetId, true)
    const window = ctx.window()
    if (!window) throw appError('INTERNAL_ERROR')
    const extension = preview.mime === 'image/jpeg' ? 'jpg' : preview.mime === 'image/webp' ? 'webp' : 'png'
    const name = preview.name ?? `图片.${extension}`
    const selected = await dialog.showSaveDialog(window, { title: '导出图片', defaultPath: await ctx.resultFiles?.saveDialogPath(input, name) ?? name, filters: [{ name: '图片', extensions: [extension] }] })
    if (selected.canceled || !selected.filePath) return { success: true, cancelled: true }
    await selection.export(input.assetId, selected.filePath)
    return { success: true, cancelled: false }
  }),
  route(INVOKE_CHANNELS.MEDIA_RETRY_SAVE, jobInput, async (ctx, input) => { await ctx.media.retrySave(input.taskId, input.jobId); return { success: true } }),
  route(INVOKE_CHANNELS.MEDIA_CANCEL, jobInput.extend({ cancelUpstream: z.boolean() }), async (ctx, input) => { await ctx.media.cancel(input.taskId, input.jobId, input.cancelUpstream); return { success: true } }),
  route(INVOKE_CHANNELS.MEDIA_RESUME, jobInput, async (ctx, input) => { await ctx.media.resume(input.taskId, input.jobId); return { success: true } }),
  route(INVOKE_CHANNELS.MEDIA_REDO, jobInput, async (ctx, input) => {
    try { return { success: true, data: await ctx.media.redo(input.taskId, input.jobId) } }
    catch (error) {
      if (error instanceof MediaQuoteDeclined) return { success: true, cancelled: true }
      throw error
    }
  }),
]
