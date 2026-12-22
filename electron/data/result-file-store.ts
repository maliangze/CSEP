import { constants, type Stats } from 'node:fs'
import { copyFile, mkdtemp, open, lstat, realpath, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { ReadableStream } from 'node:stream/web'
import { stepPreviewMaxBytes, stepPreviewMime, type ResultFilePreview, type ResultFileRequest, type ResultMediaPreviewRequest, type ResultSaveIntent } from '../../src/shared/result-files'
import type { AttachmentPreviewRequest } from '../../src/shared/attachment-contracts'
import type { TaskReadView } from '../../src/shared/types'
import type { DocumentPreviewStore } from './document-preview-store'
import { savedImageName, storedVideoName } from '../domain/media-result-naming'
import { ScopePath, type TaskOwnerScope } from './scope-path'
import { resolveArrangementMediaFile } from './arrangement-media-files'
import { resolveDocumentSnapshot } from './arrangement-delivery-files'
import { AppError } from '../errors/app-error'
import { ResultFilePathError, resultFileSystemError } from '../errors/result-file-path-error'
import type { MediaStorePort } from '../domain/media'
import type { VideoStorePort } from '../domain/video-media'
import { archiveSourceStamp } from './result-archive-store'
import { attachmentVersion } from '../common/attachment-version'
import { resolveWorkspaceResult } from './workspace-result-path'
import { resolveConversationResult } from './conversation-result-file'
import { arrangementOutputVersion, resolveArrangementOutput } from './arrangement-output-files'

type VerifiedVideoStore = VideoStorePort & {
  verifiedAssetPath(scope: { enterpriseId: string; memberId: string; subscriptionId: string }, taskId: string, jobId: string, outputId: string): Promise<string>
}

const types: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', mp4: 'video/mp4', webm: 'video/webm',
  step: stepPreviewMime, stp: stepPreviewMime }
const mediaPreviewMaxBytes = 256 * 1024 * 1024
export interface OpenResultFile {
  name?: string
  mime: string
  kind: ResultFilePreview['kind']
  size: number
  validate(): Promise<void>
  authorize?(): Promise<void>
  stream(start: number, end: number, signal: AbortSignal, validate: () => void): ReadableStream<Uint8Array>
  close(): Promise<void>
}
export interface ResultFileStorePort {
  open(scope: TaskOwnerScope, input: ResultMediaPreviewRequest): Promise<OpenResultFile>
  revealPath(scope: TaskOwnerScope, input: ResultFileRequest): Promise<string>
  actionFile(scope: TaskOwnerScope, input: ResultFileRequest, videoSubscriptionId?: string): Promise<ResultActionFile>
  saveIntents?(scope: TaskOwnerScope, taskId: string, input?: ResultFileRequest): Promise<CommittedResultSave[]>
}

export interface CommittedResultSave { file: ResultFileRequest; intent: ResultSaveIntent; subscriptionId?: string }

export interface ResultActionFile { path: string; name: string; version: string; temporaryOpen?: boolean; executable?: boolean; modifiedAt?: number; sourceStamp?: string; archiveVersion?: string; verifiedBytes?: Uint8Array; expected?: { size: number; sha256: string } }

const actionVersion = (version: string, info: Stats) =>
  JSON.stringify([version, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs])

async function managedResultPath(file: string): Promise<string> {
  if (!isAbsolute(file)) throw new ResultFilePathError('invalidPath')
  // Managed storage does not allow workspace aliases, even above the per-task directory.
  return (await resolveWorkspaceResult(parse(file).root, file)).path
}

export async function describeConversationResult(workDir: string, file: string, startedAt: number) {
  const source = await resolveWorkspaceResult(workDir, file)
  return Math.max(source.stat.mtimeMs, source.stat.ctimeMs) < startedAt ? null
    : { name: basename(source.path), version: actionVersion(file, source.stat) }
}

export async function saveResultCopy(file: ResultActionFile, destination: string): Promise<string> {
  if (!isAbsolute(destination)) throw new AppError('INVALID_ARGUMENT')
  const extension = extname(file.name), selectedExtension = extname(destination)
  if (extension && selectedExtension && extension.toLowerCase() !== selectedExtension.toLowerCase()) {
    throw new AppError('INVALID_ARGUMENT', { message: '请保留原文件的扩展名。' })
  }
  const path = selectedExtension ? destination : destination + extension
  try {
    if (file.verifiedBytes) await writeFile(path, file.verifiedBytes, { flag: 'wx', mode: 0o600 })
    else await copyFile(file.path, path, constants.COPYFILE_EXCL)
    return path
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new AppError('INVALID_ARGUMENT', { message: '目标文件已存在，请选择其他名称。' })
    throw new AppError('INTERNAL_ERROR', { message: '无法另存文件，请检查目标目录权限和可用空间。', cause: error })
  }
}

export async function createResultOpenCopy(file: ResultActionFile): Promise<{ path: string; dispose: () => Promise<void> }> {
  const folder = await mkdtemp(join(tmpdir(), 'csep-result-'))
  const dispose = () => rm(folder, { recursive: true, force: true }).catch(() => undefined)
  // Use a fixed stem: an attachment display name is not a safe filesystem path.
  const path = join(folder, 'attachment' + extname(file.name).toLowerCase())
  try {
    if (file.verifiedBytes) await writeFile(path, file.verifiedBytes, { flag: 'wx', mode: 0o600 })
    else await copyFile(file.path, path, constants.COPYFILE_EXCL)
    return { path, dispose }
  }
  catch (error) { await dispose(); throw error }
}

export class ResultFileStore implements ResultFileStorePort {
  private readonly paths: ScopePath
  constructor(private readonly root: string, private readonly deliveries: DocumentPreviewStore, private readonly getTask: (taskId: string) => Promise<TaskReadView>,
    private readonly media?: MediaStorePort & Partial<Pick<import('./media-store').MediaStore, 'saveIntents' | 'verifiedAssetPath'>>,
    private readonly videos?: VideoStorePort & Partial<Pick<import('./video-store').VideoStore, 'saveIntents'>>,
    private readonly attachment?: (scope: TaskOwnerScope, taskId: string, attachmentId: string, sha256: string) => Promise<{ path: string; name: string; size: number }>,
    private readonly attachmentPreview?: (scope: TaskOwnerScope, input: AttachmentPreviewRequest) => Promise<{ path: string; mime: string; size: number; sourceVersion?: string }>) {
    this.paths = new ScopePath(root)
  }

  private async task(scope: TaskOwnerScope, taskId: string): Promise<TaskReadView> {
    const task = await this.getTask(taskId)
    if (task.id !== taskId || task.ownerId !== scope.memberId || task.ownerEnterpriseId !== scope.enterpriseId) throw new AppError('NOT_FOUND')
    return task
  }

  private async resolve(scope: TaskOwnerScope, input: ResultFileRequest, original: boolean, videoSubscriptionId?: string, forAction = false) {
    const task = await this.task(scope, input.taskId)
    if ('attachmentId' in input) {
      const attachment = await this.attachment?.(scope, input.taskId, input.attachmentId, input.sha256)
      if (!attachment) throw new AppError('NOT_FOUND')
      const path = await managedResultPath(attachment.path)
      return { path, name: basename(attachment.name.replaceAll('\\', '/')).replace(/[<>:"|?*]/g, '_') || 'attachment',
        temporaryOpen: true, format: extname(attachment.name).slice(1).toLowerCase(), version: input.sha256,
        expected: { size: attachment.size, sha256: input.sha256 } }
    }
    if ('assetId' in input) {
      const asset = await this.media?.getAsset(scope, input.taskId, input.assetId)
      if (!asset || !this.media || asset.status !== 'SAVED') throw new AppError('NOT_FOUND')
      const name = forAction && asset.source === 'output' ? await savedImageName(this.media, scope, asset) : undefined
      if (asset.direct) {
        if (!this.media?.verifiedAssetPath) throw new AppError('NOT_FOUND')
        const path = await managedResultPath(await this.media.verifiedAssetPath(scope, input.taskId, input.assetId))
        return { path, name, format: asset.mime.slice(asset.mime.indexOf('/') + 1), version: `${asset.localAssetId}:${asset.sha256}:${asset.relativePath}`, expected: { size: asset.size, sha256: asset.sha256 } }
      }
      await this.media?.readAsset(scope, input.taskId, input.assetId)
      const root = resolve(this.paths.mediaRoot(scope, input.taskId))
      const requested = resolve(root, asset.relativePath)
      const rel = relative(root, requested)
      if (!rel) throw new ResultFilePathError('notFile')
      if (isAbsolute(rel) || rel.startsWith(`..${sep}`) || rel === '..') throw new ResultFilePathError('outside')
      const path = await managedResultPath(requested)
      if (!path.startsWith((await realpath(root)) + sep)) throw new ResultFilePathError('outside')
      return { path, name, format: asset.mime.slice(asset.mime.indexOf('/') + 1), version: `${asset.localAssetId}:${asset.sha256}:${asset.relativePath}`, expected: { size: asset.size, sha256: asset.sha256 } }
    }
    if ('jobId' in input) {
      const subscriptionId = videoSubscriptionId ?? task.subscriptionId
      if (!subscriptionId || !this.videos) throw new AppError('NOT_FOUND')
      const videoScope = { ...scope, subscriptionId }
      const job = await this.videos.getJob(videoScope, input.taskId, input.jobId)
      const output = job?.receipt?.outputs.find(item => item.outputId === input.outputId)
      const asset = output && await this.videos.getAsset(videoScope, input.taskId, input.jobId, input.outputId)
      if (!job || !output || !asset || asset.status !== 'SAVED') throw new AppError('NOT_FOUND')
      const path = await (this.videos as VerifiedVideoStore).verifiedAssetPath(videoScope, input.taskId, input.jobId, input.outputId)
      const name = forAction ? storedVideoName(await this.videos.listJobs(videoScope, input.taskId), job, input.outputId) : undefined
      return { path, name, format: output.mimeType.slice(output.mimeType.indexOf('/') + 1), version: `${asset.localAssetId}:${output.sha256}:${asset.relativePath}`, expected: { size: output.byteLength, sha256: output.sha256.toLowerCase() } }
    }
    if ('fileId' in input) {
      const output = await resolveArrangementOutput(scope, task, input.fileId, this.root)
      if (output) return { path: output.path, name: basename(output.path), format: extname(output.path).slice(1).toLowerCase(),
        version: arrangementOutputVersion(output.stat) }
      const file = await resolveConversationResult(scope, task, input.fileId)
      if (!file) throw new AppError('NOT_FOUND')
      const expected = file.external ? file.receipt : undefined
      return { path: file.path, name: basename(file.path), format: extname(file.path).slice(1).toLowerCase(),
        version: expected ? JSON.stringify([file.name, expected.identity, expected.sha256]) : file.name, expected,
        verifiedBytes: file.external ? file.bytes : undefined, temporaryOpen: file.external }
    }
    const delivery = await this.deliveries.getDelivery(scope, input.taskId, input.nodeId, input.deliverableId)
    if (!delivery || delivery.status !== 'completed') throw new AppError('NOT_FOUND')
    const file = original ? { ...delivery.file, snapshot: undefined } : delivery.file
    const taskDirectory = this.paths.taskDir(scope, input.taskId)
    const path = file.snapshot && !file.sourceArtifact ? await resolveDocumentSnapshot(delivery.workspace, file, taskDirectory)
      : await resolveArrangementMediaFile(delivery.workspace, file, taskDirectory)
    return { path, name: basename(file.path.replaceAll('\\', '/')), temporaryOpen: !!file.snapshot,
      format: file.format.toLowerCase(), version: `${file.nodeRunId}:${file.sha256}:${file.path}`, expected: { size: file.size, sha256: file.sha256 } }
  }

  async saveIntents(scope: TaskOwnerScope, taskId: string, input?: ResultFileRequest): Promise<CommittedResultSave[]> {
    const task = await this.getTask(taskId)
    if (task.ownerId !== scope.memberId || task.ownerEnterpriseId !== scope.enterpriseId || (input && input.taskId !== taskId)) return []
    if (task.workType.state !== 'resolved') return []
    if (task.workType.kind !== 'conversation') {
      if (input) {
        if (!('nodeId' in input)) return []
        const delivery = await this.deliveries.getDelivery(scope, taskId, input.nodeId, input.deliverableId)
        return delivery?.status === 'completed' && delivery.file.saveIntent ? [{ file: input, intent: delivery.file.saveIntent }] : []
      }
      return (await this.deliveries.deliverySaveIntents(scope, taskId)).map(({ nodeId, deliverableId, intent }) => ({ file: { taskId, nodeId, deliverableId }, intent }))
    }
    const results: CommittedResultSave[] = []
    const seenPaths = new Set<string>()
    if (!input || 'fileId' in input) task.files.forEach((path, index) => {
      // Path-keyed intents belong to the first slot for that exact path, as in addTaskFile.
      if (!path || seenPaths.has(path)) return
      seenPaths.add(path)
      const fileId = `${taskId}-file-${index}`
      if ((!input || input.fileId === fileId) && task.fileSaveIntents && Object.hasOwn(task.fileSaveIntents, path)) {
        results.push({ file: { taskId, fileId }, intent: task.fileSaveIntents[path]! })
      }
    })
    const [images, videos] = await Promise.all([
      !input || 'assetId' in input ? this.media?.saveIntents?.(scope, taskId, input?.assetId) : undefined,
      !input || 'jobId' in input ? this.videos?.saveIntents?.(scope, taskId, input) : undefined,
    ])
    for (const { assetId, intent } of images ?? []) results.push({ file: { taskId, assetId }, intent })
    for (const { jobId, outputId, intent, subscriptionId } of videos ?? []) results.push({ file: { taskId, jobId, outputId }, intent, subscriptionId })
    return results
  }

  async revealPath(scope: TaskOwnerScope, input: ResultFileRequest): Promise<string> {
    try { return (await this.resolve(scope, input, true)).path }
    catch (error) {
      if (error instanceof AppError) throw error
      throw resultFileSystemError(error) ?? new AppError('NOT_FOUND', { message: '产出文件不存在、已被修改或无法访问，请确认文件仍保存在原位置。', cause: error })
    }
  }

  async actionFile(scope: TaskOwnerScope, input: ResultFileRequest, videoSubscriptionId?: string): Promise<ResultActionFile> {
    try {
      const file = await this.resolve(scope, input, false, videoSubscriptionId, true)
      const info = await lstat(file.path)
      if (info.isSymbolicLink()) throw new ResultFilePathError('link')
      if (!info.isFile()) throw new ResultFilePathError('notFile')
      const version = actionVersion(file.version, info)
      return { path: file.path, name: file.name ?? basename(file.path), version, temporaryOpen: file.temporaryOpen, verifiedBytes: file.verifiedBytes, expected: file.expected,
        executable: process.platform !== 'win32' && (info.mode & 0o111) !== 0,
        modifiedAt: Math.max(info.mtimeMs, info.ctimeMs), sourceStamp: archiveSourceStamp(info), archiveVersion: file.expected ? file.version : version }
    } catch (error) {
      if (error instanceof AppError) throw error
      throw resultFileSystemError(error) ?? new AppError('NOT_FOUND', { message: '文件不存在、已更改或无法访问，请检查原文件。', cause: error })
    }
}

  private async resolvePreview(scope: TaskOwnerScope, input: ResultMediaPreviewRequest) {
    if ('attachmentId' in input && this.attachmentPreview) {
      if ('taskId' in input) await this.task(scope, input.taskId)
      const attachment = await this.attachmentPreview(scope, input)
      return { path: await managedResultPath(attachment.path), mime: attachment.mime, version: input.sha256,
        sourceVersion: attachment.sourceVersion, expected: { size: attachment.size, sha256: attachment.sourceVersion ? undefined : input.sha256 } }
    }
    if ('sessionId' in input) throw new AppError('NOT_FOUND')
    const file = await this.resolve(scope, input, false)
    return { ...file, mime: !file.verifiedBytes ? types[file.format] : undefined }
  }

  async open(scope: TaskOwnerScope, input: ResultMediaPreviewRequest): Promise<OpenResultFile> {
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      const file = await this.resolvePreview(scope, input)
      const { mime } = file
      if (!mime) throw new AppError('INVALID_ARGUMENT', { message: '此文件格式暂不支持直接播放或显示。' })
      handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      const opened = handle
      const before = await opened.stat()
      const sourceVersion = 'sourceVersion' in file ? file.sourceVersion : undefined
      const cad = mime === stepPreviewMime
      const localVideo = ('fileId' in input || 'nodeId' in input) && (mime === 'video/mp4' || mime === 'video/webm')
      const maxBytes = cad ? stepPreviewMaxBytes : mediaPreviewMaxBytes
      if (!before.isFile()) throw new ResultFilePathError('notFile')
      if (file.expected && before.size !== file.expected.size) throw new ResultFilePathError('changed')
      if (before.size <= 0) throw new AppError('INVALID_ARGUMENT', { message: '文件为空，无法预览。' })
      // Workspace videos are streamed by byte range; other preview size limits still apply.
      if (!Number.isSafeInteger(before.size) || (!localVideo && before.size > maxBytes)) {
        throw new AppError('INVALID_ARGUMENT', { message: localVideo ? '文件过大，无法预览，请使用本地播放器打开。'
          : `文件大小超过 ${maxBytes / (1024 * 1024)} MiB 的预览上限，请使用本地应用打开。` })
      }
      if (cad) {
        const header = Buffer.alloc(32)
        const { bytesRead } = await opened.read(header, 0, header.length, 0)
        if (!header.subarray(0, bytesRead).toString('utf8').trimStart().startsWith('ISO-10303-21;')) {
          throw new AppError('INVALID_ARGUMENT', { message: '此文件缺少有效的 STEP 文件头。' })
        }
      }
      if (file.expected?.sha256) {
        const hash = createHash('sha256')
        for (let offset = 0; offset < before.size;) {
          const chunk = Buffer.allocUnsafe(Math.min(1024 * 1024, before.size - offset))
          const read = await opened.read(chunk, 0, chunk.length, offset)
          if (!read.bytesRead) throw new ResultFilePathError('changed')
          hash.update(chunk.subarray(0, read.bytesRead)); offset += read.bytesRead
        }
        if (hash.digest('hex') !== file.expected.sha256) throw new ResultFilePathError('changed')
      }
      let closed = false
      const validate = async () => {
        if (closed) throw new Error('PREVIEW_CLOSED')
        if (sourceVersion) {
          const stat = await opened.stat({ bigint: true })
          if (stat.nlink !== 1n || attachmentVersion(stat) !== sourceVersion) throw new ResultFilePathError('changed')
          return
        }
        const after = await opened.stat()
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new ResultFilePathError('changed')
      }
      await validate()
      return {
        mime, kind: cad ? 'cad' : mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'audio' : 'video',
        name: basename(file.path), size: before.size, validate,
        authorize: async () => {
          const current = await this.resolvePreview(scope, input)
          if (current.version !== file.version || current.path !== file.path || current.mime !== mime || current.expected?.size !== file.expected?.size) throw new AppError('INVALID_STATE')
        },
        close: async () => { if (!closed) { closed = true; await opened.close() } },
        stream: (start, end, signal, check) => {
          let offset = start
          return new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                signal.throwIfAborted(); check(); await validate()
                const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, end - offset + 1))
                const { bytesRead } = await opened.read(buffer, 0, buffer.length, offset)
                signal.throwIfAborted(); check(); await validate()
                if (!bytesRead) throw new ResultFilePathError('changed')
                offset += bytesRead; controller.enqueue(new Uint8Array(buffer.subarray(0, bytesRead)))
                if (offset > end) controller.close()
              } catch (error) { controller.error(error) }
            },
          }, { highWaterMark: 0 })
        },
      }
    } catch (error) {
      await handle?.close().catch(() => undefined)
      if (error instanceof AppError) throw error
      throw resultFileSystemError(error) ?? new AppError('INTERNAL_ERROR', { message: '暂时无法读取媒体，请重试或使用本地应用打开。', cause: error })
    }
  }
}
