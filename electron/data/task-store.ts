/**
 * electron/data/task-store.ts — 任务快照的读写
 *
 * 原子写与 `.bak` / 隔离语义在 `atomic-file.ts`，路径推导在 `scope-path.ts`。
 * 这里只剩两件事：快照的**校验**（跨 scope 的条目一律丢掉）与 scope 级写串行化。
 */
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { TaskStatus, type ClientTask, type ClientTaskLog } from '../../src/shared/types'
import { externalResultReceiptSchema, localMediaReceiptSchema, resultSaveIntentSchema } from '../../src/shared/result-files'
import { cloudDocumentResultSchema } from '../../src/shared/cloud-document-result'
import { scheduledFollowupSchema } from '../../src/shared/scheduled-output-requirements'
import { describeError } from '../common/redact'
import { logger } from '../common/logger'
import { wechatTaskOrigin } from '../domain/wechat-inbox'
import { pathExists, readJsonWithBackup, writeJsonAtomic } from './atomic-file'
import { ScopePath, type TaskOwnerScope } from './scope-path'
import { WriteChain } from './write-chain'

const log = logger.child('task-store')

export class TaskPersistenceError extends Error {
  constructor(message = 'Task history could not be persisted.') {
    super(message)
    this.name = 'TaskPersistenceError'
  }
}

interface PersistedTaskStore {
  version: 3
  owner: TaskOwnerScope
  updatedAt: number
  tasks: ClientTask[]
}

function isTaskStatus(value: unknown): value is ClientTask['status'] {
  return Object.values(TaskStatus).includes(value as ClientTask['status'])
}

function parseTask(value: unknown): ClientTask | null {
  if (!value || typeof value !== 'object') return null
  const item = value as Partial<ClientTask>
  const wechat = item.wechatOrigin === undefined ? null : wechatTaskOrigin.safeParse(item.wechatOrigin)
  if (wechat && (!wechat.success || item.scheduledOrigin !== undefined)) return null
  const followup = item.scheduledFollowup === undefined ? null : scheduledFollowupSchema.safeParse(item.scheduledFollowup)
  if (followup && (!followup.success || followup.data.taskId === item.id || item.scheduledOrigin || wechat)) return null
  if (item.scheduledOrigin !== undefined && (!item.scheduledOrigin || typeof item.scheduledOrigin.definitionId !== 'string'
    || !item.scheduledOrigin.definitionId || typeof item.scheduledOrigin.occurrenceId !== 'string' || !item.scheduledOrigin.occurrenceId)) return null
  if (item.scheduledAdmission !== undefined && (!item.scheduledOrigin || !item.scheduledAdmission || typeof item.scheduledAdmission.runId !== 'string'
    || !item.scheduledAdmission.runId || typeof item.scheduledAdmission.admittedAt !== 'number' || !Number.isFinite(item.scheduledAdmission.admittedAt))) return null
  if (
    typeof item.id !== 'string' ||
    item.id.length === 0 ||
    typeof item.title !== 'string' ||
    typeof item.prompt !== 'string' ||
    !isTaskStatus(item.status) ||
    (typeof item.workDir !== 'string' && item.workDir !== null) ||
    typeof item.createdAt !== 'number' ||
    !Number.isFinite(item.createdAt) ||
    (typeof item.startedAt !== 'number' && item.startedAt !== null) ||
    (typeof item.completedAt !== 'number' && item.completedAt !== null) ||
    (typeof item.error !== 'string' && item.error !== null) ||
    !Array.isArray(item.files) ||
    !Array.isArray(item.logs) ||
    typeof item.ownerId !== 'string' ||
    typeof item.ownerEnterpriseId !== 'string'
  ) {
    return null
  }

  const logs = item.logs.filter((log): log is ClientTaskLog => {
    if (!log || typeof log !== 'object') return false
    const entry = log as Partial<ClientTaskLog>
    return (
      typeof entry.timestamp === 'number' &&
      Number.isFinite(entry.timestamp) &&
      typeof entry.message === 'string' &&
      (entry.level === undefined || entry.level === 'info' || entry.level === 'warning' || entry.level === 'error')
    )
  })

  return {
    id: item.id,
    title: item.title,
    pinnedAt: typeof item.pinnedAt === 'number' && Number.isSafeInteger(item.pinnedAt) && item.pinnedAt > 0 ? item.pinnedAt : null,
    ...(typeof item.lastArrangementDiscussionAt === 'number' && Number.isSafeInteger(item.lastArrangementDiscussionAt) && item.lastArrangementDiscussionAt > 0
      ? { lastArrangementDiscussionAt: item.lastArrangementDiscussionAt } : {}),
    prompt: item.prompt,
    status: item.status,
    workDir: item.workDir,
    createdAt: item.createdAt,
    startedAt: item.startedAt,
    completedAt: item.completedAt,
    error: item.error,
    // Array positions are persistent file IDs, including those already referenced by the archive ledger.
    files: item.files.map(file => typeof file === 'string' ? file : ''),
    ...(Array.isArray(item.cloudDocuments) ? { cloudDocuments: item.cloudDocuments.flatMap(row => {
      const document = cloudDocumentResultSchema.safeParse(row)
      return document.success ? [document.data] : []
    }) } : {}),
    ...(Array.isArray(item.conversationFileDeliveries) ? { conversationFileDeliveries: item.conversationFileDeliveries.flatMap(row => {
      if (!row || typeof row.runId !== 'string' || !row.runId || (row.callId !== undefined && (typeof row.callId !== 'string' || !row.callId))) return []
      const indexes = Array.isArray(row.fileIndexes) ? row.fileIndexes.filter(i => Number.isSafeInteger(i) && i >= 0 && typeof item.files![i] === 'string' && !!item.files![i]) : []
      const p = row.publication
      const validDigest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
      const publication = row.callId && p && validDigest(p.planDigest) && (p.receiptDigest === undefined || validDigest(p.receiptDigest))
        ? { planDigest: p.planDigest, ...(p.receiptDigest ? { receiptDigest: p.receiptDigest } : {}) } : undefined
      return [{ runId: row.runId, ...(row.callId ? { callId: row.callId } : {}), fileIndexes: [...new Set(indexes)], ...(publication ? { publication } : {}) }]
    }) } : {}),
    ...(item.externalFileReceipts && typeof item.externalFileReceipts === 'object' ? {
      externalFileReceipts: Object.fromEntries(Object.entries(item.externalFileReceipts).flatMap(([path, value]) => {
        const receipt = externalResultReceiptSchema.safeParse(value)
        return receipt.success && item.files!.includes(path) ? [[path, receipt.data] as const] : []
      })),
    } : {}),
    ...(item.localMediaReceipts && typeof item.localMediaReceipts === 'object' ? {
      localMediaReceipts: Object.fromEntries(Object.entries(item.localMediaReceipts).flatMap(([path, value]) => {
        const receipt = localMediaReceiptSchema.safeParse(value)
        return receipt.success && item.files!.includes(path) ? [[path, receipt.data] as const] : []
      })),
    } : {}),
    ...(item.fileSaveIntents && typeof item.fileSaveIntents === 'object' ? {
      fileSaveIntents: Object.fromEntries(Object.entries(item.fileSaveIntents).flatMap(([path, value]) => {
        const intent = resultSaveIntentSchema.safeParse(value)
        return intent.success ? [[path, intent.data] as const] : []
      })),
    } : {}),
    logs,
    progress: typeof item.progress === 'number' && Number.isFinite(item.progress)
      ? Math.max(0, Math.min(100, item.progress))
      : undefined,
    ownerId: item.ownerId,
    ownerEnterpriseId: item.ownerEnterpriseId,
    subscriptionId: typeof item.subscriptionId === 'string' ? item.subscriptionId : null,
    activeRunId: typeof item.activeRunId === 'string' ? item.activeRunId : null,
    ...(wechat?.success ? { wechatOrigin: wechat.data } : {}),
    ...(item.scheduledOrigin ? { scheduledOrigin: { definitionId: item.scheduledOrigin.definitionId, occurrenceId: item.scheduledOrigin.occurrenceId } } : {}),
    ...(followup?.success ? { scheduledFollowup: followup.data } : {}),
    ...(followup?.success && item.scheduledFollowupHashes && typeof item.scheduledFollowupHashes === 'object' ? {
      scheduledFollowupHashes: Object.fromEntries(Object.entries(item.scheduledFollowupHashes).filter(([path, hash]) =>
        item.files!.includes(path) && typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))),
    } : {}),
    ...(item.scheduledAdmission ? { scheduledAdmission: { runId: item.scheduledAdmission.runId, admittedAt: item.scheduledAdmission.admittedAt } } : {}),
    stateRevision: typeof item.stateRevision === 'number' && Number.isSafeInteger(item.stateRevision) && item.stateRevision >= 0 ? item.stateRevision : 0,
    queuedAt: typeof item.queuedAt === 'number' && Number.isFinite(item.queuedAt) ? item.queuedAt : null,
    currentRunStartedAt: typeof item.currentRunStartedAt === 'number' && Number.isFinite(item.currentRunStartedAt) ? item.currentRunStartedAt : null,
    lastRunId: typeof item.lastRunId === 'string' ? item.lastRunId : null,
    lastRunStartedAt: typeof item.lastRunStartedAt === 'number' && Number.isFinite(item.lastRunStartedAt) ? item.lastRunStartedAt : null,
    lastRunEndedAt: typeof item.lastRunEndedAt === 'number' && Number.isFinite(item.lastRunEndedAt) ? item.lastRunEndedAt : null,
    executionHealth: item.executionHealth === 'start-failed' ? 'start-failed' : undefined,
    startFailureAt: typeof item.startFailureAt === 'number' && Number.isFinite(item.startFailureAt) ? item.startFailureAt : null,
  }
}

function parseEnvelope(value: unknown, scope: TaskOwnerScope): ClientTask[] | null {
  if (!value || typeof value !== 'object') return null
  const item = value as Partial<PersistedTaskStore>
  if (
    item.version !== 3 ||
    !item.owner ||
    item.owner.memberId !== scope.memberId ||
    item.owner.enterpriseId !== scope.enterpriseId ||
    !Array.isArray(item.tasks)
  ) {
    return null
  }

  const seen = new Set<string>()
  const tasks: ClientTask[] = []
  for (const value of item.tasks) {
    const task = parseTask(value)
    if (!task || task.ownerId !== scope.memberId || task.ownerEnterpriseId !== scope.enterpriseId) continue
    if (seen.has(task.id)) continue
    seen.add(task.id)
    tasks.push(task)
  }
  return tasks
}

export interface TaskStorePort {
  initialize(): Promise<void>
  load(scope: TaskOwnerScope): Promise<ClientTask[]>
  save(scope: TaskOwnerScope, tasks: ClientTask[]): Promise<void>
}


export class TaskStore implements TaskStorePort {
  private readonly paths: ScopePath
  private readonly legacyRootDir: string
  private initialized = false
  private initialization: Promise<void> | null = null
  /** 同一 scope 的快照写严格串行（不变式 I5）。 */
  private readonly writes = new WriteChain()

  constructor(private readonly userDataDir: string) {
    this.paths = new ScopePath(userDataDir)
    this.legacyRootDir = join(userDataDir, 'task-data', 'v2')
  }

  async initialize(): Promise<void> {
    if (this.initialized) return
    if (!this.initialization) {
      this.initialization = (async () => {
        await mkdir(this.paths.dataRoot(), { recursive: true })
        await this.removeLegacyStore()
        this.initialized = true
      })()
    }
    await this.initialization
  }

  /** 读不出来就当空快照：`.bak` 回退与损坏隔离都在 atomic-file 里。 */
  async load(scope: TaskOwnerScope): Promise<ClientTask[]> {
    this.ensureInitialized()
    const tasks = await readJsonWithBackup(
      this.paths.taskSnapshotFile(scope),
      value => parseEnvelope(value, scope),
    )
    return tasks ?? []
  }

  /** 同一 scope 的写严格串行（不变式 I5）。前一个失败不影响后一个排队。 */
  save(scope: TaskOwnerScope, tasks: ClientTask[]): Promise<void> {
    this.ensureInitialized()
    return this.writes.run(this.paths.scopeKey(scope), () => this.writeSnapshot(scope, tasks))
  }

  getTaskFileForTesting(scope: TaskOwnerScope): string {
    return this.paths.taskSnapshotFile(scope)
  }

  private async writeSnapshot(scope: TaskOwnerScope, tasks: ClientTask[]): Promise<void> {
    const envelope: PersistedTaskStore = {
      version: 3,
      owner: { ...scope },
      updatedAt: Date.now(),
      tasks: tasks.map(task => ({ ...task, files: [...task.files], logs: task.logs.map(log => ({ ...log })) })),
    }
    try {
      const durable = tasks.some(task => task.scheduledOrigin || task.scheduledFollowup || task.wechatOrigin || task.conversationFileDeliveries?.some(row => row.publication))
      await writeJsonAtomic(this.paths.taskSnapshotFile(scope), envelope, { durable })
    } catch (error) {
      throw new TaskPersistenceError(error instanceof Error ? error.message : undefined)
    }
  }

  private ensureInitialized(): void {
    if (!this.initialized) throw new TaskPersistenceError('Task store is not initialized.')
  }

  /** v2 与更早的单文件历史一律删掉，不迁移——它们的 scope 语义与 v3 不同。 */
  private async removeLegacyStore(): Promise<void> {
    const legacyFile = join(this.userDataDir, 'tasks.json')
    if (await pathExists(this.legacyRootDir)) {
      try {
        await rm(this.legacyRootDir, { recursive: true, force: true })
      } catch (error) {
        throw new TaskPersistenceError(error instanceof Error ? error.message : 'Failed to remove v2 task data.')
      }
    }
    if (!await pathExists(legacyFile)) return
    try {
      await rm(legacyFile, { force: true })
    } catch (error) {
      log.warn('failed to remove deprecated task history', { cause: describeError(error) })
    }
  }
}


