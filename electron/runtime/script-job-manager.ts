import { createHash, randomUUID } from 'node:crypto'
import { redactText } from '../common/redact'
import { DEFAULT_SCRIPT_JOB_TIMEOUT_MS, SCRIPT_FRONT_WAIT_MS, validScriptJobTimeout } from './script-run-limits'
import type { ScriptExecutionResult } from './script-execution'
import type { PythonExportResult } from '../data/python-export-store'
import type { ScriptJobView } from '../../src/shared/script-jobs'

export interface ScriptJobOwner {
  scopeKey: string
  taskId: string
}

export type ScriptJobState = ScriptJobView['state']

export interface ScriptJobSnapshot extends ScriptJobOwner {
  jobId: string
  runId: string
  callKey: string
  engine: string
  purpose: string
  state: ScriptJobState
  background: boolean
  timeoutMs: number
  createdAt: number
  startedAt?: number
  handedOffAt?: number
  endedAt?: number
  version: number
  execution?: ScriptExecutionResult
  delivery?: { result: PythonExportResult; receipt?: string }
  continuation?: ScriptJobView['continuation']
  collection?: ScriptJobView['collection']
  recordingFailed?: true
}

export type ScriptJobReceipt = { type: 'background'; job: ScriptJobSnapshot } | { type: 'terminal'; job: ScriptJobSnapshot }
export interface ScriptJobExecutionContext {
  signal: AbortSignal
  timeoutMs: number
  started: () => void
  exited: () => void
  reapUnknown: () => void
  reapedFailed: () => void
  reaped: (execution: ScriptExecutionResult, expectsDelivery?: boolean) => void
  isBackground: () => boolean
  delivered: (result: PythonExportResult, receipt?: string) => void
  collecting: (phase: NonNullable<ScriptJobView['collection']>) => void
}
type Runner = (context: ScriptJobExecutionContext) => Promise<ScriptExecutionResult>

export function scriptJobDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

export interface ScriptJobRequest extends ScriptJobOwner {
  runId: string
  callId: string
  engine: string
  purpose: string
  timeoutMs?: number
  background?: boolean
  turnSignal?: AbortSignal
  assertEligible: () => void
  reauthorize?: (signal: AbortSignal) => Promise<void>
  run: Runner
  discard?: () => Promise<void>
  summarize?: (job: ScriptJobSnapshot, signal: AbortSignal) => Promise<boolean>
}
interface Entry {
  snapshot: ScriptJobSnapshot
  key: string
  controller: AbortController
  request?: ScriptJobRequest
  unbind?: () => void
  timer?: ReturnType<typeof setTimeout>
  ready: boolean
  version: number
  exited?: boolean
  transferring?: boolean
  continuation?: (job: ScriptJobSnapshot, signal: AbortSignal) => Promise<boolean>
  writes?: Promise<void>
  visible?: ScriptJobSnapshot
  delivery?: ScriptJobSnapshot['delivery']
  foreground: Promise<ScriptJobReceipt>
  release: (receipt: ScriptJobReceipt) => void
  terminal: Promise<ScriptJobSnapshot>
  settle: (snapshot: ScriptJobSnapshot) => void
}

export class ScriptJobManager {
  private readonly entries = new Map<string, Entry>()
  private readonly calls = new Map<string, Entry>()
  // A released execution slot may still have a terminal write, cleanup or continuation in flight.
  private readonly unsettled = new Set<Entry>()
  private accepting = true
  private draining = false

  constructor(private readonly options: {
    frontWaitMs?: number
    persist?: (snapshot: ScriptJobSnapshot) => Promise<void>
    onChange?: (snapshot: ScriptJobSnapshot) => void
  } = {}) {}

  submit(request: ScriptJobRequest): Promise<ScriptJobReceipt> {
    request.assertEligible()
    request.turnSignal?.throwIfAborted()
    const timeoutMs = request.timeoutMs ?? DEFAULT_SCRIPT_JOB_TIMEOUT_MS
    if (!validScriptJobTimeout(timeoutMs)) throw new Error('Invalid script execution deadline.')
    if (!this.accepting) throw new Error('Script jobs are shutting down.')
    const key = createHash('sha256').update(JSON.stringify([request.scopeKey, request.taskId, request.runId, request.callId])).digest('hex')
    const previous = this.calls.get(key)
    if (previous) {
      void request.discard?.().catch(() => {})
      return previous.foreground
    }
    const pending = Array.from(this.entries.values()).filter(entry => entry.snapshot.state === 'queued')
    if (pending.length >= 32 || pending.filter(entry => this.owns(entry, request)).length >= 8) throw new Error('The script job queue is full.')

    const createdAt = Date.now()
    const snapshot: ScriptJobSnapshot = { jobId: randomUUID(), scopeKey: request.scopeKey, taskId: request.taskId,
      runId: request.runId, callKey: key, engine: request.engine, purpose: redactText(request.purpose, 240), timeoutMs,
      background: request.background === true, state: 'queued', createdAt, handedOffAt: request.background ? createdAt : undefined, version: 1 }
    const foreground = scriptJobDeferred<ScriptJobReceipt>()
    const terminal = scriptJobDeferred<ScriptJobSnapshot>()
    const entry: Entry = { key, snapshot, request, ready: !this.options.persist, version: snapshot.version,
      controller: new AbortController(), foreground: foreground.promise,
      release: foreground.resolve, terminal: terminal.promise, settle: terminal.resolve }
    this.entries.set(snapshot.jobId, entry)
    this.calls.set(key, entry)
    this.unsettled.add(entry)
    if (request.turnSignal) {
      const cancel = () => this.cancelEntry(entry)
      request.turnSignal.addEventListener('abort', cancel, { once: true })
      entry.unbind = () => request.turnSignal?.removeEventListener('abort', cancel)
    }
    const registered = this.persist(entry, snapshot)
    if (!snapshot.background || !registered) this.emit(snapshot)
    const admit = () => {
      if (!entry.request) return
      entry.ready = true
      if (snapshot.background) {
        entry.unbind?.()
        entry.unbind = undefined
        if (registered) this.emit(snapshot)
        entry.release({ type: 'background', job: this.copy(snapshot) })
      }
      this.drain()
    }
    if (registered) void registered.then(admit, () => this.finish(entry, 'failed'))
    else admit()
    return entry.foreground
  }

  restore(snapshot: ScriptJobSnapshot): void {
    if (snapshot.endedAt === undefined) throw new Error('Cannot restore a live script execution.')
    if (this.entries.has(snapshot.jobId) || this.calls.has(snapshot.callKey)) return
    const entry: Entry = { key: snapshot.callKey, snapshot: this.copy(snapshot), ready: false, version: snapshot.version,
      controller: new AbortController(), foreground: Promise.resolve({ type: 'terminal', job: this.copy(snapshot) }),
      terminal: Promise.resolve(this.copy(snapshot)), release() {}, settle() {} }
    this.entries.set(snapshot.jobId, entry)
    this.calls.set(entry.key, entry)
  }

  list(owner: ScriptJobOwner): ScriptJobSnapshot[] {
    return Array.from(this.entries.values()).filter(entry => this.owns(entry, owner)).map(entry => entry.visible ?? entry.snapshot)
      .filter(job => job.background || job.state === 'unknown' || job.endedAt === undefined).map(job => this.copy(job))
  }

  listScope(scopeKey: string): ScriptJobSnapshot[] {
    const rows = [...this.entries.values()].map(entry => entry.visible ?? entry.snapshot).filter(job => job.scopeKey === scopeKey)
    const visible = rows.filter(job => job.endedAt === undefined || job.state === 'unknown')
    const history = rows.filter(job => job.background && job.endedAt !== undefined && job.state !== 'unknown')
      .sort((a, b) => b.endedAt! - a.endedAt!).slice(0, 128)
    return [...visible, ...history].map(job => this.copy(job))
  }

  get(owner: ScriptJobOwner, jobId: string): ScriptJobSnapshot | undefined {
    const entry = this.entries.get(jobId)
    return entry && this.owns(entry, owner) ? this.copy(entry.visible ?? entry.snapshot) : undefined
  }

  promote(owner: ScriptJobOwner, jobId: string): boolean {
    const entry = this.entries.get(jobId)
    return !!entry && this.owns(entry, owner) && this.promoteEntry(entry)
  }

  cancel(owner: ScriptJobOwner, jobId: string): boolean {
    const entry = this.entries.get(jobId)
    return !!entry && this.owns(entry, owner) && this.cancelEntry(entry)
  }

  async stopWork(owner: ScriptJobOwner): Promise<void> {
    await this.stopMatching(entry => this.owns(entry, owner))
  }

  async stopAll(): Promise<void> {
    this.accepting = false
    await this.stopMatching(() => true)
  }

  uncertain(): ScriptJobSnapshot[] {
    return Array.from(this.entries.values()).filter(entry => entry.snapshot.state === 'unknown').map(entry => this.copy(entry.snapshot))
  }

  hasActiveBackground(): boolean {
    return [...this.unsettled].some(entry => entry.snapshot.background)
  }

  private async stopMatching(predicate: (entry: Entry) => boolean): Promise<void> {
    const active = [...this.unsettled].filter(predicate)
    for (const entry of active) this.cancelEntry(entry, false)
    this.drain()
    await Promise.all(active.map(entry => entry.terminal))
  }

  private promoteEntry(entry: Entry): boolean {
    if (!entry.request || !entry.ready || entry.snapshot.background || entry.snapshot.state !== 'running' ||
        entry.exited || entry.transferring) return false
    clearTimeout(entry.timer)
    const promoted = { ...entry.snapshot, background: true, handedOffAt: Date.now(), version: ++entry.version }
    entry.transferring = true
    const commit = () => {
      entry.transferring = false
      if (!entry.request || entry.snapshot.state !== 'running' || entry.exited) return
      entry.unbind?.()
      entry.unbind = undefined
      entry.snapshot = promoted
      this.emit(promoted)
      entry.release({ type: 'background', job: this.copy(promoted) })
    }
    const recorded = this.persist(entry, promoted)
    if (recorded) void recorded.then(() => {
      commit()
      // Cancellation or exit can win while the record is being written. Correct the record,
      // with a higher version, without making a background claim to the caller.
      if (!entry.snapshot.background && entry.snapshot.version < promoted.version) this.update(entry, {})
    }, () => { entry.transferring = false })
    else commit()
    return true
  }

  private cancelEntry(entry: Entry, pump = true): boolean {
    if (entry.continuation && !entry.controller.signal.aborted) {
      entry.controller.abort()
      this.update(entry, { continuation: 'cancelled' })
      return true
    }
    if (!entry.request || entry.snapshot.state === 'cancelling') return false
    if (entry.snapshot.state === 'queued') {
      this.finish(entry, 'cancelled', undefined, pump)
      return true
    }
    this.update(entry, { state: 'cancelling' })
    clearTimeout(entry.timer)
    entry.controller.abort()
    return true
  }

  private drain(): void {
    if (!this.accepting || this.draining) return
    this.draining = true
    try {
      const active = Array.from(this.entries.values()).filter(entry => entry.snapshot.state === 'unknown' ||
        entry.request && entry.snapshot.state !== 'queued')
      for (const entry of this.entries.values()) {
        if (active.length >= 5) break
        if (!entry.ready || entry.snapshot.state !== 'queued' || active.filter(other => this.owns(other, entry.snapshot)).length >= 2) continue
        active.push(entry)
        const starting = this.update(entry, { state: 'starting' })
        if (starting) void starting.then(() => this.execute(entry), () => this.finish(entry,
          entry.controller.signal.aborted ? 'cancelled' : 'failed'))
        else void this.execute(entry)
      }
    } finally { this.draining = false }
  }

  private async execute(entry: Entry): Promise<void> {
    // Yield so a synchronous rejection cannot strand queued entries during drain().
    await Promise.resolve()
    const request = entry.request!
    let started = false, unknown = false, reapedFailed = false, recovered: ScriptExecutionResult | undefined
    try {
      entry.controller.signal.throwIfAborted()
      request.assertEligible()
      if (request.reauthorize) await request.reauthorize(entry.controller.signal)
      entry.controller.signal.throwIfAborted()
      request.assertEligible()
      const execution = await request.run({ signal: entry.controller.signal, timeoutMs: entry.snapshot.timeoutMs,
        reapUnknown: () => { unknown = true },
        reapedFailed: () => { reapedFailed = true; entry.exited = true; clearTimeout(entry.timer) },
        reaped: (result, expectsDelivery) => {
          recovered = result
          entry.exited = true
          clearTimeout(entry.timer)
          // Layout or scope checks can fail before the collector reports its receipt.
          if (expectsDelivery && result.status === 'finished' && result.exitCode === 0) {
            entry.delivery ??= { result: { status: 'failed', files: [] } }
          }
        },
        isBackground: () => entry.snapshot.background,
        collecting: phase => { if (entry.snapshot.collection !== phase && !entry.controller.signal.aborted) this.update(entry, { collection: phase }) },
        delivered: (result, receipt) => { entry.delivery = { result: structuredClone(result), receipt } },
        exited: () => { entry.exited = true; clearTimeout(entry.timer) }, started: () => {
        if (started || entry.controller.signal.aborted) return
        started = true
        this.update(entry, { state: 'running', startedAt: Date.now() })
        const wait = this.options.frontWaitMs ?? SCRIPT_FRONT_WAIT_MS
        if (!entry.snapshot.background && entry.snapshot.timeoutMs > wait) {
          entry.timer = setTimeout(() => this.promoteEntry(entry), wait)
        }
      } })
      const state = execution.status === 'finished' && execution.exitCode !== 0 ? 'failed' : execution.status
      this.finish(entry, state, execution)
    } catch {
      // A runner that actually started but cannot prove reaping must not claim cancellation.
      this.finish(entry, unknown || (started && !recovered && !reapedFailed) ? 'unknown' : reapedFailed ? 'failed' : recovered
        ? recovered.status === 'finished' && recovered.exitCode !== 0 ? 'failed' : recovered.status
        : entry.controller.signal.aborted ? 'cancelled' : 'failed', recovered)
    }
  }

  private finish(entry: Entry, state: ScriptJobState, execution?: ScriptExecutionResult, pump = true): void {
    if (!entry.request) return
    const discard = entry.request.discard
    if (entry.snapshot.background && state === 'finished' && !entry.controller.signal.aborted &&
      (!entry.delivery || entry.delivery.result.status === 'saved')) entry.continuation = entry.request.summarize
    entry.request = undefined
    entry.unbind?.()
    entry.unbind = undefined
    clearTimeout(entry.timer)
    const recorded = this.update(entry, { state, endedAt: Date.now(), collection: undefined, delivery: entry.delivery,
      ...(entry.continuation && { continuation: 'pending' }), ...(execution && { execution: { ...execution,
      stdout: redactText(execution.stdout, 16 * 1024), stderr: redactText(execution.stderr, 16 * 1024) } }) }, false)
    entry.delivery = undefined
    const snapshot = this.copy(entry.snapshot)
    const settle = async () => {
      await discard?.().catch(() => {})
      entry.release({ type: 'terminal', job: snapshot })
      if (entry.continuation) await this.summarize(entry)
      await entry.writes
      this.unsettled.delete(entry)
      entry.settle(this.copy(entry.snapshot))
    }
    if (recorded) void recorded.then(() => {
      if (entry.snapshot.version === snapshot.version) this.emit(snapshot)
      return settle()
    }, () => {
      if (entry.continuation && !entry.controller.signal.aborted) this.update(entry, { continuation: 'needs-review' })
      entry.continuation = undefined
      this.emit(entry.snapshot)
      return settle()
    })
    else { this.emit(snapshot); void settle() }
    if (pump) this.drain()
  }

  private async summarize(entry: Entry): Promise<void> {
    const continuation = entry.continuation!
    const signal = entry.controller.signal
    try {
      if (signal.aborted) return
      await this.update(entry, { continuation: 'processing' })
      signal.throwIfAborted()
      const completed = await continuation(this.copy(entry.snapshot), signal)
      if (!signal.aborted) await this.update(entry, { continuation: completed ? 'done' : 'needs-review' })
    } catch {
      if (!signal.aborted) this.update(entry, { continuation: 'needs-review' })
    } finally { entry.continuation = undefined }
  }

  private update(entry: Entry, patch: Partial<ScriptJobSnapshot>, notify = true): Promise<void> | undefined {
    const settle = (patch.endedAt !== undefined || entry.snapshot.endedAt !== undefined) && !!this.options.persist
    if (settle) entry.visible ??= { ...entry.snapshot, delivery: undefined }
    entry.snapshot = { ...entry.snapshot, ...patch, version: ++entry.version }
    const write = this.persist(entry, entry.snapshot)
    if (settle && write) {
      const saved = entry.snapshot
      void write.then(() => {
        if (entry.visible && entry.visible.version <= saved.version) entry.visible = saved
        if (notify && entry.snapshot.version === saved.version) this.emit(saved)
      }, () => {
        if (entry.snapshot.version !== saved.version) return
        entry.visible = { ...saved, recordingFailed: true }
        this.emit(entry.visible)
      })
    } else if (notify) this.emit(entry.snapshot)
    return write
  }

  private persist(entry: Entry, value: ScriptJobSnapshot): Promise<void> | undefined {
    if (!this.options.persist) return undefined
    const snapshot = this.copy(value)
    const write = (entry.writes ?? Promise.resolve()).then(() => this.options.persist!(snapshot))
    entry.writes = write.catch(() => {})
    return write
  }

  private emit(snapshot: ScriptJobSnapshot): void {
    try { this.options.onChange?.(this.copy(snapshot)) } catch { /* Observer failure cannot change process ownership. */ }
  }

  private copy(snapshot: ScriptJobSnapshot): ScriptJobSnapshot {
    return { ...snapshot, execution: snapshot.execution && { ...snapshot.execution }, delivery: snapshot.delivery && structuredClone(snapshot.delivery) }
  }

  private owns(entry: Entry, owner: ScriptJobOwner): boolean {
    return entry.snapshot.scopeKey === owner.scopeKey && entry.snapshot.taskId === owner.taskId
  }
}
