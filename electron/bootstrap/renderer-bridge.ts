import type { UpdateState } from '../../src/shared/ipc'
import type { SkillImportStateView } from '../../src/shared/skill-import-contracts'
import type { PlanningRecordChange } from '../../src/shared/auto-planning'
import type { NotificationUpdate } from '../../src/shared/notification-contracts'
import type { RendererDocument } from '../common/renderer-document'
/**
 * electron/bootstrap/renderer-bridge.ts — main -> renderer 的唯一推送出口
 *
 * 全后端只有这一个文件调用 `webContents.send`，边界检查会保证推送出口不扩散。
 *
 * 它同时是当前窗口的唯一持有者。窗口在组装之后才创建、可能被关闭后重建，
 * 所以引用必须可变；把这份可变状态收在一个对象里，替掉 main.ts 原来的模块级
 * `mainWindow` 全局，也就不需要 `TaskManager.setMainWindow()` 这类回填接口了。
 */
import type { BrowserWindow } from 'electron'
import type { ArrangementPlanningProgress, ClientTask, TaskExecutionEvent, ToolAuthorizationRequest } from '../../src/shared/types'
import { EVENT_CHANNELS, type EventChannel } from '../controller/channels'
import type { RendererPort } from '../runtime/task-notifier'

export interface RendererBridgeTaskObserver {
  taskUpdated?(task: ClientTask): void
  taskListUpdated?(tasks: ClientTask[]): void
  approvalRequest?(request: ToolAuthorizationRequest): void
}

export class RendererBridge implements RendererPort {
  wechatShareAvailable(): void { this.send(EVENT_CHANNELS.WECHAT_SHARE_AVAILABLE) }
  browserWorkspaceChanged(taskId: string): void { this.send(EVENT_CHANNELS.BROWSER_WORKSPACE_CHANGED, taskId) }
  openTaskNotification(taskId: string): void { this.send(EVENT_CHANNELS.TASK_NOTIFICATION_OPENED, taskId) }
  private window: BrowserWindow | null = null
  private rendererDocument?: RendererDocument
  private stopWatchingExpansion: (() => void) | undefined
  private taskObserver: RendererBridgeTaskObserver | null = null

  setTaskObserver(observer: RendererBridgeTaskObserver | null): void {
    this.taskObserver = observer
  }

  /** 窗口创建后接上，关闭后传 null 断开。 */
  attach(window: BrowserWindow | null, rendererDocument?: RendererDocument): void {
    this.stopWatchingExpansion?.()
    this.stopWatchingExpansion = undefined
    this.window = window
    this.rendererDocument = rendererDocument
    if (!window || window.isDestroyed()) return

    const contents = window.webContents
    let expanded = window.isMaximized() || window.isFullScreen()
    let lastPublished: boolean | undefined
    let htmlFullscreen = false
    let restoringFromHtmlFullscreen = false
    let pendingExpansion: NodeJS.Immediate | undefined
    const scheduleExpansion = () => {
      if (pendingExpansion) return
      // Native events can precede both the HTML event and the new window state.
      pendingExpansion = setImmediate(() => {
        pendingExpansion = undefined
        if (this.currentWindow() !== window || contents.isDestroyed()) return
        const fullscreen = window.isFullScreen()
        if (!htmlFullscreen && !(restoringFromHtmlFullscreen && fullscreen)) {
          expanded = window.isMaximized() || fullscreen
          restoringFromHtmlFullscreen = false
        }
        if (expanded === lastPublished) return
        lastPublished = expanded
        this.send(EVENT_CHANNELS.WINDOW_EXPANDED_CHANGED, expanded)
      })
    }
    const enterHtmlFullscreen = () => { htmlFullscreen = true }
    const leaveHtmlFullscreen = () => {
      htmlFullscreen = false
      // On some platforms the native exit finishes after the HTML event.
      restoringFromHtmlFullscreen = true
      scheduleExpansion()
    }
    window.on('maximize', scheduleExpansion)
    window.on('unmaximize', scheduleExpansion)
    // Windows can restore the window after HTML fullscreen without emitting unmaximize.
    window.on('resize', scheduleExpansion)
    window.on('enter-full-screen', scheduleExpansion)
    window.on('leave-full-screen', scheduleExpansion)
    window.on('enter-html-full-screen', enterHtmlFullscreen)
    window.on('leave-html-full-screen', leaveHtmlFullscreen)
    // Preload starts afresh on reload, including when the window is already expanded.
    const onLoad = () => {
      lastPublished = undefined
      scheduleExpansion()
    }
    contents.on('did-finish-load', onLoad)
    this.stopWatchingExpansion = () => {
      if (pendingExpansion) clearImmediate(pendingExpansion)
      if (!window.isDestroyed()) {
        window.removeListener('maximize', scheduleExpansion)
        window.removeListener('unmaximize', scheduleExpansion)
        window.removeListener('resize', scheduleExpansion)
        window.removeListener('enter-full-screen', scheduleExpansion)
        window.removeListener('leave-full-screen', scheduleExpansion)
        window.removeListener('enter-html-full-screen', enterHtmlFullscreen)
        window.removeListener('leave-html-full-screen', leaveHtmlFullscreen)
      }
      if (!contents.isDestroyed()) contents.removeListener('did-finish-load', onLoad)
    }
  }

  /** 需要父窗口的原生弹框（目录选择）用它，避免第二处窗口引用。 */
  currentWindow(): BrowserWindow | null {
    return this.window && !this.window.isDestroyed() ? this.window : null
  }

  updateStateChanged(state: UpdateState): void {
    this.send(EVENT_CHANNELS.UPDATE_STATE_CHANGED, state)
  }

  windowCloseRequested(requestId: number): void {
    this.send(EVENT_CHANNELS.WINDOW_CLOSE_REQUESTED, requestId)
  }

  skillImportStateChanged(state: SkillImportStateView): void {
    this.send(EVENT_CHANNELS.SKILL_IMPORT_STATE_CHANGED, state)
  }

  notificationUpdated(update: NotificationUpdate): void {
    this.send(EVENT_CHANNELS.NOTIFICATION_UPDATED, update)
  }

  taskUpdated(task: ClientTask): void {
    this.send(EVENT_CHANNELS.TASK_UPDATED, task)
    this.taskObserver?.taskUpdated?.(task)
  }

  taskListUpdated(tasks: ClientTask[]): void {
    this.send(EVENT_CHANNELS.TASK_LIST_UPDATED, tasks)
    this.taskObserver?.taskListUpdated?.(tasks)
  }

  scriptJobsChanged(): void { this.send(EVENT_CHANNELS.SCRIPT_JOBS_CHANGED, null) }

  taskEvent(event: TaskExecutionEvent): void {
    this.send(EVENT_CHANNELS.PI_EVENT, event)
  }

  arrangementPlanningEvent(event: ArrangementPlanningProgress): void {
    this.send(EVENT_CHANNELS.ARRANGEMENT_PLANNING_EVENT, event)
  }

  planningRecordChanged(change: PlanningRecordChange): void {
    this.send(EVENT_CHANNELS.ARRANGEMENT_RECORD_CHANGED, change)
  }

  scheduledCreationsChanged(): void {
    this.send(EVENT_CHANNELS.SCHEDULE_CREATIONS_CHANGED)
  }

  approvalRequest(request: ToolAuthorizationRequest): void {
    this.send(EVENT_CHANNELS.TOOL_APPROVAL_REQUEST, request)
    this.taskObserver?.approvalRequest?.(request)
  }

  /** 认证失效：渲染进程的监听器不接参数，所以这里也不带载荷。 */
  authenticationRequired(): void {
    this.send(EVENT_CHANNELS.AUTH_REQUIRED)
  }

  /**
   * 销毁判定不能省：停机与登出路径上窗口可能已经销毁，
   * 对销毁后的 webContents 调 send 会抛，而这些调用点都在 finally 里。
   */
  private send(channel: EventChannel, ...payload: [unknown] | []): void {
    const window = this.currentWindow()
    if (!window || window.webContents.isDestroyed() ||
        (this.rendererDocument && !this.rendererDocument.allows(window.webContents.getURL()))) return
    window.webContents.send(channel, ...payload)
  }
}


