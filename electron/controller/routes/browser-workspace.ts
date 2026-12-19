import { browserWorkspaceCommand, browserWorkspaceViewport } from '../../../src/shared/browser-workspace'
import { appError } from '../../errors/app-error'
import { INVOKE_CHANNELS, SEND_CHANNELS } from '../channels'
import { listener, route } from '../router'

export const browserWorkspaceRoutes = [
  route(INVOKE_CHANNELS.BROWSER_WORKSPACE_COMMAND, browserWorkspaceCommand, async (ctx, input) => {
    if (!ctx.browserWorkspace) throw appError('SERVICE_UNAVAILABLE')
    const window = ctx.window()
    const frame = window?.webContents.mainFrame
    const originCurrent = () => {
      try {
        return !!window && !!frame && !window.isDestroyed() && ctx.window() === window
          && window.webContents.mainFrame === frame && (!ctx.rendererDocument || ctx.rendererDocument.allows(frame.url))
      } catch { return false }
    }
    return { success: true, data: await ctx.browserWorkspace.command(input, originCurrent) }
  }, { trustedMainFrame: true }),
]

export const browserWorkspaceListeners = [
  listener(SEND_CHANNELS.BROWSER_WORKSPACE_VIEWPORT, browserWorkspaceViewport, (ctx, input) => {
    ctx.browserWorkspace?.viewport(input)
  }, { trustedMainFrame: true }),
]
