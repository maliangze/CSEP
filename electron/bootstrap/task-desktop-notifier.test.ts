import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { TaskStatus, type ClientTask, type ClientTaskStatus, type ToolAuthorizationRequest } from '../../src/shared/types'
import {
  prepareDesktopNotificationIcon,
  shouldShowDesktopNotification,
  TaskDesktopNotifier,
  type DesktopNotificationHandle,
  type DesktopNotificationPayload,
  type WindowForegroundState,
} from './task-desktop-notifier'

interface FakeNotification extends DesktopNotificationHandle {
  payload: DesktopNotificationPayload
  shown: boolean
  closed: boolean
  emit(event: 'click' | 'close' | 'failed'): void
}

function createHarness(options: {
  supported?: boolean
  shouldNotify?: () => boolean
  platform?: NodeJS.Platform
  icon?: string
  throwOnCreate?: boolean
} = {}) {
  const notifications: FakeNotification[] = []
  const openedTaskIds: string[] = []
  let focusedCount = 0
  const notifier = new TaskDesktopNotifier({
    isSupported: () => options.supported ?? true,
    ...(options.shouldNotify ? { shouldNotify: options.shouldNotify } : {}),
    icon: options.icon ?? 'C:/app/icon.png',
    platform: options.platform ?? 'win32',
    onOpenTask: taskId => { openedTaskIds.push(taskId) },
    onFocusWindow: () => { focusedCount += 1 },
    createNotification: payload => {
      if (options.throwOnCreate) throw new Error('OS toast unavailable')
      const listeners = new Map<string, Array<() => void>>()
      const handle: FakeNotification = {
        payload,
        shown: false,
        closed: false,
        on(event, listener) {
          const list = listeners.get(event) ?? []
          list.push(listener)
          listeners.set(event, list)
        },
        show() { handle.shown = true },
        close() { handle.closed = true },
        emit(event) {
          for (const listener of listeners.get(event) ?? []) listener()
        },
      }
      notifications.push(handle)
      return handle
    },
  })
  return { notifier, notifications, openedTaskIds, getFocusedCount: () => focusedCount }
}

function makeTask(id: string, status: ClientTaskStatus, overrides: Partial<ClientTask> = {}): ClientTask {
  return {
    id,
    title: '季度经营分析与汇报',
    prompt: '请帮我整理季度经营分析',
    status,
    workDir: null,
    createdAt: 1,
    startedAt: status === TaskStatus.PENDING ? null : 2,
    completedAt: status === TaskStatus.COMPLETED || status === TaskStatus.FAILED ? 3 : null,
    error: null,
    files: [],
    logs: [],
    ownerId: 'user-1',
    ownerEnterpriseId: 'ent-1',
    activeRunId: status === TaskStatus.RUNNING || status === TaskStatus.WAITING_APPROVAL ? 'run-1' : null,
    lastRunId: status === TaskStatus.COMPLETED || status === TaskStatus.FAILED ? 'run-1' : null,
    ...overrides,
  }
}

function makeApproval(taskId: string, overrides: Partial<ToolAuthorizationRequest> = {}): ToolAuthorizationRequest {
  return {
    requestId: 'req-1',
    taskId,
    runId: 'run-1',
    subscriptionId: 'sub-1',
    toolName: 'bash',
    input: {},
    timestamp: 10,
    ...overrides,
  }
}

describe('TaskDesktopNotifier', () => {
  it('seeds historical tasks via taskListUpdated without emitting notifications', () => {
    const { notifier, notifications } = createHarness()
    notifier.taskListUpdated([
      makeTask('t-done', TaskStatus.COMPLETED),
      makeTask('t-fail', TaskStatus.FAILED, { error: 'network failed' }),
      makeTask('t-int', TaskStatus.INTERRUPTED),
      makeTask('t-pause', TaskStatus.PAUSED),
    ])
    assert.equal(notifications.length, 0)

    // Same-status updates (rename, pin, log edits) must never notify.
    notifier.taskUpdated(makeTask('t-done', TaskStatus.COMPLETED, { title: '已重命名', pinnedAt: 100 }))
    assert.equal(notifications.length, 0)
  })

  it('notifies on completion and opens the task when clicked', () => {
    const { notifier, notifications, openedTaskIds } = createHarness()
    const pending = makeTask('t-1', TaskStatus.PENDING, { title: '开始新对话' })
    notifier.taskListUpdated([pending])
    notifier.taskUpdated(makeTask('t-1', TaskStatus.RUNNING, { title: '开始新对话' }))
    assert.equal(notifications.length, 0)

    notifier.taskUpdated(makeTask('t-1', TaskStatus.COMPLETED, { title: '开始新对话' }))
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.shown, true)
    assert.deepEqual(notifications[0]!.payload, {
      title: '任务已完成',
      body: '开始新对话',
      icon: 'C:/app/icon.png',
    })

    notifications[0]!.emit('click')
    assert.deepEqual(openedTaskIds, ['t-1'])
  })

  it('notifies again for a subsequent completed turn in the same conversation', () => {
    const { notifier, notifications } = createHarness()
    notifier.taskListUpdated([makeTask('t-1', TaskStatus.COMPLETED, { title: '持续对话' })])
    notifier.taskUpdated(makeTask('t-1', TaskStatus.PENDING, { title: '持续对话' }))
    notifier.taskUpdated(makeTask('t-1', TaskStatus.RUNNING, { title: '持续对话', activeRunId: 'run-2' }))
    assert.equal(notifications.length, 0)

    notifier.taskUpdated(makeTask('t-1', TaskStatus.COMPLETED, { title: '持续对话', lastRunId: 'run-2' }))
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.payload.title, '任务已完成')
  })

  it('notifies on interruption, stop reason pause, plain pause, and failure with redacted details', () => {
    const { notifier, notifications } = createHarness()
    notifier.taskListUpdated([
      makeTask('t-int', TaskStatus.RUNNING, { title: '中断任务' }),
      makeTask('t-stop', TaskStatus.RUNNING, { title: '超时任务' }),
      makeTask('t-pause', TaskStatus.RUNNING, { title: '等待输入任务' }),
      makeTask('t-fail', TaskStatus.RUNNING, { title: '失败任务' }),
    ])

    notifier.taskUpdated(makeTask('t-int', TaskStatus.INTERRUPTED, { title: '中断任务' }))
    notifier.taskUpdated(makeTask('t-stop', TaskStatus.PAUSED, { title: '超时任务', error: '定时任务执行超时' }))
    notifier.taskUpdated(makeTask('t-pause', TaskStatus.PAUSED, { title: '等待输入任务', error: null }))
    notifier.taskUpdated(makeTask('t-fail', TaskStatus.FAILED, {
      title: '失败任务',
      error: '请求失败 Bearer secret-token-12345',
    }))

    assert.equal(notifications.length, 4)
    assert.deepEqual(notifications[0]!.payload, {
      title: '任务已中断',
      body: '中断任务\n执行过程中被中断，点击查看详情',
      icon: 'C:/app/icon.png',
    })
    assert.deepEqual(notifications[1]!.payload, {
      title: '任务已中断',
      body: '超时任务\n定时任务执行超时',
      icon: 'C:/app/icon.png',
    })
    assert.deepEqual(notifications[2]!.payload, {
      title: '任务已暂停',
      body: '等待输入任务\n等待进一步操作',
      icon: 'C:/app/icon.png',
    })
    assert.equal(notifications[3]!.payload.title, '任务执行失败')
    assert.match(notifications[3]!.payload.body, /Bearer \[redacted\]/)
    assert.doesNotMatch(notifications[3]!.payload.body, /secret-token-12345/)
  })

  it('notifies on browser login handoff and tool approval even when WAITING_APPROVAL arrives before approvalRequest', () => {
    const { notifier, notifications, openedTaskIds } = createHarness()
    notifier.taskListUpdated([
      makeTask('t-1', TaskStatus.RUNNING, { title: '网页数据采集' }),
      makeTask('t-2', TaskStatus.RUNNING, { title: '本地文件整理' }),
    ])

    // Real runtime order: taskUpdated(WAITING_APPROVAL) runs before approvalRequest().
    notifier.taskUpdated(makeTask('t-1', TaskStatus.WAITING_APPROVAL, { title: '网页数据采集' }))
    assert.equal(notifications.length, 0)
    notifier.approvalRequest(makeApproval('t-1', { input: { operation: 'manual-handoff', embedded: true } }))
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.payload.title, '网页需要登录或验证')
    assert.equal(notifications[0]!.payload.body, '网页数据采集\n请返回应用在浏览器中完成登录或验证')
    notifications[0]!.emit('click')
    assert.deepEqual(openedTaskIds, ['t-1'])

    // Ordinary tool approval uses the standard confirmation copy.
    notifier.taskUpdated(makeTask('t-2', TaskStatus.WAITING_APPROVAL, { title: '本地文件整理' }))
    notifier.approvalRequest(makeApproval('t-2', { toolName: 'bash', input: { command: 'rm -rf /secret' } }))
    assert.equal(notifications.length, 2)
    assert.equal(notifications[1]!.payload.title, '任务等待确认')
    assert.equal(notifications[1]!.payload.body, '本地文件整理\n请返回确认操作后继续')

    // Approving t-2 without clicking its toast resumes execution silently and closes the unclicked toast.
    notifier.taskUpdated(makeTask('t-2', TaskStatus.RUNNING, { title: '本地文件整理' }))
    assert.equal(notifications[1]!.closed, true)
    assert.equal(notifications.length, 2)

    // Completing t-1 posts completion.
    notifier.taskUpdated(makeTask('t-1', TaskStatus.RUNNING, { title: '网页数据采集' }))
    notifier.taskUpdated(makeTask('t-1', TaskStatus.COMPLETED, { title: '网页数据采集' }))
    assert.equal(notifications.length, 3)
    assert.equal(notifications[2]!.payload.title, '任务已完成')
  })

  it('notifies when a scheduled run requires website login and focuses the window on click', () => {
    const { notifier, notifications, getFocusedCount } = createHarness()
    notifier.taskListUpdated([makeTask('t-1', TaskStatus.RUNNING)])

    notifier.browserLoginChanged('run-login-abc', true, 'https://erp.example.com/login?token=secret123')
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.payload.title, '网页需要登录或验证')
    assert.equal(notifications[0]!.payload.body, 'erp.example.com\n定时任务需要完成网站登录或验证后继续')
    assert.doesNotMatch(notifications[0]!.payload.body, /secret123/)

    notifications[0]!.emit('click')
    assert.equal(getFocusedCount(), 1)

    // Completing an unclicked scheduled login prompt closes its active toast.
    notifier.browserLoginChanged('run-login-def', true, 'https://portal.example.com')
    assert.equal(notifications.length, 2)
    notifier.browserLoginChanged('run-login-def', false)
    assert.equal(notifications[1]!.closed, true)
  })

  it('omits explicit icon on macOS and stays silent when unsupported or throwing', () => {
    const mac = createHarness({ platform: 'darwin' })
    mac.notifier.taskListUpdated([makeTask('t-1', TaskStatus.RUNNING, { title: '整理周报' })])
    mac.notifier.taskUpdated(makeTask('t-1', TaskStatus.COMPLETED, { title: '整理周报' }))
    assert.equal(mac.notifications.length, 1)
    assert.equal('icon' in mac.notifications[0]!.payload, false)

    const unsupported = createHarness({ supported: false })
    unsupported.notifier.taskListUpdated([makeTask('t-1', TaskStatus.RUNNING)])
    unsupported.notifier.taskUpdated(makeTask('t-1', TaskStatus.COMPLETED))
    assert.equal(unsupported.notifications.length, 0)

    const failing = createHarness({ throwOnCreate: true })
    failing.notifier.taskListUpdated([makeTask('t-1', TaskStatus.RUNNING)])
    assert.doesNotThrow(() => failing.notifier.taskUpdated(makeTask('t-1', TaskStatus.COMPLETED)))
  })

  it('closes active notifications and ignores stale clicks after logout, scope change, or dispose', () => {
    const { notifier, notifications, openedTaskIds } = createHarness()
    notifier.taskListUpdated([makeTask('t-1', TaskStatus.RUNNING, { ownerId: 'user-1', ownerEnterpriseId: 'ent-1' })])
    notifier.taskUpdated(makeTask('t-1', TaskStatus.COMPLETED, { ownerId: 'user-1', ownerEnterpriseId: 'ent-1' }))
    assert.equal(notifications.length, 1)

    // Logout clears scope and closes active notifications.
    notifier.taskListUpdated([])
    assert.equal(notifications[0]!.closed, true)
    notifications[0]!.emit('click')
    assert.deepEqual(openedTaskIds, [])

    // Another account loads and runs a task, then app disposes during shutdown.
    notifier.taskListUpdated([makeTask('t-2', TaskStatus.RUNNING, { ownerId: 'user-2', ownerEnterpriseId: 'ent-2' })])
    notifier.dispose()
    notifier.taskUpdated(makeTask('t-2', TaskStatus.INTERRUPTED, { ownerId: 'user-2', ownerEnterpriseId: 'ent-2' }))
    assert.equal(notifications.length, 1)
  })

  it('suppresses desktop notifications while the window is visible, unminimized, and focused', () => {
    const windowState = (overrides: Partial<Record<'destroyed' | 'visible' | 'minimized' | 'focused', boolean>> = {}): WindowForegroundState => ({
      isDestroyed: () => overrides.destroyed ?? false,
      isVisible: () => overrides.visible ?? true,
      isMinimized: () => overrides.minimized ?? false,
      isFocused: () => overrides.focused ?? true,
    })

    assert.equal(shouldShowDesktopNotification(null), true)
    assert.equal(shouldShowDesktopNotification(windowState({ destroyed: true })), true)
    assert.equal(shouldShowDesktopNotification(windowState({ visible: false })), true)
    assert.equal(shouldShowDesktopNotification(windowState({ minimized: true })), true)
    assert.equal(shouldShowDesktopNotification(windowState({ focused: false })), true)
    assert.equal(shouldShowDesktopNotification(windowState({ visible: true, minimized: false, focused: true })), false)

    let allow = false
    const { notifier, notifications } = createHarness({ shouldNotify: () => allow })
    notifier.taskListUpdated([makeTask('t-1', TaskStatus.RUNNING, { title: '前台任务' })])
    notifier.taskUpdated(makeTask('t-1', TaskStatus.COMPLETED, { title: '前台任务' }))
    assert.equal(notifications.length, 0)

    // Switch to background -> notify on waiting approval.
    allow = true
    notifier.taskUpdated(makeTask('t-1', TaskStatus.PENDING, { title: '后台任务' }))
    notifier.taskUpdated(makeTask('t-1', TaskStatus.RUNNING, { title: '后台任务' }))
    notifier.taskUpdated(makeTask('t-1', TaskStatus.WAITING_APPROVAL, { title: '后台任务' }))
    notifier.approvalRequest(makeApproval('t-1', { input: { operation: 'manual-handoff' } }))
    assert.equal(notifications.length, 1)

    // Return to foreground and resume -> old approval toast closes and completion stays silent.
    allow = false
    notifier.taskUpdated(makeTask('t-1', TaskStatus.RUNNING, { title: '后台任务' }))
    assert.equal(notifications[0]!.closed, true)
    notifier.taskUpdated(makeTask('t-1', TaskStatus.COMPLETED, { title: '后台任务' }))
    assert.equal(notifications.length, 1)
  })
})

describe('prepareDesktopNotificationIcon', () => {
  it('writes and refreshes a physical PNG in userData on Windows and skips macOS', t => {
    const dir = mkdtempSync(join(tmpdir(), 'yutong-notify-icon-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const v1 = Buffer.from([137, 80, 78, 71, 1])
    const v2 = Buffer.from([137, 80, 78, 71, 2])
    const sizes: number[] = []

    const first = prepareDesktopNotificationIcon({
      sourcePath: 'C:/app/resources/app.asar/out/main/chunks/icon.png',
      userDataDir: dir,
      platform: 'win32',
      renderPng: (_path, size) => { sizes.push(size); return v1 },
    })
    assert.equal(first, join(dir, 'notification-icon.png'))
    assert.deepEqual(readFileSync(first!), v1)
    assert.deepEqual(sizes, [128])

    const updated = prepareDesktopNotificationIcon({
      sourcePath: 'C:/app/resources/app.asar/out/main/chunks/icon.png',
      userDataDir: dir,
      platform: 'win32',
      renderPng: () => v2,
    })
    assert.equal(updated, first)
    assert.deepEqual(readFileSync(updated!), v2)

    assert.equal(prepareDesktopNotificationIcon({
      sourcePath: '/Applications/Yutong.app/Contents/Resources/app.asar/icon.png',
      userDataDir: dir,
      platform: 'darwin',
      renderPng: () => assert.fail('macOS should not render a notification attachment icon'),
    }), undefined)
  })

  it('falls back to a non-asar source path and omits unreadable asar paths on failure', t => {
    const dir = mkdtempSync(join(tmpdir(), 'yutong-notify-fallback-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    assert.equal(prepareDesktopNotificationIcon({
      sourcePath: 'C:/dev/build/icon.png',
      userDataDir: dir,
      platform: 'win32',
      renderPng: () => null,
    }), 'C:/dev/build/icon.png')

    assert.equal(prepareDesktopNotificationIcon({
      sourcePath: 'C:/app/resources/app.asar/out/main/chunks/icon.png',
      userDataDir: dir,
      platform: 'win32',
      renderPng: () => { throw new Error('decode failed') },
    }), undefined)
  })

  it('keeps main.ts wired to client-startup, Yutong mainWindowIconPath, and TaskDesktopNotifier', () => {
    const mainSource = readFileSync(new URL('../main.ts', import.meta.url), 'utf8')
    assert.match(mainSource, /import\s+['"]\.\/bootstrap\/client-startup['"]/)
    assert.match(mainSource, /prepareDesktopNotificationIcon\(\{[\s\S]*sourcePath:\s*mainWindowIconPath/)
    assert.match(mainSource, /bridge\.setTaskObserver\(taskDesktopNotifier\)/)
  })
})
