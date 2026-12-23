import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { TaskStatus, type ClientTask, type ClientTaskStatus, type ToolAuthorizationRequest } from '../../src/shared/types'
import {
  TaskDesktopNotifier,
  type DesktopNotificationHandle,
  type DesktopNotificationPayload,
} from './task-desktop-notifier'

interface FakeNotification extends DesktopNotificationHandle {
  payload: DesktopNotificationPayload
  shown: boolean
  closed: boolean
  emit(event: 'click' | 'close' | 'failed'): void
}

function createHarness(options: { supported?: boolean; platform?: NodeJS.Platform; icon?: string; throwOnCreate?: boolean } = {}) {
  const notifications: FakeNotification[] = []
  const openedTaskIds: string[] = []
  const notifier = new TaskDesktopNotifier({
    isSupported: () => options.supported ?? true,
    icon: options.icon ?? 'C:/app/icon.png',
    platform: options.platform ?? 'win32',
    onOpenTask: taskId => { openedTaskIds.push(taskId) },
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
  return { notifier, notifications, openedTaskIds }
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

  it('notifies on tool approval or browser handoff and replaces the toast upon completion', () => {
    const { notifier, notifications } = createHarness()
    notifier.taskListUpdated([makeTask('t-1', TaskStatus.RUNNING, { title: '网页数据采集' })])

    notifier.approvalRequest(makeApproval('t-1', { input: { operation: 'manual-handoff' } }))
    notifier.taskUpdated(makeTask('t-1', TaskStatus.WAITING_APPROVAL, { title: '网页数据采集' }))
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.payload.title, '任务等待确认')
    assert.equal(notifications[0]!.payload.body, '网页数据采集\n浏览器等待登录或验证')

    // Approving resumes execution silently.
    notifier.taskUpdated(makeTask('t-1', TaskStatus.RUNNING, { title: '网页数据采集' }))
    assert.equal(notifications.length, 1)

    // Completing closes the earlier approval notification and posts completion.
    notifier.taskUpdated(makeTask('t-1', TaskStatus.COMPLETED, { title: '网页数据采集' }))
    assert.equal(notifications.length, 2)
    assert.equal(notifications[0]!.closed, true)
    assert.equal(notifications[1]!.payload.title, '任务已完成')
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
})
