import { ScopePath, TaskScopeError, type TaskOwnerScope } from '../data/scope-path'
import { ScriptJobStore } from '../data/script-job-store'
import { ScriptJobManager, type ScriptJobRequest, type ScriptJobSnapshot } from './script-job-manager'
import type { ScriptJobView } from '../../src/shared/script-jobs'

type ScopeAuthority = {
  getCurrentUserScope(): TaskOwnerScope | null
  captureCurrentScopeAssertion(): () => void
}

export interface ScriptJobPublication {
  publish<T>(signal: AbortSignal, background: boolean, operation: (approveCreation: (path: string, bytes: number) => Promise<boolean>) => Promise<T>): Promise<T>
  register(path: string, signal: AbortSignal): Promise<void>
}

export class ScopedScriptJobs {
  private readonly paths: ScopePath
  private readonly store: ScriptJobStore
  private readonly owners = new Map<string, TaskOwnerScope>()
  private readonly loaded = new Map<string, Promise<void>>()
  private manager: ScriptJobManager
  private stopping?: Promise<void>
  private accepting = false

  constructor(userDataDir: string, private readonly authority: ScopeAuthority, private readonly observe?: (job: ScriptJobSnapshot) => void) {
    this.paths = new ScopePath(userDataDir)
    this.store = new ScriptJobStore(userDataDir)
    this.manager = this.createManager()
  }

  enable(): void { if (!this.stopping) this.accepting = true }

  hasActiveBackground(): boolean { return this.manager.hasActiveBackground() }

  async forWork(taskId: string, reauthorize?: ScriptJobRequest['reauthorize']) {
    const { manager, scopeKey, assertCurrent } = await this.forScope()
    const owner = { taskId, scopeKey }
    return {
      assertCurrent,
      submit: (request: Omit<ScriptJobRequest, 'taskId' | 'scopeKey'>) => {
        assertCurrent()
        return manager.submit({ ...request, ...owner, reauthorize, assertEligible: () => { assertCurrent(); request.assertEligible() } })
      },
      list: () => { assertCurrent(); return manager.list(owner) },
      get: (jobId: string) => { assertCurrent(); return manager.get(owner, jobId) },
      promote: (jobId: string) => { assertCurrent(); return manager.promote(owner, jobId) },
      cancel: (jobId: string) => { assertCurrent(); return manager.cancel(owner, jobId) },
    }
  }

  async view(): Promise<ScriptJobView[]> {
    if (!this.accepting) return []
    const { manager, scopeKey, assertCurrent } = await this.forScope()
    assertCurrent()
    return manager.listScope(scopeKey).map(({ jobId, taskId, runId, engine, purpose, state, background, createdAt, startedAt, handedOffAt, endedAt, version, delivery, continuation, recordingFailed, collection }) => ({
      jobId, taskId, runId, engine, purpose, state, background, createdAt, startedAt, handedOffAt, endedAt, version, delivery: delivery?.result.status, continuation, recordingFailed, collection,
    }))
  }

  private async forScope() {
    const manager = this.manager
    const scope = this.authority.getCurrentUserScope()
    if (!scope || !this.accepting) throw new TaskScopeError()
    const scopeKey = this.paths.scopeKey(scope)
    const assertScope = this.authority.captureCurrentScopeAssertion()
    const assertCurrent = () => {
      assertScope()
      if (!this.accepting || this.manager !== manager) throw new TaskScopeError('The script job owner is no longer active.')
    }
    assertCurrent()
    let loaded = this.loaded.get(scopeKey)
    if (!loaded) {
      this.owners.set(scopeKey, scope)
      loaded = this.store.recover(scope).then(records => {
        assertCurrent()
        for (const { execution, delivery, ...record } of records) manager.restore({ ...record, scopeKey,
          execution: execution && { ...execution, stdout: '', stderr: '' },
          delivery: delivery && { result: { status: delivery.status, files: [] }, receipt: delivery.receipt } })
      })
      this.loaded.set(scopeKey, loaded)
      void loaded.catch(() => { if (this.loaded.get(scopeKey) === loaded) this.loaded.delete(scopeKey) })
    }
    await loaded
    assertCurrent()
    return { manager, scopeKey, assertCurrent }
  }

  stopWork(scope: TaskOwnerScope, taskId: string): Promise<void> {
    return this.manager.stopWork({ taskId, scopeKey: this.paths.scopeKey(scope) })
  }

  stopAll(): Promise<void> {
    this.accepting = false
    if (this.stopping) return this.stopping
    const manager = this.manager
    const stopping = manager.stopAll().then(() => {
      this.loaded.clear()
      this.owners.clear()
      this.manager = this.createManager()
      for (const snapshot of manager.uncertain()) this.manager.restore(snapshot)
    }).finally(() => { this.stopping = undefined })
    this.stopping = stopping
    return stopping
  }

  private createManager(): ScriptJobManager {
    return new ScriptJobManager({ persist: ({ scopeKey, execution, delivery, ...record }) => {
      const owner = this.owners.get(scopeKey)
      if (!owner) throw new TaskScopeError()
      const { collection: _collection, recordingFailed: _recordingFailed, ...durable } = record
      return this.store.put(owner, { ...durable, delivery: delivery && { status: delivery.result.status, receipt: delivery.receipt }, execution: execution && {
        status: execution.status, exitCode: execution.exitCode, truncated: execution.truncated,
      } })
    }, onChange: job => {
      const owner = this.authority.getCurrentUserScope()
      if (this.accepting && owner && this.paths.scopeKey(owner) === job.scopeKey) this.observe?.(job)
    } })
  }
}

export type ScriptJobWork = Awaited<ReturnType<ScopedScriptJobs['forWork']>>
