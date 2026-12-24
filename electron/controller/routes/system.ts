/**
 * electron/controller/routes/system.routes.ts — 2 条工具路由 + 1 个单向监听
 *
 * 原生目录弹框与主题同步由控制层持有窗口句柄；默认工作目录由任务服务准备。
 * 审批响应是执行层的控制信号。
 */
import { app, dialog, shell } from 'electron'
import { logger } from '../../common/logger'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { config } from '../../common/config'
import { externalWebLink } from '../../common/external-web-link'
import { appError } from '../../errors/app-error'
import { FORGOT_PASSWORD_OPEN_ERROR } from '../../../src/shared/login-feedback'
import { windowCloseCommand } from '../../../src/shared/window-close'
import { fileStorageCommand } from '../../../src/shared/file-storage'
import { windowsWechatShareStatusSchema } from '../../../src/shared/windows-wechat-share-contracts'
import { WINDOW_CHROME_HEIGHT, WINDOW_THEME_COLORS } from '../../common/window-layout'
import { INVOKE_CHANNELS, SEND_CHANNELS } from '../channels'
import { NO_INPUT, listener, route } from '../router'

/**
 * 审批响应。`requestId` 必填（C5）——缺了就不批，不做任何推断。
 * 原来"恰好一个 pending 就认下"的回退会在 A 超时、B 进来时把批准算到 B 头上，
 * 而 B 可能是一个 bash。
 */
const approvalResponse = z.object({
  requestId: z.string().min(1),
  approved: z.boolean(),
  reason: z.string().optional(),
})
const selectingFile = new Set<string>()
const fileSelectionInput = z.object({ path: z.string().max(4096).refine(isAbsolute) })

const windowTheme = z.enum(['light', 'dark'])
const directorySelection = z.string().trim().max(32768).refine(path => !path || isAbsolute(path)).optional()
const trusted = { trustedMainFrame: true } as const

export const systemRoutes = [
  route(INVOKE_CHANNELS.FILE_STORAGE, fileStorageCommand, async (ctx, input) => {
    const data = await ctx.backend.fileStorage.command(input, async () => {
      const window = ctx.window()
      if (!window) throw appError('INVALID_STATE')
      const result = await dialog.showOpenDialog(window, { title: '选择文件存储位置', properties: ['openDirectory', 'createDirectory'] })
      return result.canceled ? undefined : result.filePaths[0]
    }, path => shell.openPath(path))
    return { success: true, data }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WINDOW_RENDER_FAILURE, z.enum(['TypeError', 'RangeError', 'ReferenceError', 'Error']), async (_ctx, kind) => {
    logger.child('main-window').error('renderer component failed', { page: 'main', version: app.getVersion(), kind })
    return { success: true }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_STATUS, NO_INPUT, async ctx => ({ success: true, data: windowsWechatShareStatusSchema.parse(await ctx.windowsWechatShare.status()) }), trusted),
  route(INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_ENABLE, z.boolean().optional(), async (ctx, finishLocalSigning) => ({ success: true, data: await ctx.windowsWechatShare.enable(finishLocalSigning) }), trusted),
  route(INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_DISABLE, NO_INPUT, async ctx => ({ success: true, data: await ctx.windowsWechatShare.disable() }), trusted),
  route(INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_OPEN_CERTIFICATE, NO_INPUT, async ctx => ({ success: true, data: await ctx.windowsWechatShare.openCertificate() }), trusted),
  route(INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_CANCEL_SIGNING, NO_INPUT, async ctx => ({ success: true, data: await ctx.windowsWechatShare.cancelSigning() }), trusted),
  route(INVOKE_CHANNELS.WINDOW_CLOSE, windowCloseCommand, async (ctx, input) => {
    const window = ctx.window()
    if (!window || !ctx.windowClose) throw appError('INVALID_STATE')
    return { success: true, data: await ctx.windowClose.command(window, input) }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WINDOW_PASTE_INTO_FOCUSED_EDITOR, NO_INPUT, ctx => {
    const window = ctx.window()
    if (!window?.isFocused()) throw appError('INVALID_STATE')
    window.webContents.paste()
    return { success: true }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.LOCAL_MEDIA_SETTINGS, z.enum(['get', 'choose', 'use-default']), async (ctx, action) => {
    const { localMediaSettings: settings } = ctx.backend
    if (action === 'get') return { success: true, data: await settings.settings() }
    const owner = ctx.backend.currentScope()
    if (!owner) throw appError('AUTH_REQUIRED')
    const assertActive = ctx.backend.resultArchive.assertOwner(owner)
    if (action === 'use-default') return { success: true, data: await settings.configure(null, assertActive) }
    const window = ctx.window()
    if (!window || !settings.supported) throw appError('INVALID_STATE')
    const { path } = await settings.settings()
    const selected = await dialog.showOpenDialog(window, { title: '选择音视频临时文件位置', properties: ['openDirectory', 'createDirectory'], defaultPath: path })
    if (selected.canceled || !selected.filePaths[0]) return { success: true }
    assertActive()
    return { success: true, data: await settings.configure(selected.filePaths[0], assertActive) }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.RESULT_ARCHIVE_SETTINGS, z.enum(['get', 'choose', 'use-default', 'open']), async (ctx, action) => {
    const archive = ctx.backend.resultArchive
    if (action === 'get') return { success: true, data: await archive.settings() }
    if (action === 'open') {
      await archive.open(path => shell.openPath(path))
      return { success: true }
    }
    const data = action === 'use-default' ? await archive.configure() : await archive.configure(async state => {
      const window = ctx.window()
      if (!window) throw appError('INVALID_STATE')
      const selected = await dialog.showOpenDialog(window, { title: '选择生成文件的保存位置', properties: ['openDirectory', 'createDirectory'], defaultPath: state.path })
      return selected.canceled ? null : selected.filePaths[0] ?? null
    })
    return { success: true, data: data ?? undefined }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.MARKETPLACE_OPEN, NO_INPUT, async () => {
    try {
      const url = externalWebLink(new URL('/marketplace', config.SEP_WEB_BASE_URL).href)
      if (!url) throw new Error('Invalid SEP Web URL')
      await shell.openExternal(url)
    } catch (cause) {
      throw appError('SERVICE_UNAVAILABLE', { message: '无法打开员工市场，请重试', cause })
    }
    return { success: true }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.AUTH_OPEN_FORGOT_PASSWORD, NO_INPUT, async () => {
    try {
      const url = externalWebLink(new URL('/forgot-password', config.SEP_WEB_BASE_URL).href)
      if (!url) throw new Error('Invalid SEP Web URL')
      await shell.openExternal(url)
    } catch (cause) {
      throw appError('SERVICE_UNAVAILABLE', { message: FORGOT_PASSWORD_OPEN_ERROR, cause })
    }
    return { success: true }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WORKSPACE_GET_DEFAULT_DIRECTORY, NO_INPUT, async ctx => ({ success: true, path: await ctx.tasks.getDefaultWorkspaceDirectory() }), { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WORKSPACE_PREPARE_DIRECTORY, NO_INPUT, async ctx => ({ success: true, path: await ctx.tasks.prepareDirectorySelection() }), { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WORKSPACE_SELECT_DEFAULT_DIRECTORY, NO_INPUT, async ctx => {
    const window = ctx.window()
    if (!window) throw appError('INTERNAL_ERROR', { details: { reason: 'main window unavailable' } })
    const defaultPath = await ctx.tasks.prepareDirectorySelection()
    const result = await dialog.showOpenDialog(window, {
      properties: ['openDirectory', 'createDirectory'],
      title: '选择默认工作目录',
      defaultPath,
    })
    if (result.canceled || result.filePaths.length === 0) return { success: false, path: null }
    const path = result.filePaths[0]!
    await ctx.tasks.setDefaultWorkspaceDirectory(path)
    return { success: true, path }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WORKSPACE_CLEAR_DEFAULT_DIRECTORY, NO_INPUT, async ctx => {
    await ctx.tasks.setDefaultWorkspaceDirectory(null)
    return { success: true, path: null }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WINDOW_SET_THEME, windowTheme, async (ctx, input) => {
    const window = ctx.window()
    if (!window) throw appError('INTERNAL_ERROR', { details: { reason: 'main window unavailable' } })
    const colors = WINDOW_THEME_COLORS[input]
    if (process.platform === 'win32') {
      window.setTitleBarOverlay({ color: `${colors.color}00`, symbolColor: colors.symbolColor, height: WINDOW_CHROME_HEIGHT })
    }
    window.setBackgroundColor(colors.background)
    return { success: true }
  }, { errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.UTIL_SELECT_DIRECTORY, directorySelection, async (ctx, input) => {
    const window = ctx.window()
    if (!window) {
      // 渲染进程本就跑在窗口里，走到这里说明窗口在调用途中被销毁了——
      // 不变式被破坏，按第 5.2 节记 error 级日志，而不是静默失败。
      throw appError('INTERNAL_ERROR', { details: { reason: 'main window unavailable' } })
    }
    const defaultPath = await ctx.tasks.prepareDirectorySelection(input)
    const result = await dialog.showOpenDialog(window, {
      properties: ['openDirectory', 'createDirectory'],
      title: '选择工作目录',
      defaultPath,
    })
    if (result.canceled || result.filePaths.length === 0) return { success: false, path: null }
    return { success: true, path: result.filePaths[0] }
  }, { errorShape: 'ipc' }),
]

export const systemListeners = [
  listener(SEND_CHANNELS.TOOL_APPROVAL_RESPONSE, approvalResponse, async (ctx, input) => {
    // 运行时没加载过就没有待批的调用，直接丢掉；不能因为一条响应而触发加载。
    const runtime = ctx.backend.peekTaskRuntime()
    const request = runtime?.pendingApproval(input.requestId)
    if (input.approved && (request?.toolName === 'file_select_original' || request?.toolName === 'file_save_as')) {
      if (selectingFile.has(input.requestId)) return
      const parsed = fileSelectionInput.safeParse(request.input)
      const window = ctx.window()
      let approved = false
      if (parsed.success && window) {
        selectingFile.add(input.requestId)
        try {
          const path = parsed.data.path
          if (request.toolName === 'file_save_as') {
            // The runtime has already fixed and displayed the exact destination.
            // Approval authorizes that path; opening another picker would turn a
            // permission decision into an unrelated Save As operation.
            approved = true
          } else {
            const selected = await dialog.showOpenDialog(window, { title: '选择要操作的原文件', defaultPath: path, properties: ['openFile'] })
            approved = !selected.canceled && selected.filePaths.length === 1 && selected.filePaths[0] === path
          }
        } catch {
          approved = false
        } finally {
          selectingFile.delete(input.requestId)
          runtime?.respondToApproval({ ...input, approved })
        }
        return
      }
      runtime?.respondToApproval({ ...input, approved: false })
      return
    }
    runtime?.respondToApproval(input)
  }, trusted),
]


