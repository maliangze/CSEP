import { browserWorkspaceDisplayUrl, browserWorkspaceState, type BrowserWorkspaceCommand, type BrowserWorkspaceHostCommand,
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

  constructor(
    private readonly host: BrowserWorkspaceHost,
    private readonly currentOwner: () => BrowserWorkspaceOwner | null,
    private readonly tasks: Pick<TaskService, 'get'>,
    private readonly currentGeneration: () => number,
  ) {}

  async command({ taskId, command }: BrowserWorkspaceCommand, originCurrent: () => boolean = () => true): Promise<BrowserWorkspaceState> {
    const owner = this.currentOwner()
    const generation = this.currentGeneration()
    if (!owner || generation === this.suspendedGeneration || !originCurrent()) throw appError('AUTH_REQUIRED')
    const authorization = { owner, generation, originCurrent }
    if (command.action === 'attach') {
      const binding = { ...authorization, taskId, token: command.token }
      this.pendingViewport = binding
      try {
        const task = await this.tasks.get(taskId)
        this.authorizeTask(authorization, taskId, task)
        if (this.pendingViewport !== binding) throw appError('INVALID_STATE')
        const state = this.projectState(this.host.command(owner, { taskId, command: { action: 'state' } }))
        this.detachViewport()
        this.activeViewport = binding
        return state
      } finally {
        if (this.pendingViewport === binding) this.pendingViewport = undefined
      }
    }
    const task = await this.tasks.get(taskId)
    this.authorizeTask(authorization, taskId, task)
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

  revokeTask(owner: BrowserWorkspaceOwner, taskId: string): void {
    const match = (binding?: ViewportBinding) => binding?.taskId === taskId && sameOwner(owner, binding.owner)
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

  private authorizeTask(authorization: Authorization, taskId: string, task: TaskReadView): void {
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
