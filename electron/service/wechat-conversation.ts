import { createHash } from 'node:crypto'
import type { ConversationQueueStorePort } from '../data/conversation-queue-store'
import type { TaskOwnerScope } from '../data/scope-path'
import type { TaskRunStorePort } from '../data/task-run-store'
import type { WechatMediaStore } from '../data/wechat-media-store'
import type { ActiveWechatWorkspace } from '../domain/wechat-inbox'
import { ConversationContextStore, type ConversationContextStorePort } from '../domain/conversation-context'
import { ConversationQueueService } from './conversation-queue-service'
import type { TaskRuntime } from '../runtime/task-runtime'
import type { TaskManager } from '../runtime/task-manager'
import type { ScopeSource } from './scope-guard'
import { AppError } from '../errors/app-error'
import type { WechatConversationPort, WechatRunKey, WechatRunResult } from './wechat-inbox-service'
import { readWechatRunResult } from './wechat-run-result'

const imageRequestKey = createHash('sha256').update('csep-wechat-current-image-v1').digest('hex')
const workspaceRequestKey = (revision: string) => createHash('sha256').update(`csep-wechat-workspace:${revision}`).digest('hex')

interface Options {
  owner: TaskOwnerScope
  bindingId: string
  taskId: string
  isCurrent(): boolean
  // The start handler matches grants by revision, never by the message or model-selected path.
  textOnlyQueue: Pick<ConversationQueueService, 'enqueue'>
  queueStore: Pick<ConversationQueueStorePort, 'get'>
  runs: Pick<TaskRunStorePort, 'get'>
  context: Pick<ConversationContextStorePort, 'listMessages'>
}

export class WechatConversation implements WechatConversationPort {
  constructor(private readonly options: Options) {}

  async enqueueTextOnly(key: WechatRunKey, text: string, signal: AbortSignal, image?: true, workspaceRevision?: string): Promise<void> {
    this.assertCurrent(key, signal)
    const requestKey = image ? imageRequestKey : workspaceRevision ? workspaceRequestKey(workspaceRevision) : undefined
    await this.options.textOnlyQueue.enqueue(key.taskId, { id: key.runId, prompt: text, ...(requestKey ? { requestKey } : {}) }, async () => {
      this.assertCurrent(key, signal)
      return { knowledge: { mode: 'none', knowledgeBaseIds: [] }, mode: 'strict' }
    })
    this.assertCurrent(key, signal)
  }

  async readResult(key: WechatRunKey, signal: AbortSignal): Promise<WechatRunResult> {
    this.assertCurrent(key, signal)
    const result = await readWechatRunResult(this.options.runs, this.options.context, key, signal)
    this.assertCurrent(key, signal)
    if (result.state !== 'pending') return result
    const record = await this.options.queueStore.get(key.owner, key.taskId)
    this.assertCurrent(key, signal)
    const entry = record?.entries.find(item => item.id === key.runId && item.runId === key.runId)
    return entry && ['cancelled', 'failed'].includes(entry.status) ? { state: 'failed' } : result
  }

  private assertCurrent(key: WechatRunKey, signal: AbortSignal): void {
    signal.throwIfAborted()
    if (key.owner.memberId !== this.options.owner.memberId || key.owner.enterpriseId !== this.options.owner.enterpriseId ||
        key.bindingId !== this.options.bindingId || key.taskId !== this.options.taskId || !this.options.isCurrent()) {
      throw new Error('Inactive WeChat conversation.')
    }
  }
}

interface BindingOptions {
  scope: ScopeSource
  owner: TaskOwnerScope
  bindingId: string
  taskId: string
  modelId: string
  subscriptionId: string
  isCurrent(): boolean
  tasks: Pick<TaskManager, 'createTask' | 'getTask'>
  execution(): Promise<Pick<TaskRuntime, 'startWechatConversation'>>
  isBusy(taskId: string): boolean
  queueStore: ConversationQueueStorePort
  runs: Pick<TaskRunStorePort, 'get' | 'getTaskDir'>
  media?: Pick<WechatMediaStore, 'read'>
  workspace?(): ActiveWechatWorkspace | undefined
  approve?(runId: string, summary: string, signal: AbortSignal): Promise<boolean>
}

/** The transport retains its own journal key. Only admitted input and its result use the shared task ID. */
export function openSharedWechatConversation(options: Pick<BindingOptions, 'owner' | 'taskId' | 'bindingId' | 'scope' | 'isCurrent' | 'runs' | 'queueStore'> & {
  shared: { taskId: string; revision: string; queue: Pick<ConversationQueueService, 'enqueue' | 'drain'> }
}): WechatConversationPort & { stop(): Promise<void>; settled(runId: string): Promise<void> } {
  const { owner, bindingId, taskId, shared, runs, queueStore } = options
  const context = new ConversationContextStore(runs.getTaskDir(owner, shared.taskId))
  const assertCurrent = (key: WechatRunKey, signal: AbortSignal) => {
    signal.throwIfAborted()
    const scope = options.scope.currentScope()
    if (!options.isCurrent() || scope?.memberId !== owner.memberId || scope.enterpriseId !== owner.enterpriseId ||
        key.owner.memberId !== owner.memberId || key.owner.enterpriseId !== owner.enterpriseId || key.bindingId !== bindingId || key.taskId !== taskId) {
      throw new AppError('INVALID_STATE')
    }
  }
  return {
    async enqueueTextOnly(key, prompt, signal, image, revision) {
      assertCurrent(key, signal)
      if (!image && revision !== shared.revision) throw new AppError('INVALID_STATE')
      await shared.queue.enqueue(shared.taskId, { id: key.runId, prompt, wechat: { bindingId, revision: shared.revision, ...(image ? { image } : {}) } }, async () => {
        assertCurrent(key, signal)
        return { mode: 'strict' }
      })
    },
    async readResult(key, signal) {
      assertCurrent(key, signal)
      const record = await queueStore.get(owner, shared.taskId)
      assertCurrent(key, signal)
      const entry = record?.entries.find(entry => entry.id === key.runId && entry.runId === key.runId &&
        entry.wechat?.bindingId === bindingId && entry.wechat.revision === shared.revision)
      if (!entry) return { state: 'pending' }
      if (entry.status === 'cancelled' || entry.status === 'failed') return { state: 'failed' }
      const result = await readWechatRunResult(runs, context, { ...key, taskId: shared.taskId }, signal)
      assertCurrent(key, signal)
      if (result.state === 'pending') await shared.queue.drain(shared.taskId)
      assertCurrent(key, signal)
      return result
    },
    async stop() {},
    async settled() {},
  }
}

/** Construct only after user consent. The caller must stop the handle before replacing the binding. */
export async function openWechatConversation(options: BindingOptions): Promise<WechatConversationPort & {
  stop(): Promise<void>
  settled(runId: string): Promise<void>
  whenIdle(operation: () => Promise<void>): Promise<void>
}> {
  const { owner, taskId, bindingId, queueStore, runs } = options
  let stopped = false
  const current = () => {
    const scope = options.scope.currentScope()
    return !stopped && options.isCurrent() && scope?.memberId === owner.memberId && scope.enterpriseId === owner.enterpriseId
  }
  const assertCurrent = () => { if (!current()) throw new Error('Inactive WeChat binding.') }
  assertCurrent()
  await options.tasks.createTask('个人微信 ClawBot', '', undefined, options.subscriptionId,
    { id: taskId, wechat: { bindingId, modelId: options.modelId }, assertCurrent })
  assertCurrent()
  const queue = new ConversationQueueService({ scope: { currentScope: () => current() ? owner : null }, wechatBindingId: bindingId,
    getTask: id => id === taskId ? options.tasks.getTask(id) : Promise.resolve(null), store: queueStore, isBusy: options.isBusy,
    retry: async () => { throw new Error('WeChat conversations do not replay failed runs.') },
    start: async (_id, entry, signal) => {
      assertCurrent()
      const runtime = await options.execution()
      assertCurrent()
      const stored = entry.requestKey === imageRequestKey ? await options.media?.read(owner, taskId, entry.runId, signal) : undefined
      if (entry.requestKey === imageRequestKey && stored?.info.kind !== 'image') throw new Error('WeChat image unavailable.')
      const image = stored ? { data: stored.bytes.toString('base64'), mimeType: stored.info.mimeType } : undefined
      const currentWorkspace = !image && options.approve ? options.workspace?.() : undefined
      const workspace = currentWorkspace && entry.requestKey === workspaceRequestKey(currentWorkspace.revision) ? currentWorkspace : undefined
      await runtime.startWechatConversation({ taskId, bindingId, runId: entry.runId, text: entry.prompt,
        receivedAt: entry.createdAt, signal, assertBindingCurrent: assertCurrent, image,
        workspace, approve: workspace && options.approve ? (summary, signal) => options.approve!(entry.runId, summary, signal) : undefined })
    },
  })
  const conversation = new WechatConversation({ owner, taskId, bindingId, isCurrent: current,
    textOnlyQueue: queue, queueStore, runs, context: new ConversationContextStore(runs.getTaskDir(owner, taskId)) })
  return {
    stop() { stopped = true; queue.stop(); return queue.waitForWrites(owner, taskId) },
    whenIdle: operation => queue.whenIdle(taskId, operation),
    settled: async runId => {
      if (!current()) return
      try { await queue.settled(taskId, runId, owner) } catch (error) { if (current()) throw error }
    },
    enqueueTextOnly: (key, text, signal, image, workspaceRevision) => {
      if (stopped) throw new Error('Inactive WeChat conversation.')
      return conversation.enqueueTextOnly(key, text, signal, image, workspaceRevision)
    },
    async readResult(key, signal) {
      if (stopped) throw new Error('Inactive WeChat conversation.')
      const result = await conversation.readResult(key, signal)
      if (result.state === 'pending') await queue.drain(taskId)
      assertCurrent()
      signal.throwIfAborted()
      return result
    },
  }
}
