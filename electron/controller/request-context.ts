/**
 * electron/controller/request-context.ts — RequestContext
 *
 * route handler 能看到的全部东西。这里不暴露 scope；服务层通过 scope guard 读取它，
 * 这样所有业务入口共享同一套认证失效语义。
 */
import type { BrowserWindow } from 'electron'
import type { AppUpdater } from '../bootstrap/app-updater'
import type { WindowCloseController } from '../bootstrap/window-close'
import type { Backend } from '../bootstrap/build-backend'
import type { MockVideoHostService } from '../service/mock-video-host-service'
import type { RendererDocument } from '../common/renderer-document'

export interface RequestContext {
  readonly rendererDocument?: RendererDocument
  readonly browserWorkspace?: Backend['browserWorkspace']
  readonly connectors: Backend['connectors']
  readonly wechat: Backend['wechat']
  readonly knowledge: Backend['knowledge']
  /** 服务层句柄。任务类路由只该用这几个。 */
  readonly notifications: Backend['notifications']
  readonly skills: Backend['skills']
  readonly tasks: Backend['tasks']
  readonly conversations: Backend['conversations']
  readonly arrangements: Backend['arrangements']
  readonly arrangementDiagnostics: Backend['arrangementDiagnostics']
  readonly attachments: Backend['attachments']
  readonly windowsWechatShare: Backend['windowsWechatShare']
  readonly documentPreviews: Backend['documentPreviews']
  readonly resultFiles: Backend['resultFiles']
  readonly employees: Backend['employees']
  readonly scheduledTasks: Backend['scheduledTasks']
  readonly scheduledCreations: Backend['scheduledCreations']
  readonly media: Backend['media']
  readonly speech: Backend['speech']
  /** Explicit opt-in composition only; isolated harnesses may override it. */
  readonly video?: MockVideoHostService
  /**
   * 后端本体。auth 与 system 路由需要它的生命周期能力：登录要 `stopAll` +
   * `setCurrentUser`，登出要 `signOut`，401 要 `invalidateAuthentication`。
   * 任务类路由不该碰它——它们的入口是上面的服务句柄。
   */
  readonly backend: Backend
  /** 自动更新独立于登录会话；未组装时路由返回普通 IPC 错误。 */
  readonly updater?: AppUpdater
  readonly windowClose?: WindowCloseController
  readonly skillImport?: Backend['skillImport']
  /** 需要父窗口的原生弹框（目录选择）用它。 */
  readonly window: () => BrowserWindow | null
}

export function createRequestContext(
  backend: Backend,
  window: () => BrowserWindow | null,
  updater?: AppUpdater,
  video?: MockVideoHostService,
): RequestContext {
  return {
    browserWorkspace: backend.browserWorkspace,
    connectors: backend.connectors,
    wechat: backend.wechat,
    knowledge: backend.knowledge,
    notifications: backend.notifications,
    skills: backend.skills,
    tasks: backend.tasks,
    conversations: backend.conversations,
    arrangements: backend.arrangements,
    arrangementDiagnostics: backend.arrangementDiagnostics,
    attachments: backend.attachments,
    windowsWechatShare: backend.windowsWechatShare,
    documentPreviews: backend.documentPreviews,
    resultFiles: backend.resultFiles,
    employees: backend.employees,
    scheduledTasks: backend.scheduledTasks,
    scheduledCreations: backend.scheduledCreations,
    media: backend.media,
    speech: backend.speech,
    video: video ?? backend.video,
    backend,
    updater,
    skillImport: backend.skillImport,
    window,
  }
}
