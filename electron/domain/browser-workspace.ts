import type { BrowserWorkspaceState } from '../../src/shared/browser-workspace'

/** The host rejected an operation before it dispatched website input. */
export class BrowserWorkspaceActionDenied extends Error {}

export class BrowserWorkspacePolicyDenied extends BrowserWorkspaceActionDenied {}

export class BrowserWorkspaceNavigationFailed extends Error {}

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
  | { action: 'probe' }
  | { action: 'resolve' | 'focus'; generation: string; index: number }
  | { action: 'select' | 'check'; generation: string; index: number; values: string[] }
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
  navigate(url: string, signal: AbortSignal): Promise<void>
  back(): void
  inspect(action: BrowserPageAction): Promise<unknown>
  click(x: number, y: number, clickCount: number, button: 'left' | 'middle' | 'right'): Promise<void>
  type(text: string): Promise<void>
  key(key: string): Promise<void>
  screenshot(): Promise<Uint8Array>
}

export interface BrowserWorkspaceAgent {
  beginOperation(signal: AbortSignal): Promise<{ signal: AbortSignal; finish(): void }>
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
