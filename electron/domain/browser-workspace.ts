import type { BrowserWorkspaceState } from '../../src/shared/browser-workspace'

/** The host rejected an operation before it dispatched website input. */
export class BrowserWorkspaceActionDenied extends Error {}

export class BrowserWorkspacePolicyDenied extends BrowserWorkspaceActionDenied {}

export class BrowserWorkspaceNavigationFailed extends Error {}

export class BrowserWorkspaceDataResponse extends Error {
  constructor(readonly status: number) {
    super('请求已发送，返回的是原始数据，未展示。请在网页界面继续操作，勿重复提交。')
  }
}

/** The initial origin was requested, but an unapproved top-level redirect was stopped. */
export class BrowserWorkspaceRedirectBlocked extends Error {
  constructor(readonly origin: string) {
    super(`网页尝试跳转到 ${origin}，请在浏览器地址栏手动打开并确认。`)
  }
}

export interface BrowserWorkspaceOwner {
  enterpriseId: string
  memberId: string
}

export type BrowserPageAction =
  | { action: 'snapshot'; generation: string }
  | { action: 'verify'; generation: string; index: number; submit?: boolean }
  | { action: 'verifyKey'; key: string }
  | { action: 'scroll'; container: string; direction?: 'up' | 'down' }
  | { action: 'extract'; container: string; item?: string; limit?: number; offset?: number;
      fields: Array<{ key: string; selector?: string; kind: 'text' | 'link' | 'media' }> }

export interface BrowserPageTransport {
  send(message: object): void
  close(): void
  onmessage?: (message: object) => void
  onclose?: (reason?: string) => void
}

export interface BrowserWorkspacePage {
  readonly id: number
  readonly revision: number
  readonly url: string
  readonly status: number | undefined
  readonly error: string | null
  connect(signal: AbortSignal): BrowserPageTransport
  navigate(url: string, signal: AbortSignal, dispatch: () => Promise<void>): Promise<void>
  inspect(action: BrowserPageAction): Promise<unknown>
  download?(url: string, signal: AbortSignal): Promise<Uint8Array>
}

export interface BrowserWorkspaceAgent {
  beginOperation(signal: AbortSignal): Promise<{ signal: AbortSignal; pauseForReview(): boolean; finish(): void }>
  navigationError(url: string): string | undefined
  state(): BrowserWorkspaceState
  current(): BrowserWorkspacePage | undefined
  open(): BrowserWorkspacePage
  select(id: number): void
  close(id: number): void
  reveal(handoff: boolean): void
  conceal(): void
  finishHandoff(): void
  release(): void
}

export interface BrowserWorkspaceRuntimePort {
  agent(owner: BrowserWorkspaceOwner, taskId: string): BrowserWorkspaceAgent
  close(owner: BrowserWorkspaceOwner, taskId: string): void
}
