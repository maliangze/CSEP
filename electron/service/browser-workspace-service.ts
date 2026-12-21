import { browserWorkspaceDisplayUrl, browserWorkspaceState, draftBrowserPrefix, runLoginPrefix, scheduleLoginPrefix, type BrowserWorkspaceCommand, type BrowserWorkspaceHostCommand,
  type BrowserWorkspaceState, type BrowserWorkspaceViewport } from '../../src/shared/browser-workspace'
import { redactText } from '../common/redact'
import type { BrowserWorkspaceOwner } from '../domain/browser-workspace'
import { appError } from '../errors/app-error'
import type { TaskReadView } from '../../src/shared/types'
import type { TaskService } from './task-service'

export interface BrowserWorkspaceHost {
  command(owner: BrowserWorkspaceOwner, input: BrowserWorkspaceHostCommand): BrowserWorkspaceState
  viewport(owner: BrowserWorkspaceOwner, input: BrowserWorkspaceViewport): void
}

interface Authorization {
  owner: BrowserWorkspaceOwner
  generation: number
  originCurrent: () => boolean
}

interface ViewportBinding extends Authorization {
  taskId: string
  token: string
  seq: number
}

function sameOwner(expected: BrowserWorkspaceOwner, current: BrowserWorkspaceOwner | null): boolean {
  return current?.memberId === expected.memberId && current.enterpriseId === expected.enterpriseId
}

function safeDisplayText(value: string): string {
  return redactText(value, 240).replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').slice(0, 240)
}

export class BrowserWorkspaceService {
  private pendingViewport?: ViewportBinding
  private activeViewport?: ViewportBinding
  private suspendedGeneration?: number
  private commandSeq = 0

  constructor(
    private readonly host: BrowserWorkspaceHost,
    private readonly currentOwner: () => BrowserWorkspaceOwner | null,
    private readonly tasks: Pick<TaskService, 'get'>,
    private readonly currentGeneration: () => number,
    private readonly ownsSchedule?: (id: string) => Promise<boolean>,
  ) {}

  async command({ taskId, command }: BrowserWorkspaceCommand, originCurrent: () => boolean = () => true): Promise<BrowserWorkspaceState> {
    const owner = this.currentOwner()
    const generation = this.currentGeneration()
    if (!owner || generation === this.suspendedGeneration || !originCurrent()) throw appError('AUTH_REQUIRED')
    const authorization = { owner, generation, originCurrent }
    const seq = ++this.commandSeq
    if (taskId.startsWith(runLoginPrefix)) {
      if (!['state', 'attach', 'cancelRunLogin', 'confirmHandoff', 'select', 'reload'].includes(command.action)) throw appError('INVALID_ARGUMENT')
    } else if (command.action === 'cancelRunLogin') throw appError('INVALID_ARGUMENT')
    if (command.action === 'attach') {
      const binding = { ...authorization, taskId, token: command.token, seq }
      this.pendingViewport = binding
      try {
        await this.authorizeTask(authorization, taskId)
        if (!this.isCurrent(authorization)) throw appError('AUTH_REQUIRED')
        if (this.pendingViewport !== binding) throw appError('INVALID_STATE')
        const state = this.projectState(this.host.command(owner, { taskId, command: { action: 'state' } }))
        this.detachViewport()
        this.activeViewport = binding
        return state
      } finally {
        if (this.pendingViewport === binding) this.pendingViewport = undefined
      }
    }
    await this.authorizeTask(authorization, taskId)
    if (!this.isCurrent(authorization)) throw appError('AUTH_REQUIRED')
    if (command.action === 'openLogin' || command.action === 'releaseLogin') {
      if (!taskId.startsWith(scheduleLoginPrefix) && !(taskId.startsWith(draftBrowserPrefix) && command.action === 'releaseLogin')) throw appError('INVALID_ARGUMENT')
      if (command.action === 'releaseLogin') this.revokeTask(owner, taskId, seq)
    }
    return this.projectState(this.host.command(owner, { taskId, command }))
  }

  viewport(input: BrowserWorkspaceViewport): void {
    const match = (binding?: ViewportBinding) => binding?.token === input.token && binding.taskId === input.taskId
    if (input.release && match(this.pendingViewport)) this.pendingViewport = undefined
    const binding = this.activeViewport
    if (!binding) return
    if (!this.isCurrent(binding) || (input.release && match(binding))) {
      this.detachViewport()
      return
    }
    if (match(binding)) this.host.viewport(binding.owner, input)
  }

  /** Stop accepting calls immediately, while the account lifecycle closes tasks and Chromium views. */
  suspend(): void {
    this.suspendedGeneration = this.currentGeneration()
    this.pendingViewport = undefined
    this.detachViewport()
  }

  revokeTask(owner: BrowserWorkspaceOwner, taskId: string, beforeSeq?: number): void {
    const match = (binding?: ViewportBinding) => binding?.taskId === taskId && sameOwner(owner, binding.owner) &&
      (beforeSeq === undefined || binding.seq < beforeSeq)
    if (match(this.pendingViewport)) this.pendingViewport = undefined
    if (match(this.activeViewport)) this.detachViewport()
  }

  private detachViewport(): void {
    const binding = this.activeViewport
    this.activeViewport = undefined
    if (binding) this.host.viewport(binding.owner, { taskId: binding.taskId, token: binding.token, bounds: null, release: true })
  }

  private isCurrent({ owner, generation, originCurrent }: Authorization): boolean {
    return generation !== this.suspendedGeneration && this.currentGeneration() === generation
      && originCurrent() && sameOwner(owner, this.currentOwner())
  }

  private async authorizeTask(authorization: Authorization, taskId: string): Promise<void> {
    // The owner-scoped host only exposes a run while the login handoff is active.
    if (taskId.startsWith(runLoginPrefix)) return
    if (taskId.startsWith(draftBrowserPrefix) && /^[a-f0-9-]{36}$/.test(taskId.slice(draftBrowserPrefix.length))) return
    if (taskId.startsWith(scheduleLoginPrefix)) {
      if (!await this.ownsSchedule?.(taskId.slice(scheduleLoginPrefix.length))) throw appError('NOT_FOUND')
      return
    }
    const task: TaskReadView = await this.tasks.get(taskId)
    if (!this.isCurrent(authorization)) throw appError('AUTH_REQUIRED')
    if (task.id !== taskId || task.ownerId !== authorization.owner.memberId
      || task.ownerEnterpriseId !== authorization.owner.enterpriseId) throw appError('NOT_FOUND')
    if (task.workType.state !== 'resolved' || task.workType.kind !== 'conversation' || task.scheduledOrigin || task.wechatOrigin) {
      throw appError('INVALID_STATE', { message: '此工作没有浏览器工作区。' })
    }
  }

  private projectState(state: BrowserWorkspaceState): BrowserWorkspaceState {
    return browserWorkspaceState.parse({ ...state, tabs: state.tabs.map(tab => ({
      ...tab, title: safeDisplayText(tab.title), url: browserWorkspaceDisplayUrl(tab.url),
      error: tab.error ? safeDisplayText(tab.error) : null,
      notice: tab.notice ? safeDisplayText(tab.notice) : undefined,
    })) })
  }
}
