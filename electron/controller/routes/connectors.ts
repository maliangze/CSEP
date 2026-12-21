import { app, dialog } from 'electron'
import { connectorIdSchema, connectorStateSchema, databaseCredentialsSchema, gitHubCredentialsSchema, qqMailCredentialsSchema, WANGDIANTONG_CREDENTIALS_INVALID, wangdiantongCredentialsSchema, yutongCredentialsSchema } from '../../../src/shared/connectors'
import { douyinShareResultSchema, douyinShortLinkSchema } from '../../../src/shared/douyin-links'
import { MAIL_ASSISTANT_INVALID, mailAssistantCredentialsSchema } from '../../../src/shared/mail-assistant'
import { wechatConfirmRequest, wechatMediaListRequest, wechatMediaSaveRequest, wechatMediaSendRequest, wechatPollRequest, wechatScanRequest, wechatWorkspaceRequest } from '../../../src/shared/wechat-connector'
import { captureWechatWorkspace } from '../../data/wechat-workspace'
import { AppError } from '../../errors/app-error'
import { INVOKE_CHANNELS } from '../channels'
import { NO_INPUT, route } from '../router'
import { wecomChannelActionSchema } from '../../../src/shared/wecom-channel'

export const connectorRoutes = [
  route(INVOKE_CHANNELS.WECOM_CHANNEL_CONFIGURE, wecomChannelActionSchema, async (ctx, input) => {
    await ctx.connectors.configureWecom(input)
    return { success: true, data: connectorStateSchema.parse(await ctx.connectors.state('wecom')) }
  }, { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.CONNECTOR_STATE, connectorIdSchema, async (ctx, id) => ({ success: true, data: connectorStateSchema.parse(await ctx.connectors.state(id)) }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.CONNECTOR_CONNECT, connectorIdSchema, async (ctx, id) => { await ctx.connectors.connect(id); return { success: true } }, { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.CONNECTOR_QQ_MAIL_CONNECT, qqMailCredentialsSchema, async (ctx, credentials) => { await ctx.connectors.connectQQMail(credentials); return { success: true } }, { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.CONNECTOR_MAIL_ASSISTANT_CONNECT, mailAssistantCredentialsSchema, async (ctx, credentials) => { await ctx.connectors.connectMailAssistant(credentials); return { success: true } }, { trustedMainFrame: true, invalidMessage: MAIL_ASSISTANT_INVALID }),
  route(INVOKE_CHANNELS.CONNECTOR_GITHUB_CONNECT, gitHubCredentialsSchema, async (ctx, credentials) => { await ctx.connectors.connectGitHub(credentials); return { success: true } }, { trustedMainFrame: true, invalidMessage: '请输入有效的 GitHub 个人访问令牌并选择访问模式。' }),
  route(INVOKE_CHANNELS.CONNECTOR_DATABASE_CONNECT, databaseCredentialsSchema, async (ctx, credentials) => {
    await ctx.connectors.connectDatabase(credentials)
    return { success: true }
  }, { trustedMainFrame: true, invalidMessage: '请检查数据库连接信息。' }),
  route(INVOKE_CHANNELS.CONNECTOR_DATABASE_PICK_FILE, NO_INPUT, async ctx => {
    const window = ctx.window()
    if (!window) throw new AppError('INVALID_STATE')
    const result = await dialog.showOpenDialog(window, { title: '选择 SQLite 数据库文件', properties: ['openFile'] })
    return { success: true, data: result.canceled || window.isDestroyed() ? undefined : result.filePaths[0] }
  }, { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.CONNECTOR_YUTONG_CONNECT, yutongCredentialsSchema, async (ctx, credentials) => { await ctx.connectors.connectYutong(credentials); return { success: true } }, { trustedMainFrame: true, invalidMessage: '请输入有效的宇彤云 API Key。' }),
  route(INVOKE_CHANNELS.CONNECTOR_WANGDIANTONG_CONNECT, wangdiantongCredentialsSchema, async (ctx, credentials) => { await ctx.connectors.connectWangdiantong(credentials); return { success: true } }, { trustedMainFrame: true, invalidMessage: WANGDIANTONG_CREDENTIALS_INVALID }),
  route(INVOKE_CHANNELS.CONNECTOR_DISCONNECT, connectorIdSchema, async (ctx, id) => { await ctx.connectors.disconnect(id); return { success: true } }, { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.DOUYIN_RESOLVE_SHARE, douyinShortLinkSchema, async (ctx, url) => ({ success: true, data: douyinShareResultSchema.parse(await ctx.connectors.resolveDouyinShare(url)) }), { trustedMainFrame: true, invalidMessage: '请输入有效的抖音作品短链。' }),
  route(INVOKE_CHANNELS.WECHAT_STATE, NO_INPUT, ctx => ({ success: true, data: ctx.wechat.state() }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.WECHAT_WORKSPACE, wechatWorkspaceRequest, async (ctx, input) => {
    const commit = ctx.wechat.workspaceChange(input.taskId)
    if (input.enable) {
      const window = ctx.window()
      if (!window) throw new AppError('INVALID_STATE')
      const selection = await dialog.showOpenDialog(window, { title: '选择微信助手的工作区', properties: ['openDirectory'] })
      if (selection.canceled || selection.filePaths.length !== 1 || window.isDestroyed()) return { success: true }
      const workspace = await captureWechatWorkspace(selection.filePaths[0], app.getPath('userData'))
      if (window.isDestroyed()) return { success: true }
      const consent = await dialog.showMessageBox(window, { type: 'warning', message: '授权当前绑定的微信账号使用此工作区？',
        detail: `${workspace.path}\n\n允许读取该目录内的文件并在微信中接收结果。创建、修改文件和创建定时任务须在微信逐次确认。已启用的定时任务需在「定时任务」中单独暂停。`,
        buttons: ['取消', '授权工作区'], defaultId: 0, cancelId: 0 })
      if (consent.response === 1 && !window.isDestroyed()) await commit(workspace)
    } else await commit(undefined)
    return { success: true, data: ctx.wechat.state() }
  }, { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.WECHAT_BEGIN, wechatScanRequest, async (ctx, input) => ({ success: true, data: await ctx.wechat.begin(input.scanId) }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.WECHAT_POLL, wechatPollRequest, async (ctx, input) => ({ success: true, data: await ctx.wechat.poll(input.scanId, input.pin) }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.WECHAT_BACKUP, wechatScanRequest, async (ctx, input) => { await ctx.wechat.openBackup(input.scanId); return { success: true } }, { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.WECHAT_CANCEL, wechatScanRequest, (ctx, input) => { ctx.wechat.cancel(input.scanId); return { success: true } }, { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.WECHAT_CONFIRM, wechatConfirmRequest, async (ctx, input) => {
    await ctx.wechat.confirm(input.scanId, input.modelId, input.permissionPreset, input.allowFullFileAccess)
    return { success: true, data: ctx.wechat.state() }
  }, { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.WECHAT_DISCONNECT, NO_INPUT, async ctx => { await ctx.wechat.disconnect(); return { success: true } }, { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.WECHAT_MEDIA_LIST, wechatMediaListRequest, async (ctx, input) => ({ success: true, data: await ctx.wechat.media(input.taskId).list() }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.WECHAT_MEDIA_SAVE, wechatMediaSaveRequest, async (ctx, input) => {
    const media = ctx.wechat.media(input.taskId)
    const file = (await media.list()).find(item => item.id === input.id)
    const window = ctx.window()
    if (!file || !window) throw new AppError('NOT_FOUND')
    const selected = await dialog.showSaveDialog(window, { title: '另存微信附件', defaultPath: file.name })
    if (selected.canceled || !selected.filePath) return { success: true, cancelled: true }
    await media.save(input.id, selected.filePath)
    return { success: true }
  }, { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.WECHAT_MEDIA_SEND, wechatMediaSendRequest, async (ctx, input) => {
    const media = ctx.wechat.media(input.taskId)
    const window = ctx.window()
    if (!window) throw new AppError('INVALID_STATE')
    const filters = input.kind === 'image' ? [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] :
      input.kind === 'video' ? [{ name: 'MP4 视频', extensions: ['mp4'] }] : undefined
    const selected = await dialog.showOpenDialog(window, { title: '选择发送到个人微信的附件', properties: ['openFile'], filters })
    if (selected.canceled || selected.filePaths.length !== 1 || window.isDestroyed()) return { success: true, cancelled: true }
    const sent = await media.send(input.kind, selected.filePaths[0])
    return { success: true, cancelled: !sent }
  }, { trustedMainFrame: true }),
]
