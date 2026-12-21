import { createHash } from 'node:crypto'
import { basename, extname, isAbsolute, relative } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { supportsDocumentPreview } from '../../src/shared/document-preview'
import type { TaskReadView } from '../../src/shared/types'
import type { ScheduledOccurrence } from '../../src/shared/scheduled-tasks'
import type { WorkPlanStorePort } from './work-plan-store'
import type { ArrangementCheckpointStorePort } from './arrangement-checkpoint-store'
import { ScopePath, type TaskOwnerScope } from './scope-path'
import { readDeliveryPreviewFile, readRegisteredDeliveryFile, readWorkspaceFile } from './arrangement-delivery-files'
import { matchesDeliveryPath, type FinalDeliveryFile } from '../domain/arrangement-delivery'
import { isSafeDeliveryPath } from '../domain/arrangement-plan'
import { AppError } from '../errors/app-error'
import { resultFileSystemError } from '../errors/result-file-path-error'
import { resolveWorkspaceResult } from './workspace-result-path'
import { resolveConversationResult } from './conversation-result-file'
import { resolveArrangementOutput } from './arrangement-output-files'

export interface RegisteredScheduledDelivery { nodeId: string; file: FinalDeliveryFile; workspace: string }

export async function writeWordCopy(path: string, bytes: Uint8Array, format: string): Promise<void> {
  if (!isAbsolute(path)) throw new AppError('INVALID_ARGUMENT')
  const extension = extname(path)
  if (extension && extension.toLowerCase() !== '.' + format) throw new AppError('INVALID_ARGUMENT', { message: '请保留原 Word 文件的扩展名。' })
  try { await writeFile(extension ? path : path + '.' + format, bytes, { flag: 'wx', mode: 0o600 }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new AppError('INVALID_ARGUMENT', { message: '目标文件已存在，请选择其他名称。' })
    throw new AppError('INTERNAL_ERROR', { message: '无法保存 Word 文件，请检查目标目录权限和可用空间。', cause: error })
  }
}

export class DocumentPreviewStore {
  private readonly paths: ScopePath
  constructor(private readonly root: string, private readonly plans: WorkPlanStorePort, private readonly checkpoints: ArrangementCheckpointStorePort) {
    this.paths = new ScopePath(root)
  }

  async getDelivery(scope: TaskOwnerScope, taskId: string, nodeId: string, deliverableId: string) {
    const [plan, checkpoint] = await Promise.all([this.plans.get(scope, taskId), this.checkpoints.get(scope, taskId)])
    if (!plan || plan.mode === 'conversation' || !checkpoint || checkpoint.planHash !== plan.planHash) return null
    const planned = plan.nodes.find(node => node.id === nodeId)?.deliverables?.find(file => file.id === deliverableId)
    const node = checkpoint.state.nodes.find(node => node.nodeId === nodeId)
    const file = node?.delivery?.finalFiles.find(file => file.id === deliverableId)
    if (!planned || !node || !file || file.format !== planned.format || !matchesDeliveryPath(planned, file.path, !!plan.scheduledOrigin)) return null
    return { status: node.status, file, workspace: plan.workspace.path ?? '' }
  }

  async deliverySaveIntents(scope: TaskOwnerScope, taskId: string) {
    const [plan, checkpoint] = await Promise.all([this.plans.get(scope, taskId), this.checkpoints.get(scope, taskId)])
    if (!plan || plan.mode === 'conversation' || !checkpoint || checkpoint.planHash !== plan.planHash) return []
    return checkpoint.state.nodes.flatMap(node => node.status !== 'completed' ? [] : (node.delivery?.finalFiles ?? []).flatMap(file => {
      const planned = plan.nodes.find(item => item.id === node.nodeId)?.deliverables?.find(item => item.id === file.id)
      return file.saveIntent && planned && file.format === planned.format && matchesDeliveryPath(planned, file.path, !!plan.scheduledOrigin)
        ? [{ nodeId: node.nodeId, deliverableId: file.id, intent: file.saveIntent }] : []
    }))
  }

  async scheduledDeliveries(scope: TaskOwnerScope, run: ScheduledOccurrence): Promise<RegisteredScheduledDelivery[]> {
    if (run.status !== 'completed') return []
    const readOnly = { readOnly: true }
    const [plan, checkpoint] = await Promise.all([this.plans.get(scope, run.taskId, readOnly), this.checkpoints.get(scope, run.taskId, readOnly)])
    if (!plan || plan.mode === 'conversation' || plan.scheduledOrigin?.occurrenceId !== run.id || plan.scheduledOrigin.definitionId !== run.definitionId ||
        plan.planHash !== `${run.id}:${run.revision}` || checkpoint?.planHash !== plan.planHash || checkpoint.state.status !== 'completed' || !plan.workspace.path) return []
    const workspace = plan.workspace.path
    return checkpoint.state.nodes.flatMap(node => node.status !== 'completed' ? [] : (node.delivery?.finalFiles ?? []).flatMap(file => {
      const planned = plan.nodes.find(item => item.id === node.nodeId)?.deliverables?.find(item => item.id === file.id)
      return planned && file.format === planned.format && isSafeDeliveryPath(file.path) && matchesDeliveryPath(planned, file.path, true)
        ? [{ nodeId: node.nodeId, file, workspace }] : []
    }))
  }

  readScheduledDelivery(scope: TaskOwnerScope, taskId: string, delivery: RegisteredScheduledDelivery, signal: AbortSignal, limit: number) {
    return readRegisteredDeliveryFile(delivery.workspace, delivery.file, this.paths.taskDir(scope, taskId), signal, limit)
  }

  async scheduledFollowupPaths(scope: TaskOwnerScope, run: ScheduledOccurrence, canRead: (path: string) => boolean,
    signal: AbortSignal, edits: Readonly<Record<string, string>> = {}): Promise<string[]> {
    signal.throwIfAborted()
    const paths = new Set<string>()
    for (const { workspace, file } of await this.scheduledDeliveries(scope, run)) {
      signal.throwIfAborted()
      try {
        const { path, stat } = await resolveWorkspaceResult(workspace, file.path)
        const expected = file.snapshot ?? file
        const edit = edits[path]
        if ((!edit && stat.size !== expected.size) || stat.nlink !== 1 || !canRead(path)) continue
        // An edit supersedes the delivery only in this conversation. Never fall back to an older version.
        const bytes = await readWorkspaceFile(workspace, file.path, signal, !!edit || file.contentPolicy === 'empty', edit ? stat.size : expected.size)
        if (bytes.length === stat.size && createHash('sha256').update(bytes).digest('hex') === (edit ?? expected.sha256)) paths.add(path)
      } catch {
        signal.throwIfAborted()
        // Missing or inaccessible outputs do not invalidate other deliveries.
      }
    }
    signal.throwIfAborted()
    return [...paths]
  }

  async getDeliveryPath(scope: TaskOwnerScope, taskId: string, nodeId: string, deliverableId: string) {
    const delivery = await this.getDelivery(scope, taskId, nodeId, deliverableId)
    if (!delivery || delivery.status !== 'completed') return null
    return (await resolveWorkspaceResult(delivery.workspace, delivery.file.path)).path
  }

  async getConversationPath(scope: TaskOwnerScope, task: TaskReadView, fileId: string) {
    return (await resolveArrangementOutput(scope, task, fileId, this.root) ?? await resolveConversationResult(scope, task, fileId))?.path ?? null
  }

  read(scope: TaskOwnerScope, taskId: string, file: FinalDeliveryFile, workspace: string) {
    return readDeliveryPreviewFile(workspace, file, this.paths.taskDir(scope, taskId))
  }

  async readConversation(scope: TaskOwnerScope, task: TaskReadView, fileId: string) {
    const arrangement = await resolveArrangementOutput(scope, task, fileId, this.root)
    const source = arrangement ? { ...arrangement, name: basename(arrangement.path), external: false as const }
      : await resolveConversationResult(scope, task, fileId)
    if (!source) return null
    const format = extname(source.name).slice(1).toLowerCase()
    if (!supportsDocumentPreview(format)) return null
    const bytes = source.external ? source.bytes : await readWorkspaceFile(source.root, relative(source.root, source.path), undefined, !!arrangement).catch((error: unknown) => {
      throw resultFileSystemError(error) ?? error
    })
    return { name: basename(source.path), format, bytes, version: createHash('sha256').update(bytes).digest('hex'),
      ...(arrangement ? { source: 'arrangement-output' as const } : {}) }
  }
}
