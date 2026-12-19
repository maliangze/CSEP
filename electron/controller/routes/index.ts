/**
 * electron/controller/routes/index.ts — 路由表总装
 *
 * 34 个通道的注册表就是这两个数组。`ipc-contract.test.ts` 按源码断言
 * 「每个 INVOKE / SEND 通道恰有一条 route」，所以漏填一条会在测试里立刻暴露。
 */
import type { Listener, Route } from '../router'
import { skillRoutes } from './skills'
import { authRoutes } from './auth'
import { conversationRoutes } from './conversation'
import { systemListeners, systemRoutes } from './system'
import { taskRoutes } from './task'
import { arrangementRoutes } from './arrangement'
import { computeCreditRoutes } from './compute-credit'
import { profileWalletRoutes } from './profile-wallet'
import { accountSettingsRoutes } from './account-settings'
import { notificationRoutes } from './notifications'
import { updateRoutes } from './update'
import { mediaRoutes } from './media'
import { speechRoutes } from './speech'
import { videoRoutes } from './video'
import { knowledgeRoutes } from './knowledge'
import { documentPreviewRoutes } from './document-preview'
import { attachmentRoutes } from './attachments'
import { resultFileRoutes } from './result-files'
import { skillImportRoutes } from './skill-import'
import { scheduledRoutes } from './scheduled'
import { connectorRoutes } from './connectors'
import { multimediaRoutes } from './multimedia'
import { browserWorkspaceListeners, browserWorkspaceRoutes } from './browser-workspace'

export const routes: readonly Route[] = [
  ...browserWorkspaceRoutes,
  ...multimediaRoutes,
  ...connectorRoutes,
  ...skillImportRoutes,
  ...resultFileRoutes,
  ...scheduledRoutes,
  ...attachmentRoutes,
  ...documentPreviewRoutes,
  ...knowledgeRoutes,
  ...speechRoutes,
  ...authRoutes,
  ...skillRoutes,
  ...taskRoutes,
  ...conversationRoutes,
  ...arrangementRoutes,
  ...computeCreditRoutes,
  ...profileWalletRoutes,
  ...accountSettingsRoutes,
  ...notificationRoutes,
  ...systemRoutes,
  ...updateRoutes,
  ...mediaRoutes,
  ...videoRoutes,
]

export const listeners: readonly Listener[] = [...systemListeners, ...browserWorkspaceListeners]
