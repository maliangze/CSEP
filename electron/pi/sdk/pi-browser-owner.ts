import type { McpRuntime } from './pi-mcp-client'
import type { BrowserHandoffDetection } from '../../domain/browser-handoff'
import { BrowserAccessGuard } from './pi-browser-access-guard'

export type BrowserHandoff = (detection?: BrowserHandoffDetection) => Promise<boolean>
type BrowserFactory = (waitForHuman: BrowserHandoff, accessGuard: BrowserAccessGuard) => Promise<McpRuntime>
type Lease = { cancellation: AbortController; waitForHuman?: BrowserHandoff; pending: number }

/** Owns only the built-in browser, not employee-specific connectors or permissions. */
export class SharedBrowserOwner {
  private runtime?: McpRuntime
  private workspace?: string
  private lease?: Lease
  private idle?: ReturnType<typeof setTimeout>
  private closing: Promise<void> = Promise.resolve()
  private blocked = false
  private retired = false
  private leaseRevision = 0
  private readonly accessGuard = new BrowserAccessGuard()

  constructor(private readonly idleMs = 30 * 60_000) {}

  async acquire(workspace: string, factory: BrowserFactory, waitForHuman?: BrowserHandoff): Promise<McpRuntime> {
    if (this.blocked || this.retired) throw new Error('Browser lease has been revoked.')
    if (this.lease) throw new Error('Browser lease is already active.')
    if (this.idle) clearTimeout(this.idle)
    const lease: Lease = { cancellation: new AbortController(), waitForHuman, pending: 0 }
    this.lease = lease
    const assertLease = () => {
      if (this.lease !== lease || lease.cancellation.signal.aborted) throw new Error('Browser lease has expired.')
    }
    try {
      await this.closing
      assertLease()
      if (this.runtime && this.workspace !== workspace) {
        const previous = this.runtime
        this.runtime = undefined
        await previous.dispose()
        assertLease()
      }
      if (!this.runtime) {
        const runtime = await factory(async detection => {
          const active = this.lease
          if (!active || active.cancellation.signal.aborted || !active.waitForHuman) return false
          return active.waitForHuman(detection)
        }, this.accessGuard)
        if (this.lease !== lease) { await runtime.dispose(); assertLease() }
        this.runtime = runtime
        this.workspace = workspace
      }
      const active = this.runtime!
      active.beginBrowserLease?.()
      const snapshotApproval = active.browserSnapshotApproval
      const routineAccess = active.browserRoutineAccess
      snapshotApproval?.reset()
      routineAccess?.reset()
      return { ...active, prepareBrowserCall: active.prepareBrowserCall && ((name, id, input, context) => {
        if (!active.tools.some(tool => tool.name === name)) return undefined
        assertLease()
        const admission = active.prepareBrowserCall!(name, id, input, context)
        if (admission?.kind !== 'confirm') return admission
        return { ...admission, settle: approved => {
          if (this.lease === lease && !lease.cancellation.signal.aborted) admission.settle(approved)
        } }
      }), browserRoutineAccess: routineAccess && {
        canReadCurrentPage() { assertLease(); return routineAccess.canReadCurrentPage() },
        async claimLink(id, input, signal) {
          assertLease()
          return routineAccess.claimLink(id, input, signal ? AbortSignal.any([signal, lease.cancellation.signal]) : lease.cancellation.signal)
        },
        reset: () => { if (this.lease === lease) routineAccess.reset() },
      }, browserSnapshotApproval: snapshotApproval && {
        claim(id, input) { assertLease(); return snapshotApproval.claim(id, input) },
        reset: () => { if (this.lease === lease) snapshotApproval.reset() },
      }, tools: active.tools.map(tool => ({ ...tool, execute: async (id, input, signal, ...rest) => {
        assertLease()
        const operationSignal = signal ? AbortSignal.any([signal, lease.cancellation.signal]) : lease.cancellation.signal
        operationSignal.throwIfAborted()
        lease.pending++
        try {
          const result = await tool.execute(id, input, operationSignal, ...rest)
          assertLease()
          if (result.details.browserSessionClosed || (result.details.executionUncertain && !result.details.browserWorkspaceRetained)) {
            await this.close()
          } else {
            // The transport no longer holds the completed operation's authority.
            operationSignal.throwIfAborted()
          }
          return result
        } catch (error) {
          if (operationSignal.aborted && this.lease === lease && !active.prepareBrowserCall) await this.close()
          throw error
        } finally { lease.pending-- }
      } })), dispose: async () => {
        if (this.lease !== lease) return
        if (lease.pending) { await this.close(); return }
        this.lease = undefined
        lease.cancellation.abort()
        active.beginBrowserLease?.()
        this.idle = setTimeout(() => { void this.close().catch(() => undefined) }, this.idleMs)
        this.idle.unref()
      } }
    } catch (error) {
      if (this.lease === lease) await this.close()
      throw error
    }
  }

  beginTurn(): void { this.runtime?.beginBrowserLease?.() }
  get revision(): number { return this.leaseRevision }

  resume(): void {
    if (this.retired) throw new Error('Browser owner has been disposed.')
    this.blocked = false
  }

  revoke(): Promise<void> { this.blocked = true; return this.close() }

  dispose(): Promise<void> { this.retired = true; return this.revoke() }

  /** Revoke synchronously, before any asynchronous cleanup can time out. */
  close(): Promise<void> {
    if (this.idle) clearTimeout(this.idle)
    this.idle = undefined
    if (this.lease) this.leaseRevision++
    this.lease?.cancellation.abort()
    this.lease = undefined
    const runtime = this.runtime
    this.runtime = undefined
    this.closing = this.closing.catch(() => undefined).then(() => runtime?.dispose())
    return this.closing
  }
}
