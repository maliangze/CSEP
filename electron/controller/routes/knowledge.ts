import { z } from 'zod'
import { dialog } from 'electron'
import { knowledgeDownloadRequestSchema, knowledgeRequestIdSchema, knowledgeRequestSchema } from '../../../src/shared/knowledge-contracts'
import { AppError } from '../../errors/app-error'
import { INVOKE_CHANNELS } from '../channels'
import { route } from '../router'

export const knowledgeRoutes = [
  route(INVOKE_CHANNELS.KNOWLEDGE_REQUEST, knowledgeRequestSchema, async (ctx, input) => ({ success: true, data: await ctx.knowledge.execute(input) })),
  route(INVOKE_CHANNELS.KNOWLEDGE_DOWNLOAD_DOCUMENT, knowledgeDownloadRequestSchema, async (ctx, input) => {
    const window = ctx.window()
    if (!window || window.isDestroyed()) throw new AppError('INVALID_STATE')
    const result = await ctx.knowledge.downloadDocument(input, async filename => {
      const selected = await dialog.showSaveDialog(window, { title: '下载原件', defaultPath: filename })
      return selected.canceled ? null : selected.filePath ?? null
    })
    return { success: true, cancelled: result.cancelled }
  }, { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.KNOWLEDGE_CANCEL, z.array(knowledgeRequestIdSchema).max(100), (ctx, ids) => { ctx.knowledge.cancel(ids); return { success: true } }),
]
