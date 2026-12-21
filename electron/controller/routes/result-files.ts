import { clipboard, dialog, shell } from 'electron'
import { cadPreviewToolRequestSchema, resultFileRequestSchema, resultFileReleaseSchema, resultFileActionSchema, resultMediaPreviewRequestSchema } from '../../../src/shared/result-files'
import { AppError } from '../../errors/app-error'
import { INVOKE_CHANNELS } from '../channels'
import { openResultWithApplication } from '../result-file-open-with'
import { route } from '../router'
import type { RequestContext } from '../request-context'
import type { ResultFileRequest } from '../../../src/shared/result-files'

function savePicker(ctx: RequestContext, file: ResultFileRequest, title: string) {
  return async (name: string) => {
    const window = ctx.window()
    if (!window || window.isDestroyed()) throw new AppError('INVALID_STATE')
    const selected = await dialog.showSaveDialog(window, { title, defaultPath: await ctx.resultFiles.saveDialogPath(file, name) })
    return selected.canceled ? null : selected.filePath ?? null
  }
}

export const resultFileRoutes = [
  route(INVOKE_CHANNELS.RESULT_FILE_PREVIEW, resultMediaPreviewRequestSchema, async (ctx, input) => ({ success: true, data: await ctx.resultFiles.preview(input) }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.RESULT_FILE_CAD_TOOL, cadPreviewToolRequestSchema, async (ctx, input) => ({ success: true, data: await ctx.resultFiles.cadPreviewTool(input) }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.RESULT_FILE_RELEASE, resultFileReleaseSchema, async (ctx, input) => { await ctx.resultFiles.release(input); return { success: true } }, { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.RESULT_FILE_REVEAL, resultFileRequestSchema, async (ctx, input) => ({ success: true,
    ...(await ctx.resultFiles.reveal(input, savePicker(ctx, input, '附件副本空间不足，另存为后打开所在文件夹'))
      ? 'attachmentId' in input ? { attachmentCopy: true } : { archiveFailed: true } : {}) }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.RESULT_FILE_SAVE_STATUS, resultFileRequestSchema, async (ctx, input) => ({ success: true,
    data: await ctx.resultFiles.archiveStatus(input) }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.RESULT_FILE_ACTION, resultFileActionSchema, async (ctx, input) => {
    switch (input.action) {
      case 'open': await ctx.resultFiles.openDefault(input.file, path => shell.openPath(path)); break
      case 'open-with': {
        const window = ctx.window()
        if (!window || window.isDestroyed()) throw new AppError('INVALID_STATE')
        const opened = await ctx.resultFiles.openWith(input.file, (path, signal, recheck) => openResultWithApplication(window, path, signal, recheck))
        return { success: true, cancelled: !opened }
      }
      case 'copy-path': return { success: true, ...(await ctx.resultFiles.copyPath(input.file, path => clipboard.writeText(path),
        savePicker(ctx, input.file, '附件副本空间不足，另存为后复制路径')) ? { attachmentCopy: true } : {}) }
      case 'retry-archive': await ctx.resultFiles.retryArchive(input.file); break
      case 'retry-archive-elsewhere': await ctx.resultFiles.retryArchive(input.file, input.confirmation); break
      case 'save-as': {
        const saved = await ctx.resultFiles.saveAs(input.file, savePicker(ctx, input.file, '另存为'))
        return { success: true, cancelled: !saved }
      }
      case 'attach': {
        const data = await ctx.resultFiles.withFile(input.file, async (file, scope, assert) => {
          const session = await ctx.attachments.attachResultFile(scope, input.sessionId, file.path, file.name, file.expected)
          assert()
          return session
        })
        return { success: true, data }
      }
    }
    return { success: true }
  }, { trustedMainFrame: true }),
]
