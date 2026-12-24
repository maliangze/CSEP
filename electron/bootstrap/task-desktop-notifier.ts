/**
 * electron/bootstrap/task-desktop-notifier.ts — 任务完成/中断/待确认时的系统桌面通知
 *
 * 通过监听任务状态跃迁触发原生桌面消息弹窗（Windows Toast / macOS Notification Center），
 * 仅在任务从执行中状态发生真实跃迁时提示，避免启动加载、重命名或流式日志刷新误触发。
 * 点击通知时恢复并聚焦主窗口，同时定位到对应工作。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TaskStatus, type ClientTask, type ClientTaskStatus, type ToolAuthorizationRequest } from '../../src/shared/types'
import { logger } from '../common/logger'
import { redactText } from '../common/redact'

const log = logger.child('task-desktop-notifier')

export interface DesktopNotificationPayload {
  title: string
  body: string
  icon?: string
}

export interface PrepareDesktopNotificationIconOptions {
  sourcePath: string
  userDataDir: string
  platform?: NodeJS.Platform
  size?: number
  renderPng: (sourcePath: string, size: number) => Buffer | null
}

/**
 * 将应用图标缩放为轻量 PNG 并写入 userData 物理路径，避免打包后 Windows Toast
 * 无法读取 app.asar 内资源或因单图超过 200 KB 被系统忽略。
 */
export function prepareDesktopNotificationIcon(options: PrepareDesktopNotificationIconOptions): string | undefined {
  const platform = options.platform ?? process.platform
  if (platform === 'darwin') return undefined
  const size = options.size ?? 128
  const targetPath = join(options.userDataDir, 'notification-icon.png')
  try {
    const png = options.renderPng(options.sourcePath, size)
    if (png && png.length > 0) {
      let unchanged = false
      try { unchanged = readFileSync(targetPath).equals(png) } catch { /* file does not exist yet */ }
      if (!unchanged) {
        mkdirSync(options.userDataDir, { recursive: true })
        writeFileSync(targetPath, png)
      }
      return targetPath
    }
  } catch (cause) {
    log.warn('failed to prepare desktop notification icon', { cause: cause instanceof Error ? cause.message : String(cause) })
  }
  return options.sourcePath && !options.sourcePath.includes('.asar') ? options.sourcePath : undefined
}

export interface DesktopNotificationHandle {
  on(event: 'click' | 'close' | 'failed', listener: () => void): void
  show(): void
  close(): void
}

export interface WindowForegroundState {
  isDestroyed(): boolean
  isVisible(): boolean
  isMinimized(): boolean
  isFocused(): boolean
}

/** 仅在窗口不可见、已最小化、已关闭或处于后台（未聚焦）时弹出桌面通知。 */
export function shouldShowDesktopNotification(window: WindowForegroundState | null | undefined): boolean {
  if (!window || window.isDestroyed()) return true
  return !window.isVisible() || window.isMinimized() || !window.isFocused()
}

export interface TaskDesktopNotifierOptions {
  isSupported: () => boolean
  shouldNotify?: () => boolean
  createNotification: (payload: DesktopNotificationPayload) => DesktopNotificationHandle
  onOpenTask: (taskId: string) => void
  onFocusWindow?: () => void
  icon?: string
  platform?: NodeJS.Platform
}

interface TrackedTask {
  status: ClientTaskStatus
  activeRunId: string | null
  lastRunId: string | null
  title: string
}

const MAX_TITLE_LENGTH = 48
const MAX_DETAIL_LENGTH = 72

function ownerScopeKey(task: Pick<ClientTask, 'ownerEnterpriseId' | 'ownerId'>): string {
  return `${task.ownerEnterpriseId}:${task.ownerId}`
}

function collapseText(value: string, maxLength: number): string {
  const cleaned = redactText(value, maxLength * 2).replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''
  return cleaned.length <= maxLength ? cleaned : `${cleaned.slice(0, maxLength - 1)}…`
}

function formatTaskTitle(raw: string): string {
  return collapseText(raw, MAX_TITLE_LENGTH) || '未命名工作'
}

function formatBody(taskTitle: string, detail?: string | null): string {
  const safeDetail = detail ? collapseText(detail, MAX_DETAIL_LENGTH) : ''
  if (!safeDetail || safeDetail === taskTitle) return taskTitle
  return `${taskTitle}\n${safeDetail}`
}

function isBrowserManualHandoff(request: ToolAuthorizationRequest): boolean {
  const input = request.input
  return Boolean(input && typeof input === 'object' && 'operation' in input && (input as { operation?: unknown }).operation === 'manual-handoff')
}

function safeSiteHost(raw?: string): string {
  if (!raw) return ''
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    return collapseText(url.host, MAX_TITLE_LENGTH)
  } catch {
    return ''
  }
}

function isActiveStatus(status: ClientTaskStatus): boolean {
  return status === TaskStatus.PENDING || status === TaskStatus.RUNNING || status === TaskStatus.WAITING_APPROVAL
}

function snapshot(task: ClientTask): TrackedTask {
  return {
    status: task.status,
    activeRunId: task.activeRunId ?? null,
    lastRunId: task.lastRunId ?? null,
    title: task.title,
  }
}

export class TaskDesktopNotifier {
  private readonly tracked = new Map<string, TrackedTask>()
  private readonly activeNotifications = new Map<string, DesktopNotificationHandle>()
  private currentScope: string | null = null
  private disposed = false

  constructor(private readonly options: TaskDesktopNotifierOptions) {}

  taskListUpdated(tasks: ClientTask[]): void {
    if (this.disposed) return
    if (tasks.length === 0) {
      this.resetScope(null)
      return
    }
    const nextScope = ownerScopeKey(tasks[0]!)
    if (this.currentScope !== nextScope) {
      this.resetScope(nextScope)
    }
    const presentIds = new Set<string>()
    for (const task of tasks) {
      presentIds.add(task.id)
      this.tracked.set(task.id, snapshot(task))
    }
    for (const id of this.tracked.keys()) {
      if (!presentIds.has(id)) {
        this.tracked.delete(id)
        this.closeTaskNotification(id)
      }
    }
  }

  approvalRequest(request: ToolAuthorizationRequest): void {
    if (this.disposed || this.currentScope === null) return
    const taskTitle = formatTaskTitle(this.tracked.get(request.taskId)?.title ?? '')
    const content = isBrowserManualHandoff(request)
      ? { title: '网页需要登录或验证', body: formatBody(taskTitle, '请返回应用在浏览器中完成登录或验证') }
      : { title: '任务等待确认', body: formatBody(taskTitle, '请返回确认操作后继续') }
    this.present(request.taskId, this.currentScope, content, () => this.options.onOpenTask(request.taskId))
  }

  browserLoginChanged(loginId: string, active: boolean, site?: string): void {
    if (this.disposed) return
    if (!active) {
      this.closeTaskNotification(loginId)
      return
    }
    if (this.currentScope === null) return
    const host = safeSiteHost(site)
    const content = {
      title: '网页需要登录或验证',
      body: host ? formatBody(host, '定时任务需要完成网站登录或验证后继续') : '定时任务需要完成网站登录或验证后继续',
    }
    this.present(loginId, this.currentScope, content, () => this.options.onFocusWindow?.())
  }

  taskUpdated(task: ClientTask): void {
    if (this.disposed) return
    const scope = ownerScopeKey(task)
    if (this.currentScope !== null && this.currentScope !== scope) {
      this.resetScope(scope)
      this.tracked.set(task.id, snapshot(task))
      return
    }
    this.currentScope = scope

    const previous = this.tracked.get(task.id)
    this.tracked.set(task.id, snapshot(task))

    if (task.status === TaskStatus.RUNNING) {
      this.closeTaskNotification(task.id)
    }
    if (!previous || previous.status === task.status || !isActiveStatus(previous.status)) return

    const content = this.buildMessage(previous.status, task)
    if (!content) return
    this.present(task.id, scope, content, () => this.options.onOpenTask(task.id))
  }

  dispose(): void {
    this.disposed = true
    this.resetScope(null)
  }

  private buildMessage(previousStatus: ClientTaskStatus, task: ClientTask): { title: string; body: string } | null {
    const taskTitle = formatTaskTitle(task.title)
    switch (task.status) {
      case TaskStatus.COMPLETED:
        if (previousStatus !== TaskStatus.RUNNING && previousStatus !== TaskStatus.WAITING_APPROVAL) return null
        return { title: '任务已完成', body: taskTitle }
      case TaskStatus.INTERRUPTED:
        return { title: '任务已中断', body: formatBody(taskTitle, task.error || '执行过程中被中断，点击查看详情') }
      case TaskStatus.FAILED:
        return { title: '任务执行失败', body: formatBody(taskTitle, task.error || '点击查看失败原因') }
      case TaskStatus.PAUSED:
        if (previousStatus !== TaskStatus.RUNNING && previousStatus !== TaskStatus.WAITING_APPROVAL) return null
        if (task.error?.trim()) return { title: '任务已中断', body: formatBody(taskTitle, task.error) }
        return { title: '任务已暂停', body: formatBody(taskTitle, '等待进一步操作') }
      default:
        return null
    }
  }

  private present(taskId: string, scope: string, content: { title: string; body: string }, onClick: () => void): void {
    this.closeTaskNotification(taskId)
    if (!this.safeShouldNotify() || !this.safeIsSupported()) return
    const platform = this.options.platform ?? process.platform
    const payload: DesktopNotificationPayload = {
      title: content.title,
      body: content.body,
      // macOS already shows the app bundle icon; supplying an icon adds a duplicate attachment.
      ...(this.options.icon && platform !== 'darwin' ? { icon: this.options.icon } : {}),
    }
    try {
      const handle = this.options.createNotification(payload)
      this.activeNotifications.set(taskId, handle)
      const release = () => {
        if (this.activeNotifications.get(taskId) === handle) this.activeNotifications.delete(taskId)
      }
      handle.on('close', release)
      handle.on('failed', release)
      handle.on('click', () => {
        release()
        if (this.disposed || this.currentScope !== scope) return
        try { onClick() } catch (cause) {
          log.warn('failed to handle desktop notification click', { taskId, cause: cause instanceof Error ? cause.message : String(cause) })
        }
      })
      handle.show()
    } catch (cause) {
      log.warn('desktop task notification failed', { taskId, cause: cause instanceof Error ? cause.message : String(cause) })
    }
  }

  private safeShouldNotify(): boolean {
    if (!this.options.shouldNotify) return true
    try { return this.options.shouldNotify() } catch { return false }
  }

  private safeIsSupported(): boolean {
    try { return this.options.isSupported() } catch { return false }
  }

  private closeTaskNotification(taskId: string): void {
    const existing = this.activeNotifications.get(taskId)
    if (!existing) return
    this.activeNotifications.delete(taskId)
    try { existing.close() } catch { /* ignore OS close errors */ }
  }

  private resetScope(nextScope: string | null): void {
    this.currentScope = nextScope
    this.tracked.clear()
    for (const handle of this.activeNotifications.values()) {
      try { handle.close() } catch { /* ignore OS close errors */ }
    }
    this.activeNotifications.clear()
  }
}
