import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { MediaAssetView, MediaJobView, MediaTaskView } from '../../src/shared/media'
import type { ClientTask, ToolAuthorizationRequest } from '../../src/shared/types'
import { savedImageName } from '../domain/media-result-naming'
import type { TaskOwnerScope } from '../data/scope-path'
import type { LocalMediaJob, MediaCapabilities, MediaGatewayPort, MediaGenerationInput, MediaReceipt, MediaStorePort } from '../domain/media'
import { missingImageTargetFailure } from '../domain/media'
import type { MediaHostTools, MediaJobCreated, MediaToolName, ScheduledImageRunAuthorization } from '../domain/media-tools'
import { ScheduledImageAuthorizationError } from '../domain/media-tools'
import type { EmployeeRuntimeConfig, TaskToolPolicy } from '../runtime/run-types'
import { mediaReplacementInputSchema, mediaToolGenerationInputSchema } from '../../src/shared/media-host'
import { mediaId, mediaQuoteSchema, mediaReceiptSchema, parseMediaCapabilities, parseMediaInput } from '../common/platform/media-contract'
import { mediaExecutionSnapshot, mediaGenerationState, mediaReceiptNeedsPoll } from '../../src/shared/media-execution'
import { safeMediaExecutionFields } from '../common/media-execution'
import { realMediaParameters, realMediaSemanticHash } from '../common/platform/real-media-semantics'
import { imageAspectRatio } from '../../src/shared/media-spec'
import { imageReferenceSupport, MAX_MEDIA_REFERENCES, mediaReferenceIssue, type MediaReferenceInfo } from '../../src/shared/media-references'
import { imageEffectiveSpecMatches, isMediaSpecError, mediaSpecsEqual } from '../../src/shared/media-spec-contract'
import { logger } from '../common/logger'
import { safeMediaUpstreamError } from '../common/media-upstream-error'
import { AppError } from '../errors/app-error'
import { mediaJobFailure } from '../errors/media-job-error'
import { appendMediaDiagnosticError } from '../errors/arrangement-diagnostic'
import { IMAGE_MISSING_TARGET_MESSAGE, isImageMissingTargetRejection, mediaFailureCodeSchema, mediaFailureSchema, mediaSubmissionRejected, mediaFailureBillingStatus, mediaFailureNeedsBillingQuery } from '../../src/shared/media-failure'
import { transportKind } from '../errors/operation-feedback'
import { requireScope, type ScopeSource } from './scope-guard'
import type { ConfirmMediaQuote } from './media-quote-approval'
import { ArrangementMediaRecoveryError } from '../domain/arrangement-media-runtime'
import { WriteChain } from '../data/write-chain'
import { mediaRetryDeferred } from '../domain/media-retry-gate'
import { mediaCooldownError, mediaRateLimit } from '../errors/media-rate-limit'
import { MEDIA_RECOVERY_DEFAULTS, mediaRecoveryDelay, mediaSubmissionRecovery } from '../common/media-recovery'
import { retryRateLimited, waitForRetry, type RateLimitWait } from '../common/rate-limit-retry'

const log = logger.child('media-service')
const terminal = new Set(['SUCCEEDED', 'PARTIAL_SUCCEEDED', 'FAILED', 'CANCELLED', 'RESULT_EXPIRED'])
const explicitStop = Symbol('explicit-media-stop')
// SEP's real image DTO applies this limit to the complete prompt, including the prefix.
const SEP_IMAGE_BRIEF_MAX_LENGTH = 4_000
const IMAGE_BRIEF_PREFIX = {
  generate: 'Create a new image from the following text description.',
  edit: 'Edit the provided image(s) according to the following instructions.',
} as const
type Approval = (input: Omit<ToolAuthorizationRequest, 'requestId' | 'timestamp'>) => Promise<boolean>
type TaskBinding = Pick<ClientTask, 'subscriptionId' | 'scheduledOrigin'> & Partial<Pick<ClientTask, 'activeRunId'>>
export type MediaEmployeeRuntime = Pick<EmployeeRuntimeConfig, 'subscriptionId' | 'media' | 'runtimeSnapshot' | 'systemPrompt'>
export interface MediaServiceOptions {
  onOutputSaved?: (scope: TaskOwnerScope, taskId: string, assetId: string, when: number, startedAt: number) => void
  scope: ScopeSource
  store: MediaStorePort
  gateway?: MediaGatewayPort
  getTask: (taskId: string) => Promise<TaskBinding | null>
  authorize: (subscriptionId: string) => Promise<MediaEmployeeRuntime | null>
  requestApproval: Approval
  confirmQuote?: ConfirmMediaQuote
  policy?: (taskId: string) => Promise<TaskToolPolicy | undefined>
  capabilities?: (employee: MediaEmployeeRuntime) => unknown
  pollFloorMs?: number
  maxAttempts?: number
  tracker?: { maxAttempts?: number; budgetMs?: number; maxDelayMs?: number }
  operationTimeoutMs?: number
  /** Submission may outlive ordinary control-plane calls while SEP waits on its upstream. */
  submissionTimeoutMs?: number
}
interface RunInput {
  taskId: string; runId: string; subscriptionId: string; employee: MediaEmployeeRuntime
  scheduledImageAuthorization?: ScheduledImageRunAuthorization
  toolPolicy?: TaskToolPolicy; requestApproval: Approval
  allowImageReplacement?: boolean
  interactiveQuote?: boolean
  onJobCreated?: (job: MediaJobCreated) => Promise<void>
  recoverJobIds?: readonly string[]
}
interface Activity { taskId: string; controller: AbortController; promise: Promise<void>; job?: LocalMediaJob }

function imageSubmissionUnconfirmed(job: LocalMediaJob): boolean {
  return job.submission !== 'NOT_SENT' && ['SUBMITTING', 'SUBMISSION_UNKNOWN'].includes(job.generationStatus) && !missingImageTargetFailure(job)
}

function hasPendingTracking(job: LocalMediaJob): boolean {
  return job.trackingStatus === 'ACTIVE' || job.trackingStatus === 'INTERRUPTED'
}

function imageBriefWithMode(operation: MediaGenerationInput['operation'], brief: string): string {
  const prefix = IMAGE_BRIEF_PREFIX[operation]
  return brief.startsWith(`${prefix}\n\n`) ? brief : `${prefix}\n\n${brief}`
}

function canGenerateImages(policy: TaskToolPolicy | undefined): boolean {
  return !policy || policy.preset !== 'read-only' && (policy.preset === 'full-local' || policy.allowedTools.includes('media_generate_image'))
}

/** Host-owned execution. No provider payloads, filesystem paths or prices come from the model. */
export class MediaService {
  private epoch = 0
  private sessionController = new AbortController()
  private readonly activities = new Map<string, Activity>()
  private readonly deferredDownloads = new Map<string, Activity>()
  private readonly jobWrites = new WriteChain()
  private readonly caps = new Map<string, MediaCapabilities | null>()
  private readonly capabilityLoads = new Map<string, Promise<void>>()
  private readonly selectedReferences = new Map<string, string[]>()
  private readonly submitting = new Set<string>()
  private readonly recoveryQueue = new Map<string, { taskId: string; jobId: string }>()
  private readonly runRecoveries = new Map<string, string[]>()
  private readonly taskStops = new Map<string, number>()
  private readonly jobStops = new Map<string, number>()
  private readonly rateLimitRecoveryAt = new WeakMap<LocalMediaJob, number>()
  private recoveryDraining = false
  constructor(private readonly options: MediaServiceOptions) {}

  private scope(): TaskOwnerScope { return requireScope(this.options.scope) }
  private assert(scope: TaskOwnerScope, epoch = this.epoch): void {
    const current = this.options.scope.currentScope()
    if (epoch !== this.epoch || !current || current.enterpriseId !== scope.enterpriseId || current.memberId !== scope.memberId) throw new AppError('AUTH_REQUIRED')
  }
  private key(scope: TaskOwnerScope, id: string): string { return JSON.stringify([scope.enterpriseId, scope.memberId, id]) }
  private async task(taskId: string): Promise<{ scope: TaskOwnerScope; task: TaskBinding; subscriptionId: string | null }> {
    mediaId.parse(taskId)
    const scope = this.scope(), epoch = this.epoch
    const task = await this.options.getTask(taskId)
    this.assert(scope, epoch)
    if (!task || (!task.subscriptionId && !task.scheduledOrigin)) throw new AppError('NOT_FOUND')
    return { scope, task, subscriptionId: task.subscriptionId ?? null }
  }
  private async assertScheduledImageRun(taskId: string, binding: Pick<RunInput, 'subscriptionId' | 'toolPolicy' | 'scheduledImageAuthorization'>,
    scope: TaskOwnerScope, epoch: number, signal?: AbortSignal): Promise<MediaEmployeeRuntime> {
    const grant = binding.scheduledImageAuthorization
    if (!grant) throw new AppError('PERMISSION_DENIED')
    const checkTask = async () => {
      this.assert(scope, epoch); signal?.throwIfAborted()
      const { task, subscriptionId } = await this.task(taskId)
      this.assert(scope, epoch); signal?.throwIfAborted()
      if (!task.scheduledOrigin || subscriptionId || task.activeRunId !== grant.arrangementRunId ||
          !binding.toolPolicy?.unattended || !canGenerateImages(binding.toolPolicy)) throw new AppError('PERMISSION_DENIED')
    }
    await checkTask()
    const employee = await this.network(scope, signal ?? this.sessionController.signal, () => grant.authorize()).catch(error => {
      if (error instanceof AppError && ['AUTH_REQUIRED', 'PERMISSION_DENIED', 'MODEL_NOT_ALLOWED', 'EMPLOYEE_UNAVAILABLE'].includes(error.code)) {
        throw new ScheduledImageAuthorizationError(error)
      }
      throw error
    })
    await checkTask()
    if (employee?.subscriptionId !== binding.subscriptionId) throw new ScheduledImageAuthorizationError()
    return employee
  }
  private gateway(): MediaGatewayPort {
    if (!this.options.gateway) throw new AppError('SERVICE_UNAVAILABLE', { message: '图片网关尚未接通，当前不能生成图片。' })
    return this.options.gateway
  }
  private capabilities(employee: MediaEmployeeRuntime): MediaCapabilities | null {
    if (!this.options.gateway) return null
    const raw = this.options.capabilities?.(employee) ?? employee.media
    if (raw === undefined || raw === null) return null
    try {
      const parsed = parseMediaCapabilities(raw)
      return parsed.profiles.length ? parsed : null
    } catch {
      log.warn('media capabilities unavailable', { subscriptionId: employee.subscriptionId })
      return null
    }
  }
  private invalidateCapabilities(scope: TaskOwnerScope, taskId: string, epoch: number, error: unknown): void {
    if (epoch !== this.epoch || !(error instanceof AppError) || (error.code !== 'AUTH_REQUIRED' && error.code !== 'PERMISSION_DENIED'
      && error.code !== 'MEDIA_FORBIDDEN' && error.details?.businessCode !== 'CONFIG_CHANGED')) return
    const key = this.key(scope, taskId)
    this.caps.delete(key)
    this.capabilityLoads.delete(key)
  }
  private async network<T>(scope: TaskOwnerScope, parent: AbortSignal, call: (signal: AbortSignal) => Promise<T>, timeoutMs = this.options.operationTimeoutMs ?? 60_000,
    job?: LocalMediaJob, submitting = false): Promise<T> {
    const epoch = this.epoch
    this.assert(scope, epoch)
    const signal = AbortSignal.any([parent, this.sessionController.signal])
    if (job?.rateLimitRetryAt !== undefined) {
      await waitForRetry(Math.max(0, job.rateLimitRetryAt - Date.now()), signal)
      job.rateLimitRetryAt = undefined
      this.rateLimitRecoveryAt.set(job, Date.now())
      await this.options.store.saveJob(scope, job)
    }
    return retryRateLimited(async bounded => {
      this.assert(scope, epoch)
      const result = await call(bounded)
      this.assert(scope, epoch)
      bounded.throwIfAborted()
      return result
    }, { signal, timeoutMs, preserveWaitOnAbort: true,
      shouldRetry: job ? submitting ? error => !mediaSubmissionRecovery(error, job.clientRequestId) : () => false : undefined,
      onWait: job ? async (wait: RateLimitWait | undefined) => {
        job.rateLimitRetryAt = wait?.retryAt
        if (wait === undefined) this.rateLimitRecoveryAt.set(job, Date.now())
        await this.options.store.saveJob(scope, job)
      } : undefined })
  }
  private viewAsset(asset: MediaAssetView): MediaAssetView {
    return { localAssetId: asset.localAssetId, taskId: asset.taskId, jobId: asset.jobId, outputId: asset.outputId,
      source: asset.source, mime: asset.mime, size: asset.size, width: asset.width, height: asset.height, status: asset.status }
  }
  private needsBillingQuery(job: LocalMediaJob): boolean {
    if (job.receiptVersion === 2 && job.clientActions) return job.clientActions.shouldPoll && job.recovery?.canQuery === true
    if (!job.receiptId && mediaFailureNeedsBillingQuery(job.submissionFailure)) return job.profile.capabilities.recoverByRequestId
    return (job.billingStatus === 'RESERVED' || job.billingStatus === 'RECONCILING') && job.recovery?.canQuery === true
  }
  private viewJob(job: LocalMediaJob, assets: MediaAssetView[]): MediaJobView {
    const rejection = missingImageTargetFailure(job)
    if (rejection) job = { ...job, generationStatus: 'FAILED', trackingStatus: 'STOPPED', failure: rejection, errorCode: undefined, error: rejection.code }
    const jobAssets = assets.filter(asset => asset.jobId === job.jobId)
    const missingOutput = job.outputs.some(output => !jobAssets.some(asset => asset.outputId === output.outputId && asset.status === 'SAVED'))
    const saveStatus = job.saveStatus === 'SAVED' && missingOutput ? 'MISSING' : job.saveStatus
    const canRetrySave = job.recovery?.canDownload !== false && job.outputs.some(output =>
      (output.expiresAt === null || output.expiresAt > Date.now()) && !jobAssets.some(asset => asset.outputId === output.outputId && asset.status === 'SAVED'))
    return { ...mediaExecutionSnapshot(job), platformStatus: job.platformStatus, jobId: job.jobId, taskId: job.taskId, runId: job.runId, profileId: job.profile.profileId,
      operation: job.input.operation, parameters: { ...job.input.parameters }, generationStatus: job.generationStatus,
      requestedSpec: job.input.requestedSpec, effectiveSpec: job.quote.effectiveSpec, actualSpec: job.actualSpec,
      protocolVersion: job.input.protocolVersion, parameterSources: job.input.parameterSources, specRevision: job.input.specRevision,
      trackingStatus: job.trackingStatus, saveStatus, billingStatus: job.billingStatus,
      rateLimitRetryAt: (job.trackingStatus === 'ACTIVE' ? job.rateLimitRetryAt ?? (job.queryRateLimit?.automatic ? job.queryRateLimit.retryAt : undefined) : undefined)
        ?? (job.downloadRateLimit?.automatic && !job.downloadAutoResumeStopped ? job.downloadRateLimit.retryAt : undefined),
      ...(job.lastQueriedAt !== undefined ? { lastQueriedAt: job.lastQueriedAt } : {}),
      ...(job.providerWaitMs !== undefined ? { providerWaitMs: job.providerWaitMs } : {}),
      ...(job.downloadMs !== undefined ? { downloadMs: job.downloadMs } : {}),
      error: this.publicJobError(job.errorCode ?? job.error), ...(job.upstreamError ? { upstreamError: job.upstreamError } : {}), createdAt: job.createdAt, updatedAt: job.updatedAt,
      ...(job.failure ? { failure: mediaFailureSchema.parse(job.failure) } : {}),
      ...(job.submissionFailure ? { submissionFailure: mediaFailureSchema.parse(job.submissionFailure) } : {}),
      ...(job.outputErrors?.length ? { outputErrors: job.outputErrors.filter(item => mediaFailureCodeSchema.safeParse(item.code).success) } : {}),
      outputIds: job.outputs.map(output => output.outputId),
      assets: jobAssets.map(asset => this.viewAsset(asset)), canRetrySave,
      canResumeTracking: !rejection && (terminal.has(job.generationStatus) ? canRetrySave || this.needsBillingQuery(job)
        : job.recovery?.canQuery !== false && (!!job.receiptId || !!job.recoveryReceiptId || job.profile.capabilities.recoverByRequestId)),
      canCancelUpstream: job.recovery?.canCancel !== false && job.profile.capabilities.cancel && !!job.receiptId && !terminal.has(job.generationStatus) }
  }
  private publicJobError(error: string | null): string | null {
    if (!error) return null
    if (isMediaSpecError(error)) return error
    if (error === '本地跟踪已停止，上游任务可能仍在执行。') return 'TRACKING_STOPPED'
    if (error === '未保存的原结果已过期，无法再次下载；已保存的图片仍可使用。') return 'RESULT_EXPIRED'
    if (error === '原结果当前不可下载，不会重新生成。') return 'DOWNLOAD_UNAVAILABLE'
    if (error === '本轮跟踪已达时长或查询上限，可手动恢复原请求。' || error === '查询重试已达上限，可继续跟踪原请求。') return 'TRACKING_LIMIT'
    if (error === '服务端无法继续查询原请求，不会再次生成。' || error === '该通道不支持按原请求找回，不能自动恢复。') return 'QUERY_UNAVAILABLE'
    return mediaFailureCodeSchema.safeParse(error).success ? error : 'MEDIA_FAILED'
  }
  private async loadCapabilities(scope: TaskOwnerScope, taskId: string, subscriptionId: string, refresh: boolean, epoch: number): Promise<void> {
    const key = this.key(scope, taskId)
    const existing = this.capabilityLoads.get(key)
    if (existing) return existing
    if (!refresh && this.caps.has(key)) return
    this.caps.delete(key)
    if (!this.options.gateway) return
    const pending = Promise.resolve().then(async () => {
      this.assert(scope, epoch)
      let employee: MediaEmployeeRuntime | null = null
      try { employee = await this.network(scope, this.sessionController.signal, () => this.options.authorize(subscriptionId)) } catch {
        // Historical reads survive grant failures; the next read retries.
      }
      this.assert(scope, epoch)
      // A newly admitted run can supersede a presentation-only refresh.
      if (employee && this.capabilityLoads.get(key) === pending) this.caps.set(key, this.capabilities(employee))
    })
    this.capabilityLoads.set(key, pending)
    try { await pending } finally {
      if (this.capabilityLoads.get(key) === pending) this.capabilityLoads.delete(key)
    }
  }
  async getTaskMedia(taskId: string, options: { refreshCapabilities?: boolean } = {}): Promise<MediaTaskView> {
    const { scope, subscriptionId } = await this.task(taskId), epoch = this.epoch
    const key = this.key(scope, taskId)
    if (subscriptionId) await this.loadCapabilities(scope, taskId, subscriptionId, options.refreshCapabilities === true, epoch)
    const [assets, jobs, archived] = await Promise.all([this.options.store.listAssets(scope, taskId), this.options.store.listJobs(scope, taskId), this.options.store.isArchived(scope, taskId)])
    this.assert(scope, epoch)
    const capabilities = subscriptionId ? this.caps.get(key) ?? null : null
    return { capabilities, unavailableReason: capabilities ? null : !this.options.gateway
      ? 'SEP 图片执行接口尚未接通，当前不能生成图片，普通对话不受影响。'
      : subscriptionId ? '当前伙伴未提供可用的图片能力，普通对话不受影响。' : '此任务仅能通过已授权的定时运行生成新图。',
      assets: assets.map(asset => this.viewAsset(asset)), selectedReferenceIds: this.selectedReferences.get(key) ?? [],
      jobs: jobs.map(job => this.viewJob(job, assets)), archived }
  }
  async setReferenceSelection(taskId: string, assetIds: readonly string[]): Promise<void> {
    const { scope, subscriptionId } = await this.task(taskId), epoch = this.epoch
    if (!subscriptionId) throw new AppError('PERMISSION_DENIED')
    if (assetIds.length > MAX_MEDIA_REFERENCES) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'reference-selection-limit' } })
    if (new Set(assetIds).size !== assetIds.length) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'reference-selection-duplicate' } })
    if (await this.options.store.isArchived(scope, taskId)) throw new AppError('INVALID_STATE', { details: { reason: 'reference-task-archived' } })
    const assets = await this.options.store.listAssets(scope, taskId)
    this.assert(scope, epoch)
    const available = new Set(assets.filter(asset => asset.source === 'reference' && asset.status === 'SAVED').map(asset => asset.localAssetId))
    if (assetIds.some(assetId => !available.has(assetId))) throw new AppError('INVALID_ARGUMENT', { details: { reason: 'reference-selection-missing' } })
    this.selectedReferences.set(this.key(scope, taskId), [...assetIds])
  }
  async importReferences(taskId: string, paths: readonly string[]): Promise<MediaAssetView[]> {
    const { scope, subscriptionId } = await this.task(taskId), epoch = this.epoch
    if (!subscriptionId) throw new AppError('PERMISSION_DENIED')
    if (await this.options.store.isArchived(scope, taskId)) throw new AppError('INVALID_STATE', { details: { reason: 'reference-task-archived' } })
    const imported: MediaAssetView[] = []
    for (const path of paths) { this.assert(scope, epoch); imported.push(this.viewAsset(await this.options.store.importReference(scope, taskId, path))) }
    this.assert(scope, epoch)
    return imported
  }
  async nativeSelection(taskId: string) {
    const { scope } = await this.task(taskId), epoch = this.epoch
    return {
      import: async (paths: readonly string[]) => { this.assert(scope, epoch); return this.importReferences(taskId, paths) },
      export: async (assetId: string, path: string) => { this.assert(scope, epoch); await this.export(taskId, assetId, path) },
    }
  }
  async preview(taskId: string, assetId: string, forExport = false) {
    const { scope } = await this.task(taskId), epoch = this.epoch
    const asset = await this.options.store.getAsset(scope, taskId, assetId)
    if (!asset) throw new AppError('NOT_FOUND')
    const bytes = await this.options.store.readAsset(scope, taskId, assetId)
    const name = forExport && asset.source === 'output' ? await savedImageName(this.options.store, scope, asset) : undefined
    this.assert(scope, epoch)
    return { mime: asset.mime, bytes, ...(name ? { name } : {}) }
  }
  async export(taskId: string, assetId: string, path: string): Promise<void> {
    const { scope } = await this.task(taskId), epoch = this.epoch
    await this.options.store.exportAsset(scope, taskId, assetId, path)
    this.assert(scope, epoch)
  }
  async prepareRun(input: RunInput): Promise<MediaHostTools | undefined> {
    const { scope, subscriptionId } = await this.task(input.taskId), epoch = this.epoch
    const approved = input.employee.runtimeSnapshot
    if (input.subscriptionId !== input.employee.subscriptionId || (approved && (approved.enterpriseId !== scope.enterpriseId || approved.memberId !== scope.memberId || approved.subscriptionId !== input.subscriptionId))) throw new AppError('AUTH_REQUIRED')
    const runtime = !subscriptionId || input.scheduledImageAuthorization
      ? await this.assertScheduledImageRun(input.taskId, input, scope, epoch) : input.employee
    const capabilities = this.capabilities(runtime)
    this.capabilityLoads.delete(this.key(scope, input.taskId))
    this.caps.set(this.key(scope, input.taskId), capabilities)
    await this.options.store.saveSnapshot(scope, { version: 1, owner: scope, taskId: input.taskId, runId: input.runId,
      subscriptionId: input.subscriptionId, systemPrompt: input.employee.systemPrompt ?? '',
      skills: input.employee.runtimeSnapshot?.skills.map(skill => ({ path: skill.path, sha256: skill.sha256, version: skill.version })) ?? [],
      capabilities, runtimeSnapshot: input.employee.runtimeSnapshot, createdAt: Date.now() })
    this.assert(scope, epoch)
    const recovered: string[] = []
    for (const jobId of input.recoverJobIds ?? []) {
      try { mediaId.parse(jobId) } catch { continue }
      const job = await this.options.store.getJob(scope, input.taskId, jobId)
      if (!job || job.subscriptionId !== input.subscriptionId || job.submission === 'NOT_SENT') continue
      recovered.push(jobId)
      if (!missingImageTargetFailure(job) && (!(job.generationStatus === 'SUCCEEDED' || job.generationStatus === 'PARTIAL_SUCCEEDED') || job.saveStatus !== 'SAVED')) {
        await this.resume(input.taskId, jobId, false, true)
      }
    }
    if (recovered.length) this.runRecoveries.set(this.key(scope, input.taskId) + ':' + input.runId, recovered)
    if (!capabilities) return undefined
    const names: MediaToolName[] = capabilities.tools.filter(name => subscriptionId || name !== 'media_cancel_job')
    if (subscriptionId && input.allowImageReplacement && capabilities.tools.includes('media_generate_image') && canGenerateImages(input.toolPolicy)) names.push('media_replace_images')
    return { names, execute: async (name, raw, signal) => {
      this.assert(scope, epoch)
      if (!names.includes(name)) throw new AppError('PERMISSION_DENIED')
      if (name === 'media_replace_images') {
        return this.replaceImages(scope, epoch, { ...input, capabilities }, mediaReplacementInputSchema.parse(raw).jobIds, signal)
      }
      if (name === 'media_get_capabilities') {
        z.object({}).strict().parse(raw)
        const selected = new Set(this.selectedReferences.get(this.key(scope, input.taskId)) ?? [])
        const referenceAssets = (await this.options.store.listAssets(scope, input.taskId))
          .filter(asset => selected.has(asset.localAssetId)).map(asset => this.viewAsset(asset))
        const unconfirmedJobs = names.includes('media_replace_images') ? await this.listUnconfirmedImages(scope, input) : undefined
        this.assert(scope, epoch)
        return { capabilities, referenceAssets, ...(unconfirmedJobs?.length ? { unconfirmedJobs } : {}) }
      }
      if (name === 'media_generate_image') {
        const requested = mediaToolGenerationInputSchema.parse(raw)
        const profile = requested.profileId
          ? capabilities.profiles.find(item => item.profileId === requested.profileId)
          : capabilities.profiles.find(item => item.profileId === capabilities.defaultProfileId) ?? capabilities.profiles[0]
        if (!profile) throw new AppError('INVALID_ARGUMENT', { message: '当前授权配置没有可用的图片模型。' })
        const localAssetIds = requested.localAssetIds ?? this.selectedReferences.get(this.key(scope, input.taskId)) ?? []
        const operation = requested.operation ?? (localAssetIds.length && profile.operations.includes('edit')
          ? 'edit' : profile.operations.includes('generate') ? 'generate' : 'edit')
        if (capabilities.protocolVersion === 3) {
          if (requested.protocolVersion !== 3) throw new AppError('MISSING_SPEC', { details: { field: 'protocolVersion', source: 'client', stage: 'input-validation', submissionState: 'not_submitted' } })
          if (!requested.requestedSpec) throw new AppError('MISSING_SPEC', { details: { field: 'requestedSpec', source: 'client', stage: 'input-validation', submissionState: 'not_submitted' } })
          if (!requested.parameterSources) throw new AppError('MISSING_SPEC', { details: { field: 'parameterSources', source: 'client', stage: 'input-validation', submissionState: 'not_submitted' } })
          if (!requested.specRevision) throw new AppError('MISSING_SPEC', { details: { field: 'specRevision', source: 'client', stage: 'input-validation', submissionState: 'not_submitted' } })
          if (requested.parameters && !mediaSpecsEqual(requested.parameters, requested.requestedSpec)) throw new AppError('SPEC_CONFLICT')
          return this.generate(input.taskId, parseMediaInput({ profileId: profile.profileId, operation, localAssetIds,
            creativeBrief: requested.creativeBrief, parameters: requested.requestedSpec, protocolVersion: 3,
            requestedSpec: requested.requestedSpec, parameterSources: requested.parameterSources, specRevision: requested.specRevision,
          }), { ...input, capabilities }, signal)
        }
        if (requested.protocolVersion === 3 || requested.requestedSpec) throw new AppError('UPGRADE_REQUIRED')
        const requestedParameters = requested.parameters ?? {}
        const ratios = profile.allowedAspectRatios.filter(ratio => !profile.allowedSizes?.length || profile.allowedSizes.some(size => {
          const mapped = imageAspectRatio(size)
          return mapped === undefined || mapped === ratio
        }))
        if (requestedParameters.aspectRatio && !ratios.includes(requestedParameters.aspectRatio)) throw new AppError('INVALID_ARGUMENT')
        const sizes = (profile.allowedSizes ?? []).filter(size => {
          const ratio = imageAspectRatio(size)
          return ratio === undefined || profile.allowedAspectRatios.includes(ratio)
        })
        const size = requestedParameters.size
        if (size && !sizes.includes(size)) throw new AppError('INVALID_ARGUMENT')
        const aspectRatio = requestedParameters.aspectRatio
        const quality = requestedParameters.quality
        const count = requestedParameters.count
        if (aspectRatio === undefined) throw new AppError('MISSING_SPEC', { details: { field: 'parameters.aspectRatio', source: 'client', stage: 'input-validation', submissionState: 'not_submitted' } })
        if (count === undefined) throw new AppError('MISSING_SPEC', { details: { field: 'parameters.count', source: 'client', stage: 'input-validation', submissionState: 'not_submitted' } })
        if (!aspectRatio || (quality && !profile.allowedQualities?.includes(quality)) || (size && imageAspectRatio(size) && imageAspectRatio(size) !== aspectRatio)) {
          throw new AppError('INVALID_ARGUMENT')
        }
        const normalized = parseMediaInput({ profileId: profile.profileId, operation, localAssetIds, creativeBrief: requested.creativeBrief,
          parameters: { aspectRatio, count, ...(size ? { size } : {}), ...(quality ? { quality } : {}) } })
        return this.generate(input.taskId, normalized, { ...input, capabilities }, signal)
      }
      const args = z.object({ jobId: mediaId, cancelUpstream: z.boolean().optional() }).strict().parse(raw)
      if (name === 'media_cancel_job') await this.cancel(input.taskId, args.jobId, args.cancelUpstream ?? false, input, signal)
      return this.getJobView(input.taskId, args.jobId)
    } }
  }
  async generateTaskMedia(taskId: string, raw: MediaGenerationInput): Promise<MediaJobView> {
    const initialScope = this.scope(), initialEpoch = this.epoch, stopKey = this.key(initialScope, taskId)
    const stopVersion = this.taskStops.get(stopKey) ?? 0
    const { scope, subscriptionId } = await this.task(taskId), epoch = this.epoch
    if (!subscriptionId) throw new AppError('PERMISSION_DENIED')
    const employee = await this.network(scope, this.sessionController.signal, () => this.options.authorize(subscriptionId))
    this.assert(scope, epoch)
    if (!employee) throw new AppError('EMPLOYEE_UNAVAILABLE')
    const capabilities = this.capabilities(employee)
    if (!capabilities) throw new AppError('SERVICE_UNAVAILABLE')
    const runId = randomUUID(), toolPolicy = await this.options.policy?.(taskId)
    this.assert(scope, epoch)
    await this.prepareRun({ taskId, runId, subscriptionId, employee, toolPolicy, requestApproval: this.options.requestApproval })
    this.assert(initialScope, initialEpoch)
    if (stopVersion !== (this.taskStops.get(stopKey) ?? 0)) throw new AppError('INVALID_STATE')
    return this.generate(taskId, parseMediaInput(raw), { runId, subscriptionId, toolPolicy, capabilities, interactiveQuote: true })
  }

  private async listUnconfirmedImages(scope: TaskOwnerScope, input: RunInput) {
    const [jobs, decisions] = await Promise.all([
      this.options.store.listJobs(scope, input.taskId), this.options.store.imageReplacementDecisions(scope, input.taskId),
    ])
    return jobs.filter(job => job.subscriptionId === input.subscriptionId && imageSubmissionUnconfirmed(job))
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, 32).map(job => ({
        jobId: job.jobId, creativeBrief: job.input.creativeBrief.slice(0, 300),
        replacementAvailable: job.generationStatus === 'SUBMISSION_UNKNOWN' && job.runId !== input.runId && !decisions.has(job.jobId) && job.clientActions?.canStartNewRequest !== false,
      }))
  }

  private async replaceImages(scope: TaskOwnerScope, epoch: number, binding: RunInput & { capabilities: MediaCapabilities }, jobIds: string[], signal?: AbortSignal) {
    const { taskId, runId, subscriptionId } = binding
    const key = `replace:${this.key(scope, taskId)}`
    if (this.activities.has(key)) throw new AppError('CONFLICT')
    const controller = new AbortController()
    const parent = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const check = () => { this.assert(scope, epoch); parent.throwIfAborted() }
    check()
    let finish!: () => void
    const promise = new Promise<void>(resolve => { finish = resolve })
    this.activities.set(key, { taskId, controller, promise })
    try {
      if ((await this.task(taskId)).subscriptionId !== subscriptionId) throw new AppError('AUTH_REQUIRED')
      if (await this.options.store.isArchived(scope, taskId)) throw new AppError('INVALID_STATE')
      const decisions = await this.options.store.imageReplacementDecisions(scope, taskId)
      const originals = await Promise.all(jobIds.map(async id => {
        const job = await this.options.store.getJob(scope, taskId, id)
        if (!job || job.subscriptionId !== subscriptionId) throw new AppError('NOT_FOUND')
        return job
      }))
      check()
      const eligible = originals.filter(job => !decisions.has(job.jobId) && job.runId !== runId &&
        job.generationStatus === 'SUBMISSION_UNKNOWN' && imageSubmissionUnconfirmed(job) && job.clientActions?.canStartNewRequest !== false)
      if (!eligible.length) throw new AppError('CONFLICT', { message: '没有可替换的图片任务。已处理或本轮刚提交的任务不会重复请求确认，请查看原任务。' })

      // Consume the explicit replacement request before any paid submission.
      const recorded = await this.options.store.recordImageReplacement(scope, taskId, eligible.map(job => job.jobId), 'approved', check)
      check()
      if (!recorded) throw new AppError('CONFLICT')

      const eligibleIds = new Set(eligible.map(job => job.jobId))
      const replacements = []
      for (const job of originals) {
        if (!eligibleIds.has(job.jobId)) { replacements.push({ originalJobId: job.jobId, status: 'skipped' as const }); continue }
        try {
          const replacement = await this.generate(taskId, job.input, binding, parent, job.jobId)
          replacements.push({ originalJobId: job.jobId, status: 'created' as const, job: replacement })
        } catch (error) {
          check()
          if (error instanceof AppError && error.code === 'AUTH_REQUIRED') throw error
          replacements.push({ originalJobId: job.jobId, status: 'not_completed' as const })
        }
      }
      return { replacements }
    } finally {
      this.releaseActivity(key, controller)
      finish()
    }
  }

  private async generate(taskId: string, originalInput: MediaGenerationInput, binding: Pick<RunInput, 'runId' | 'subscriptionId' | 'toolPolicy' | 'onJobCreated' | 'scheduledImageAuthorization' | 'interactiveQuote'> & { capabilities: MediaCapabilities }, signal?: AbortSignal, replacesJobId?: string): Promise<MediaJobView> {
    const epoch = this.epoch, initialScope = this.scope(), stopKey = this.key(initialScope, taskId)
    const stopVersion = this.taskStops.get(stopKey) ?? 0
    const { scope, subscriptionId: taskSubscriptionId } = await this.task(taskId)
    const subscriptionId = binding.subscriptionId
    if (await this.options.store.isArchived(scope, taskId)) throw new AppError('INVALID_STATE')
    this.assert(scope, epoch); signal?.throwIfAborted()
    if (stopVersion !== (this.taskStops.get(stopKey) ?? 0)) throw new AppError('INVALID_STATE')
    if (binding.scheduledImageAuthorization) {
      const runtime = await this.assertScheduledImageRun(taskId, binding, scope, epoch, signal)
      if (!this.capabilities(runtime)?.tools.includes('media_generate_image')) throw new ScheduledImageAuthorizationError()
    } else if (taskSubscriptionId !== subscriptionId) throw new AppError('AUTH_REQUIRED')
    this.assert(scope, epoch); signal?.throwIfAborted()
    if (stopVersion !== (this.taskStops.get(stopKey) ?? 0)) throw new AppError('INVALID_STATE')
    if (!canGenerateImages(binding.toolPolicy)) throw new AppError('PERMISSION_DENIED')
    const gateway = this.gateway()
    const realGateway = gateway.quoteRequiresUploadedReferences === true
    const input = realGateway ? { ...originalInput, creativeBrief: imageBriefWithMode(originalInput.operation, originalInput.creativeBrief) } : originalInput
    const profile = binding.capabilities.profiles.find(profile => profile.profileId === input.profileId)
    const negotiated = input.protocolVersion === 3 && binding.capabilities.protocolVersion === 3
    if ((input.protocolVersion === 3) !== (binding.capabilities.protocolVersion === 3)) throw new AppError('UPGRADE_REQUIRED')
    if (!binding.capabilities.tools.includes('media_generate_image') || !profile || !profile.operations.includes(input.operation)) {
      throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'image-operation-unavailable' } })
    }
    if (!negotiated && profile.maxCount !== undefined && input.parameters.count !== undefined && input.parameters.count > profile.maxCount) {
      throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'image-count-limit', limit: profile.maxCount } })
    }
    if (input.localAssetIds.length > 0 && !profile.capabilities.referenceImage) {
      throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'media-reference-invalid', issue: { reason: 'count', max: 0 } } })
    }
    if (input.operation === 'edit' && input.localAssetIds.length === 0) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'image-edit-reference-required' } })
    if (new Set(input.localAssetIds).size !== input.localAssetIds.length) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'reference-selection-duplicate' } })
    if (!negotiated && (!input.parameters.aspectRatio || !profile.allowedAspectRatios.includes(input.parameters.aspectRatio)
        || input.parameters.count === undefined || profile.maxCount === undefined || input.parameters.count > profile.maxCount
        || (input.parameters.size !== undefined && !profile.allowedSizes?.includes(input.parameters.size))
        || (input.parameters.quality !== undefined && profile.allowedQualities !== undefined && !profile.allowedQualities.includes(input.parameters.quality)))) throw new AppError('INVALID_ARGUMENT', {
        message: '图片参数不受当前配置支持，请查询 media_get_capabilities，按返回的操作、比例、尺寸、数量和质量选项重试；未提供质量选项时不要传 quality。这不是权限拒绝。',
      })
    if (realGateway && input.creativeBrief.length > SEP_IMAGE_BRIEF_MAX_LENGTH) {
      const maxBodyLength = SEP_IMAGE_BRIEF_MAX_LENGTH - IMAGE_BRIEF_PREFIX[input.operation].length - 2
      throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'image-prompt-too-long', limit: maxBodyLength },
        details: { resource: 'image', field: 'creativeBrief', stage: 'input-validation', source: 'client',
          submissionState: 'not_submitted', billingState: 'not_reserved' } })
    }
    if (negotiated && (!input.requestedSpec || !mediaSpecsEqual(input.parameters, input.requestedSpec))) throw new AppError('SPEC_CONFLICT')
    if (negotiated && input.requestedSpec) {
      gateway.validateV3Spec?.(input.requestedSpec)
      const count = profile.parameters?.count
      const maxCount = count?.support === 'supported' && count.operations.includes(input.operation) ? count.maximum : undefined
      if (input.requestedSpec.count !== undefined && maxCount !== undefined && input.requestedSpec.count > maxCount) {
        throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'image-count-limit', limit: maxCount }, details: { resource: 'image',
          field: 'requestedSpec.count', stage: 'input-validation', source: 'client', requestedValue: input.requestedSpec.count,
          recovery: 'revise_request', submissionState: 'not_submitted', billingState: 'not_reserved' } })
      }
      if (realGateway && input.operation === 'generate' && input.localAssetIds.length > 0) {
        throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'image-reference-requires-edit' } })
      }
    }
    if (!negotiated) {
    const size = input.parameters.size
    if ((realGateway || profile.allowedSizes?.length) && size === undefined) throw new AppError('MISSING_SPEC', { details: { field: 'size' } })
    if ((realGateway || profile.allowedQualities?.length) && input.parameters.quality === undefined) throw new AppError('MISSING_SPEC', { details: { field: 'quality' } })
    if (size && imageAspectRatio(size) !== undefined && imageAspectRatio(size) !== input.parameters.aspectRatio) {
      throw new AppError('INVALID_ARGUMENT', { message: '图片比例与尺寸不匹配。' })
    }
    if (realGateway) realMediaParameters(input.parameters)
    }
    const gate = this.key(scope, taskId)
    if (this.submitting.has(gate)) throw new AppError('CONFLICT', { feedback: { reason: 'media-submit-in-progress' } })
    if (this.activities.size >= 4) throw new AppError('RATE_LIMITED', { feedback: { reason: 'image-local-concurrency-limit' } })
    this.submitting.add(gate)
    const controller = new AbortController(), parent = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    const jobId = randomUUID(), activityKey = this.key(scope, jobId)
    let job: LocalMediaJob | undefined
    let finish: () => void = () => undefined
    const pending = new Promise<void>(resolve => { finish = resolve })
    let trackingStarted = false
    this.activities.set(activityKey, { taskId, controller, promise: pending })
    try {
      const assertOriginalUnconfirmed = async (id: string) => {
        const original = await this.options.store.getJob(scope, taskId, id)
        this.assert(scope, epoch); parent.throwIfAborted()
        if (!original || original.subscriptionId !== subscriptionId || !imageSubmissionUnconfirmed(original) || original.clientActions?.canStartNewRequest === false) throw new AppError('CONFLICT', { feedback: { reason: 'image-redo-unavailable' } })
      }
      if (replacesJobId) await assertOriginalUnconfirmed(replacesJobId)
      else {
        const duplicates = (await this.options.store.listJobs(scope, taskId)).some(previous =>
          previous.subscriptionId === subscriptionId && imageSubmissionUnconfirmed(previous) &&
          previous.input.operation === input.operation &&
          (realGateway ? imageBriefWithMode(previous.input.operation, previous.input.creativeBrief) : previous.input.creativeBrief) === input.creativeBrief &&
          mediaSpecsEqual(previous.input.parameters, input.parameters) &&
          previous.input.localAssetIds.length === input.localAssetIds.length &&
          previous.input.localAssetIds.every((id, index) => id === input.localAssetIds[index]))
        this.assert(scope, epoch); parent.throwIfAborted()
        if (duplicates) throw new AppError('CONFLICT', { feedback: { reason: 'image-redo-unconfirmed' } })
      }
      const referenceHashes: string[] = [], referenceIds: string[] = []
      const references: MediaReferenceInfo[] = []
      for (const id of input.localAssetIds) {
        const asset = await this.options.store.getAsset(scope, taskId, id)
        if (!asset || asset.taskId !== taskId) throw new AppError('NOT_FOUND')
        references.push(asset)
        referenceHashes.push(asset.sha256)
      }
      const referenceIssue = mediaReferenceIssue(references, imageReferenceSupport(profile, negotiated, input.operation))
      if (referenceIssue) throw new AppError('INVALID_ARGUMENT', { feedback: { reason: 'media-reference-invalid', issue: referenceIssue } })
      const semantic = { ...(negotiated ? { protocolVersion: 3 as const, requestedSpec: input.requestedSpec,
        parameterSources: input.parameterSources, specRevision: input.specRevision } : {}), profileId: profile.profileId, configVersion: profile.configVersion, operation: input.operation,
        referenceHashes, creativeBrief: input.creativeBrief, parameters: negotiated ? { ...input.requestedSpec } : { aspectRatio: input.parameters.aspectRatio, count: input.parameters.count,
          ...(input.parameters.size ? { size: input.parameters.size } : {}), ...(input.parameters.quality ? { quality: input.parameters.quality } : {}) } }
      const requestHash = gateway.quoteRequiresUploadedReferences ? realMediaSemanticHash(semantic)
        : createHash('sha256').update(JSON.stringify(semantic)).digest('hex')
      const uploadReferences = async () => {
        for (const id of input.localAssetIds) {
          const asset = await this.options.store.getAsset(scope, taskId, id)
          if (!asset) throw new AppError('NOT_FOUND')
          const bytes = await this.options.store.readAsset(scope, taskId, id)
          const uploaded = z.object({ referenceId: z.string().min(1).max(256), sha256: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.number().int().positive() }).strict()
            .parse(await this.network(scope, parent, s => gateway.uploadReference(binding.subscriptionId, { bytes, mime: asset.mime, sha256: asset.sha256 }, s)))
          if (uploaded.sha256 !== asset.sha256 || uploaded.expiresAt <= Date.now()) throw new AppError('INVALID_STATE')
          referenceIds.push(uploaded.referenceId)
        }
      }
      // SEP quotes bind the IDs returned from uploading the selected references.
      if (gateway.quoteRequiresUploadedReferences) await uploadReferences()
      const quoteRequest = { ...semantic, referenceIds, requestHash }
      const readQuote = async () => {
        const next = mediaQuoteSchema.parse(await this.network(scope, parent, s => gateway.quote(binding.subscriptionId, quoteRequest, s)))
        if (negotiated && (!next.effectiveSpec || !imageEffectiveSpecMatches(input.requestedSpec!, next.effectiveSpec))) throw new AppError('SPEC_CONFLICT')
        // Keep legacy quote fields readable; unknown prices cannot authorize generation.
        if (next.requestHash !== requestHash || !next.authorized || !next.budgetAuthorized
          || next.status !== 'quoted' || next.amount === null || !next.currency?.trim()) throw new AppError('PERMISSION_DENIED')
        return next
      }
      const firstQuote = await readQuote()
      const quote = firstQuote.expiresAt <= Date.now() ? await readQuote() : firstQuote
      if (quote.expiresAt <= Date.now()) throw new AppError('PERMISSION_DENIED', { message: '报价授权已过期，请重新发起。' })
      if (!gateway.quoteRequiresUploadedReferences) await uploadReferences()
      const confirmed = binding.interactiveQuote && !binding.scheduledImageAuthorization && this.options.confirmQuote
        ? await this.options.confirmQuote(scope, { taskId, runId: binding.runId, subscriptionId }, {
          kind: 'image', amount: quote.amount, currency: quote.currency, expiresAt: quote.expiresAt,
          count: quote.effectiveSpec?.count ?? input.parameters.count,
        }, parent) : false
      if (confirmed) {
        this.assert(scope, epoch); parent.throwIfAborted()
        if ((await this.task(taskId)).subscriptionId !== subscriptionId) throw new AppError('AUTH_REQUIRED')
      }
      if (replacesJobId) await assertOriginalUnconfirmed(replacesJobId)
      if (binding.scheduledImageAuthorization) {
        const runtime = await this.assertScheduledImageRun(taskId, binding, scope, epoch, parent)
        if (!this.capabilities(runtime)?.tools.includes('media_generate_image')) throw new ScheduledImageAuthorizationError()
      }
      const now = Date.now(), clientRequestId = randomUUID()
      job = { version: 1, owner: scope, jobId, taskId, runId: binding.runId, subscriptionId: binding.subscriptionId,
        clientRequestId, requestHash, input, profile, request: { ...semantic, referenceIds, requestHash, quoteId: quote.quoteId, clientRequestId },
        quote, approval: confirmed ? 'manual' : 'automatic', receiptId: null, submission: 'NOT_SENT', generationStatus: 'SUBMITTING',
        trackingStatus: 'ACTIVE', saveStatus: 'PENDING', outputs: [], billingStatus: 'UNKNOWN', nextPollAt: now, attempts: 0, error: null, createdAt: now, updatedAt: now }
      this.assert(scope, epoch); parent.throwIfAborted()
      await this.options.store.saveJob(scope, job)
      await binding.onJobCreated?.({ kind: 'image', jobId, operation: input.operation, localAssetIds: input.localAssetIds })
      this.assert(scope, epoch); parent.throwIfAborted()
      if (quote.expiresAt <= Date.now()) throw new AppError('QUOTE_EXPIRED', { feedback: { reason: 'media-quote-expired-before-submit' } })
      job = { ...job, submission: 'MAYBE_SENT' }
      await this.options.store.saveJob(scope, job)
      try {
        // SEP can spend up to 180s waiting on its upstream image provider. Keep this
        // phase separate from ordinary control-plane calls so a slow accepted submit
        // becomes an UNKNOWN request that is queried by its original id instead of
        // being mistaken for a local failure or retried with a new id.
        this.acceptReceipt(job, await this.network(scope, parent, s => gateway.submit(binding.subscriptionId, job!.request, s), this.options.submissionTimeoutMs ?? 190_000, job, true))
      } catch (error) {
        this.invalidateCapabilities(scope, taskId, epoch, error)
        job.failure = mediaJobFailure(error, 'image-submit')
        job.queryRateLimit = mediaRateLimit(error, Date.now(), this.options.pollFloorMs ?? 1_000)
        job.diagnosticErrors = appendMediaDiagnosticError(job.diagnosticErrors, 'image-submit', error)
        job.error = job.failure.code
        const recovery = mediaSubmissionRecovery(error, job.clientRequestId)
        if (recovery && (!isImageMissingTargetRejection(job.failure) || recovery.receiptId)) {
          job.recoveryReceiptId = recovery.receiptId
          job.rateLimitRetryAt = recovery.retryAt
          job.nextPollAt = recovery.retryAt ?? Date.now()
          job.generationStatus = 'SUBMISSION_UNKNOWN'
        } else if (mediaSubmissionRejected(job.failure) || isImageMissingTargetRejection(job.failure)) {
          job.generationStatus = 'FAILED'
          job.trackingStatus = 'STOPPED'
          job.submissionFailure = job.failure
          if (mediaSubmissionRejected(job.failure)) job.billingStatus = mediaFailureBillingStatus(job.failure)
          if (this.needsBillingQuery(job)) job.trackingStatus = 'ACTIVE'
          job.updatedAt = Date.now()
        } else {
          job.generationStatus = 'SUBMISSION_UNKNOWN'
        }
      }
      // Persistence failure must not rewrite a confirmed receipt into an unknown submission.
      await this.options.store.saveJob(scope, job)
      this.assert(scope, epoch)
      if (missingImageTargetFailure(job)) return this.viewJob(job, [])
      if (mediaSubmissionRejected(job.submissionFailure) && !this.needsBillingQuery(job)) return this.viewJob(job, [])
      const submitted = job
      let saved!: () => void
      const initialSave = new Promise<void>(resolve => { saved = resolve })
      // Once the submitted job is durable, model handoff cannot cancel host-owned saving.
      // Explicit task/session stops still abort the activity controller.
      const tracking = this.track(scope, submitted, controller.signal, epoch, { onInitialSave: saved }).finally(finish)
      this.activities.set(activityKey, { taskId, controller, promise: tracking, job: submitted })
      trackingStarted = true
      void tracking.finally(() => this.releaseActivity(activityKey, controller)).catch(() => undefined)
      if (job.profile.executionMode === 'sync-response' && (job.generationStatus === 'SUCCEEDED' || job.generationStatus === 'PARTIAL_SUCCEEDED')) {
        await initialSave
        this.assert(scope, epoch)
        return await this.getJobView(taskId, jobId)
      }
      const assets = await this.options.store.listAssets(scope, taskId)
      this.assert(scope, epoch)
      return this.viewJob(job, assets)
    } catch (error) {
      this.invalidateCapabilities(scope, taskId, epoch, error)
      if (trackingStarted) {
        controller.abort()
        await this.activities.get(activityKey)?.promise.catch(() => undefined)
      } else if (job) {
        job.trackingStatus = epoch !== this.epoch && parent.reason !== explicitStop ? 'INTERRUPTED' : 'STOPPED'
        if (job.submission === 'NOT_SENT') { job.generationStatus = 'FAILED'; job.error = '请求未提交。' }
        job.updatedAt = Date.now()
        try { await this.options.store.saveJob(scope, job) } catch {
          log.warn('media submission state could not be saved', { taskId, jobId })
        }
      }
      throw error
    } finally {
      if (!trackingStarted) { this.releaseActivity(activityKey, controller); finish() }
      this.submitting.delete(gate)
    }
  }
  private acceptReceipt(job: LocalMediaJob, raw: unknown): void {
    const receipt: MediaReceipt = mediaReceiptSchema.parse(raw)
    if (receipt.clientRequestId !== job.clientRequestId || receipt.profileId !== job.profile.profileId || receipt.configVersion !== job.profile.configVersion
      || ((job.receiptId ?? job.recoveryReceiptId) && (job.receiptId ?? job.recoveryReceiptId) !== receipt.receiptId) || new Set(receipt.outputs.map(output => output.outputId)).size !== receipt.outputs.length
      || (job.input.protocolVersion !== 3 && job.input.parameters.count !== undefined && receipt.outputs.length > job.input.parameters.count)) throw new AppError('INVALID_ARGUMENT')
    if (job.receiptVersion === 2 && receipt.receiptVersion !== 2) return
    if (receipt.execution && ['unobserved', 'not_applicable'].includes(receipt.execution.submissionStatus)) {
      if (job.execution && receipt.execution.operationError) job.execution.operationError = safeMediaUpstreamError(receipt.execution.operationError)
      return
    }
    const status = mediaGenerationState(receipt.status, receipt)
    if (mediaSubmissionRejected(job.submissionFailure) && !['FAILED', 'CANCELLED', 'RESULT_EXPIRED'].includes(status)) return
    if (job.receiptId && (
      terminal.has(job.generationStatus) && status !== job.generationStatus &&
        !(status === 'RESULT_EXPIRED' && ['SUCCEEDED', 'PARTIAL_SUCCEEDED'].includes(job.generationStatus)) ||
      job.generationStatus === 'RUNNING' && ['QUEUED', 'SUBMITTING', 'SUBMISSION_UNKNOWN'].includes(status) ||
      job.generationStatus === 'QUEUED' && ['SUBMITTING', 'SUBMISSION_UNKNOWN'].includes(status))) return
    const priorMismatch = job.errorCode === 'OUTPUT_SPEC_MISMATCH'
    const sameGeneration = !!job.receiptId && terminal.has(job.generationStatus) &&
      (job.generationStatus === status || status === 'RESULT_EXPIRED')
    Object.assign(job, { billingError: undefined }, safeMediaExecutionFields(receipt))
    job.platformStatus = receipt.status
    job.receiptId = receipt.receiptId; job.submission = 'RECEIPTED'; job.generationStatus = status
    job.outputs = receipt.outputs; job.billingStatus = receipt.billingStatus
    job.actualSpec = receipt.actualSpec
    job.recovery = receipt.recovery; job.errorCode = receipt.errorCode
    job.outputErrors = sameGeneration && !receipt.outputErrors?.length ? job.outputErrors : receipt.outputErrors
    job.upstreamError = safeMediaUpstreamError(receipt.upstreamError) ?? (sameGeneration && receipt.receiptVersion !== 2 ? job.upstreamError : undefined)
    job.submissionFailure = status === 'SUBMISSION_UNKNOWN'
      ? job.submissionFailure ?? (job.failure?.stage === 'image-submit' ? job.failure : undefined) : undefined
    job.failure = sameGeneration && job.failure?.stage === 'image-save' ? job.failure : undefined
    job.queryRateLimit = undefined
    if (priorMismatch) job.errorCode = 'OUTPUT_SPEC_MISMATCH'
    if (job.input.protocolVersion === 3 && receipt.actualSpec && job.input.requestedSpec && Object.entries(job.input.requestedSpec).some(([key, requested]) => {
      const actual = receipt.actualSpec![key as keyof typeof receipt.actualSpec]
      return actual !== undefined && !mediaSpecsEqual({ [key]: requested }, { [key]: actual })
    })) job.errorCode = 'OUTPUT_SPEC_MISMATCH'
    this.recordOutputMismatch(job)
    job.rateLimitRetryAt = undefined
    job.nextPollAt = Date.now() + Math.max(this.options.pollFloorMs ?? 1_000, receipt.pollAfterMs ?? 0)
    job.error = null; job.attempts = 0; job.updatedAt = Date.now()
    if (terminal.has(status) && job.providerWaitMs === undefined) job.providerWaitMs = Math.max(0, job.updatedAt - job.createdAt)
  }
  private outputSpecEvidence(job: LocalMediaJob, assets: MediaAssetView[]): { width: number | null; height: number | null; outputFormat: string }[] {
    return job.outputs.map(output => {
      const asset = assets.find(item => item.jobId === job.jobId && item.outputId === output.outputId && item.status === 'SAVED')
      return { width: asset?.width ?? output.width,
        height: asset?.height ?? output.height, outputFormat: asset?.mime ?? output.mime }
    })
  }
  private recordOutputMismatch(job: LocalMediaJob, assets: MediaAssetView[] = []): void {
    const requested = job.input.requestedSpec
    if (job.input.protocolVersion !== 3 || !requested) return
    const succeeded = job.generationStatus === 'SUCCEEDED' || job.generationStatus === 'PARTIAL_SUCCEEDED'
    if (succeeded && (job.receiptVersion !== 2 || job.fileStatus === 'available') && requested.count !== undefined && job.outputs.length !== requested.count) job.errorCode = 'OUTPUT_SPEC_MISMATCH'
    const size = requested.size?.split('x').map(Number)
    for (const output of this.outputSpecEvidence(job, assets)) {
      if ((output.width !== null && ((requested.width !== undefined && output.width !== requested.width) || (size && output.width !== size[0])))
        || (output.height !== null && ((requested.height !== undefined && output.height !== requested.height) || (size && output.height !== size[1])))
        || (requested.outputFormat !== undefined && requested.outputFormat !== output.outputFormat)
        || (requested.aspectRatio !== undefined && output.width !== null && output.height !== null
          && !mediaSpecsEqual({ aspectRatio: requested.aspectRatio }, { aspectRatio: imageAspectRatio(`${output.width}x${output.height}`) }))) {
        job.errorCode = 'OUTPUT_SPEC_MISMATCH'
      }
    }
  }
  private async outputSaved(scope: TaskOwnerScope, job: LocalMediaJob, outputId: string): Promise<boolean> {
    if (this.options.store.isOutputSaved) return this.options.store.isOutputSaved(scope, job.taskId, job.jobId, outputId)
    return (await this.options.store.listAssets(scope, job.taskId)).some(asset => asset.jobId === job.jobId && asset.outputId === outputId && asset.status === 'SAVED')
  }

  private async save(scope: TaskOwnerScope, job: LocalMediaJob, parent: AbortSignal, repair = false, automatic = true): Promise<void> {
    parent.throwIfAborted()
    if (!job.outputs.length || !job.receiptId) return
    const downloadStartedAt = Date.now()
    let downloaded = 0
    let failed = 0, expired = 0
    const missing = []
    for (const output of job.outputs) if (!await this.outputSaved(scope, job, output.outputId)) missing.push(output)
    if (!missing.length) {
      this.recordOutputMismatch(job, await this.options.store.listAssets(scope, job.taskId))
      if (job.failure?.stage === 'image-save') job.failure = undefined
      job.downloadRateLimit = undefined
      job.saveStatus = 'SAVED'; await this.options.store.saveJob(scope, job)
      return
    }
    if ((automatic && job.downloadAutoResumeStopped) || mediaRetryDeferred(job.downloadRateLimit, Date.now(), automatic)) return
    // Keep the old deadline durable until the attempt finishes, including across shutdown.
    let downloadRateLimit: LocalMediaJob['downloadRateLimit']
    job.saveStatus = 'SAVING'; await this.options.store.saveJob(scope, job)
    for (const output of job.outputs) {
      if (await this.outputSaved(scope, job, output.outputId)) continue
      if (output.expiresAt !== null && output.expiresAt <= Date.now()) { failed++; expired++; continue }
      if (job.recovery?.canDownload === false) { failed++; continue }
      try {
        await this.network(scope, parent, async signal => {
          const stream = await this.gateway().content(job.subscriptionId, job.receiptId!, output.outputId, signal)
          const asset = await this.options.store.saveOutput(scope, job.taskId, job.jobId, output, stream, signal, { repairCorrupt: repair })
          this.options.onOutputSaved?.(scope, job.taskId, asset.localAssetId, asset.createdAt, job.createdAt)
        }, undefined, job)
        downloaded++
      } catch (error) {
        if (parent.aborted) throw parent.reason
        job.failure = mediaJobFailure(error, 'image-save')
        job.diagnosticErrors = appendMediaDiagnosticError(job.diagnosticErrors, 'image-save', error)
        downloadRateLimit = mediaRateLimit(error, Date.now(), this.options.pollFloorMs ?? 1_000)
        if (error instanceof AppError && (error.code === 'AUTH_REQUIRED' || error.code === 'PERMISSION_DENIED')) throw error
        log.warn('original image download failed', { taskId: job.taskId, jobId: job.jobId, outputId: output.outputId,
          ...job.failure })
        failed++
        if (downloadRateLimit) break
      }
    }
    job.downloadRateLimit = downloadRateLimit
    job.saveStatus = failed ? 'SAVE_FAILED' : 'SAVED'
    if (!failed && job.failure?.stage === 'image-save') job.failure = undefined
    job.error = !failed ? null : expired === failed ? '未保存的原结果已过期，无法再次下载；已保存的图片仍可使用。'
      : job.recovery?.canDownload === false ? '原结果当前不可下载，不会重新生成。' : '部分图片未保存，可以重试保存原结果。'
    if (downloaded > 0) job.downloadMs = (job.downloadMs ?? 0) + (Date.now() - downloadStartedAt)
    this.recordOutputMismatch(job, await this.options.store.listAssets(scope, job.taskId))
    await this.options.store.saveJob(scope, job)
    if (!parent.aborted) this.scheduleDownload(scope, job)
  }

  private downloadDeadline(job: LocalMediaJob): number | undefined {
    const gate = job.downloadRateLimit
    if (!gate?.automatic || job.downloadAutoResumeStopped || job.trackingStatus === 'AUTH_REQUIRED' || !job.receiptId ||
      !['SUCCEEDED', 'PARTIAL_SUCCEEDED'].includes(job.generationStatus) || !['SAVE_FAILED', 'SAVING'].includes(job.saveStatus) ||
      job.recovery?.canDownload === false || !job.outputs.some(output => output.expiresAt === null || output.expiresAt > gate.retryAt)) return
    return gate.retryAt
  }

  private scheduleDownload(scope: TaskOwnerScope, job: LocalMediaJob): void {
    const deadline = this.downloadDeadline(job), { taskId, jobId } = job
    const epoch = this.epoch, key = this.key(scope, jobId), taskKey = this.key(scope, taskId)
    if (deadline === undefined || this.deferredDownloads.has(key)) return
    const stop = this.taskStops.get(taskKey), jobStop = this.jobStops.get(key)
    const controller = new AbortController()
    const signal = controller.signal
    const check = () => {
      this.assert(scope, epoch); signal.throwIfAborted()
      if (stop !== this.taskStops.get(taskKey) || jobStop !== this.jobStops.get(key)) throw explicitStop
    }
    const retry = async () => {
      let at: number | undefined = deadline
      while (at !== undefined) {
        await delay(Math.min(2_147_483_647, Math.max(1, this.options.pollFloorMs ?? 1_000, at - Date.now())), undefined, { signal, ref: false })
        at = await this.jobWrites.run(key, async () => {
          check()
          const current = this.activities.get(key)?.job ?? await this.options.store.getJob(scope, taskId, jobId)
          check()
          if (!current) return
          const next = this.downloadDeadline(current)
          if (next === undefined || next > Date.now()) return next
          const binding = await this.options.getTask(taskId)
          check()
          if (!binding?.subscriptionId) return
          try {
            // The original job may belong to an arrangement employee, not the current task employee.
            const employee = await this.network(scope, signal, () => this.options.authorize(current.subscriptionId))
            check()
            if (!employee || employee.subscriptionId !== current.subscriptionId) throw new AppError('AUTH_REQUIRED')
            await this.save(scope, current, signal, true)
          } catch (error) {
            if (current.saveStatus === 'SAVING') current.saveStatus = 'SAVE_FAILED'
            if (!signal.aborted && error instanceof AppError && ['AUTH_REQUIRED', 'PERMISSION_DENIED'].includes(error.code)) {
              current.trackingStatus = 'AUTH_REQUIRED'
              current.failure = mediaJobFailure(error, 'image-save')
            }
            await this.options.store.saveJob(scope, current)
            throw error
          }
          return this.downloadDeadline(current)
        })
      }
    }
    const promise = retry().catch(error => {
      if (!signal.aborted && error !== explicitStop) log.warn('deferred image download interrupted', { taskId, jobId })
    }).finally(() => {
      if (this.deferredDownloads.get(key)?.controller === controller) this.deferredDownloads.delete(key)
    })
    this.deferredDownloads.set(key, { taskId, controller, promise })
  }
  private async track(
    scope: TaskOwnerScope,
    job: LocalMediaJob,
    parent: AbortSignal,
    epoch = this.epoch,
    options: { repair?: boolean; onInitialSave?: () => void; manualDownload?: boolean; manualQuery?: boolean } = {},
  ): Promise<void> {
    let trackingStartedAt = Date.now()
    const locked = <T>(work: () => Promise<T>) => this.jobWrites.run(this.key(scope, job.jobId), work)
    let pollWaitingUntil: number | undefined
    const roundController = new AbortController()
    const round = roundController.signal
    let roundTimer: ReturnType<typeof setTimeout>
    const roundBudget = this.options.tracker?.budgetMs ?? MEDIA_RECOVERY_DEFAULTS.budgetMs
    const expireRound = () => {
      trackingStartedAt = Math.max(trackingStartedAt, this.rateLimitRecoveryAt.get(job) ?? 0)
      if (job.rateLimitRetryAt !== undefined || pollWaitingUntil !== undefined) {
        roundTimer = setTimeout(expireRound, Math.min(2_147_483_647,
          Math.max(roundBudget, (pollWaitingUntil ?? job.rateLimitRetryAt ?? 0) - Date.now())))
        roundTimer.unref?.()
      } else if (Date.now() - trackingStartedAt < roundBudget) {
        roundTimer = setTimeout(expireRound, roundBudget - (Date.now() - trackingStartedAt))
        roundTimer.unref?.()
      } else roundController.abort(new DOMException('Tracking round expired', 'TimeoutError'))
    }
    roundTimer = setTimeout(expireRound, roundBudget)
    roundTimer.unref?.()
    const originalParent = parent
    parent = AbortSignal.any([parent, round])
    let polls = 0
    let advertisedInterval = Math.max(0, job.nextPollAt - Date.now())
    let initialSaveNotified = false
    const notifyInitialSave = () => {
      if (initialSaveNotified) return
      initialSaveNotified = true
      options.onInitialSave?.()
    }
    try {
      // Generation may finish before billing. Deliver its outputs before querying the original receipt further.
      if (terminal.has(job.generationStatus)) {
        await locked(() => this.save(scope, job, parent, options.repair === true, !options.manualDownload))
        notifyInitialSave()
      }
      while (mediaReceiptNeedsPoll(job) ?? (!terminal.has(job.generationStatus) || this.needsBillingQuery(job))) {
        trackingStartedAt = Math.max(trackingStartedAt, this.rateLimitRecoveryAt.get(job) ?? 0)
        this.assert(scope, epoch); parent.throwIfAborted()
        if (job.receiptId && job.recovery?.canQuery === false) {
          job.trackingStatus = 'STOPPED'; job.error = '服务端无法继续查询原请求，不会再次生成。'; break
        }
        if (++polls > (this.options.tracker?.maxAttempts ?? MEDIA_RECOVERY_DEFAULTS.maxAttempts) ||
          Date.now() - trackingStartedAt >= (this.options.tracker?.budgetMs ?? MEDIA_RECOVERY_DEFAULTS.budgetMs)) {
          job.trackingStatus = 'INTERRUPTED'; job.error = 'TRACKING_LIMIT'; break
        }
        if (job.submission === 'NOT_SENT') { job.trackingStatus = 'STOPPED'; job.error = '请求未提交，不会自动生成。'; break }
        if (!job.receiptId && !job.recoveryReceiptId && !job.profile.capabilities.recoverByRequestId) {
          job.trackingStatus = 'STOPPED'; job.error = '该通道不支持按原请求找回，不能自动恢复。'; break
        }
        const waitStartedAt = Date.now()
        pollWaitingUntil = Math.max(job.nextPollAt, job.queryRateLimit?.retryAt ?? 0)
        try { await waitForRetry(Math.max(0, pollWaitingUntil - waitStartedAt), parent) }
        finally {
          trackingStartedAt += Date.now() - waitStartedAt; pollWaitingUntil = undefined
          clearTimeout(roundTimer)
          roundTimer = setTimeout(expireRound, Math.max(1, roundBudget - (Date.now() - trackingStartedAt)))
          roundTimer.unref?.()
        }
        let stage: 'image-save' | 'image-query' = 'image-query'
        try {
          await locked(async () => {
            parent.throwIfAborted()
            job.lastQueriedAt = Date.now()
            await this.options.store.saveJob(scope, job)
          })
          const receipt = await this.network(scope, parent, signal => (job.receiptId ?? job.recoveryReceiptId)
            ? this.gateway().getReceipt(job.subscriptionId, (job.receiptId ?? job.recoveryReceiptId)!, signal)
            : this.gateway().findReceipt(job.subscriptionId, job.clientRequestId, signal), undefined, job)
          if (receipt === null) throw new AppError('NOT_FOUND')
          await locked(async () => {
            parent.throwIfAborted()
            this.acceptReceipt(job, receipt)
            advertisedInterval = Math.max(0, job.nextPollAt - Date.now())
            await this.options.store.saveJob(scope, job)
            stage = 'image-save'
            // Reconciliation must not retry failed downloads on its own cadence.
            if (job.saveStatus !== 'SAVE_FAILED') await this.save(scope, job, parent, options.repair === true)
          })
        } catch (error) {
          if (parent.aborted) throw parent.reason
          const stopped = await locked(async () => {
            job.diagnosticErrors = appendMediaDiagnosticError(job.diagnosticErrors, stage, error)
            if (!(error instanceof AppError && error.code === 'NOT_FOUND' && !job.receiptId && job.failure) &&
              !(stage === 'image-query' && job.saveStatus === 'SAVE_FAILED' && job.failure?.stage === 'image-save')) {
              if (job.failure?.stage === 'image-submit') job.submissionFailure ??= job.failure
              job.failure = mediaJobFailure(error, stage)
            }
            if (error instanceof AppError && (error.code === 'AUTH_REQUIRED' || error.code === 'PERMISSION_DENIED')) {
              job.trackingStatus = 'AUTH_REQUIRED'; job.error = '请恢复图片任务的读取授权。'; return true
            }
            if (stage === 'image-save' && job.saveStatus === 'SAVING') job.saveStatus = 'SAVE_FAILED'
            const now = Date.now()
            const backoff = mediaRecoveryDelay(job.attempts + 1, this.options.pollFloorMs ?? MEDIA_RECOVERY_DEFAULTS.floorMs, advertisedInterval, this.options.tracker?.maxDelayMs ?? MEDIA_RECOVERY_DEFAULTS.maxDelayMs)
            const rateLimit = stage === 'image-query' ? mediaRateLimit(error, now, backoff) : undefined
            if (!rateLimit?.automatic) job.attempts++
            if (rateLimit) job.queryRateLimit = rateLimit
            job.nextPollAt = now + backoff
            if (rateLimit?.automatic === false || job.attempts >= (this.options.maxAttempts ?? this.options.tracker?.maxAttempts ?? MEDIA_RECOVERY_DEFAULTS.maxAttempts)) {
              const transport = transportKind(error)
              job.trackingStatus = 'STOPPED'
              job.error = transport === 'timeout' ? 'NETWORK_TIMEOUT' : transport === 'network' ? 'NETWORK_ERROR'
                : rateLimit ? mediaJobFailure(error, stage).code : '查询重试已达上限，可继续跟踪原请求。'
              return true
            }
            await this.options.store.saveJob(scope, job)
            return false
          })
          if (stopped) break
        }
      }
      if (terminal.has(job.generationStatus) && !this.needsBillingQuery(job) && job.trackingStatus === 'ACTIVE') {
        job.trackingStatus = 'STOPPED'
      }
    } catch (error) {
      if (!parent.aborted) {
        const stage = job.saveStatus === 'SAVING' ? 'image-save' : 'image-query'
        job.diagnosticErrors = appendMediaDiagnosticError(job.diagnosticErrors, stage, error)
        job.failure ??= mediaJobFailure(error, stage)
      }
      const interrupted = epoch !== this.epoch && parent.reason !== explicitStop
      const authRequired = !interrupted && parent.reason !== explicitStop && error instanceof AppError && (error.code === 'AUTH_REQUIRED' || error.code === 'PERMISSION_DENIED')
      const roundExpired = round.aborted && !originalParent.aborted
      job.trackingStatus = authRequired ? 'AUTH_REQUIRED' : interrupted || roundExpired ? 'INTERRUPTED' : 'STOPPED'
      if (job.saveStatus === 'SAVING') job.saveStatus = 'SAVE_FAILED'
      job.error = roundExpired ? 'TRACKING_LIMIT' : authRequired ? '请恢复图片任务的读取授权。' : parent.aborted ? '本地跟踪已停止，上游任务可能仍在执行。' : '本地跟踪暂不可用，可恢复原请求。'
      if (!parent.aborted) log.warn('media tracking interrupted', { taskId: job.taskId, jobId: job.jobId, authChanged: error instanceof AppError && error.code === 'AUTH_REQUIRED' })
    } finally {
      clearTimeout(roundTimer)
      try { await locked(async () => { job.updatedAt = Date.now(); await this.options.store.saveJob(scope, job) }) }
      finally { notifyInitialSave() }
    }
  }
  private async job(taskId: string, jobId: string) {
    const epoch = this.epoch
    mediaId.parse(jobId)
    const { scope } = await this.task(taskId)
    const job = await this.options.store.getJob(scope, taskId, jobId)
    if (!job) throw new AppError('NOT_FOUND')
    this.assert(scope, epoch)
    return { scope, job }
  }
  private async getJobView(taskId: string, jobId: string): Promise<MediaJobView> {
    const { scope, job } = await this.job(taskId, jobId)
    return this.viewJob(job, await this.options.store.listAssets(scope, taskId))
  }
  resume(taskId: string, jobId: string, repair = false, automatic = false): Promise<void> {
    return this.resumeTracking(taskId, jobId, { repair, automatic })
  }
  private async resumeTracking(taskId: string, jobId: string, options: {
    repair?: boolean; automatic?: boolean; fromRecoveryQueue?: boolean
  }): Promise<void> {
    const { repair = false, automatic = false, fromRecoveryQueue = false } = options
    mediaId.parse(taskId); mediaId.parse(jobId)
    const epoch = this.epoch, scope = this.scope(), key = this.key(scope, jobId)
    const taskKey = this.key(scope, taskId), stopVersion = this.taskStops.get(taskKey) ?? 0
    if (this.activities.has(key)) return
    if (this.activities.size >= 4) throw new AppError('RATE_LIMITED')
    const controller = new AbortController()
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    this.activities.set(key, { taskId, controller, promise: pending })
    let trackingStarted = false
    try {
      const job = await this.jobWrites.run(key, async () => {
        const { job } = await this.job(taskId, jobId)
        if (fromRecoveryQueue && !hasPendingTracking(job)) return
        if (missingImageTargetFailure(job)) return
        if (mediaSubmissionRejected(job.submissionFailure) && !this.needsBillingQuery(job)) return
        if (controller.signal.aborted || stopVersion !== (this.taskStops.get(taskKey) ?? 0)) {
          job.trackingStatus = epoch !== this.epoch && controller.signal.reason !== explicitStop ? 'INTERRUPTED' : 'STOPPED'
          job.updatedAt = Date.now()
          await this.options.store.saveJob(scope, job)
          return
        }
        this.assert(scope, epoch)
        if (!automatic) {
          const gate = repair ? job.downloadRateLimit : job.queryRateLimit
          if (gate && gate.retryAt > Date.now()) throw mediaCooldownError(gate.retryAt)
        }
        job.trackingStatus = 'ACTIVE'; job.attempts = 0; job.nextPollAt = Math.max(job.nextPollAt, job.rateLimitRetryAt ?? 0, Date.now())
        await this.options.store.saveJob(scope, job)
        this.activities.get(key)!.job = job
        return job
      })
      if (!job) return
      let saved: (() => void) | undefined
      const initialSave = repair || !automatic && terminal.has(job.generationStatus) && job.saveStatus !== 'SAVED'
        ? new Promise<void>(resolve => { saved = resolve }) : undefined
      const promise = this.track(scope, job, controller.signal, epoch, { repair, manualDownload: repair && !automatic,
        manualQuery: !repair && !automatic, onInitialSave: saved }).finally(finish)
      this.activities.set(key, { taskId, controller, promise, job })
      trackingStarted = true
      void promise.finally(() => this.releaseActivity(key, controller)).catch(() => undefined)
      await initialSave
    } catch (error) {
      if (controller.signal.aborted) {
        // Settle only the captured owner's local record, even after its session has ended.
        const job = await this.options.store.getJob(scope, taskId, jobId)
        if (job) {
          job.trackingStatus = controller.signal.reason === explicitStop ? 'STOPPED' : 'INTERRUPTED'
          job.updatedAt = Date.now()
          await this.options.store.saveJob(scope, job)
        }
      }
      throw error
    } finally {
      if (!trackingStarted) { this.releaseActivity(key, controller); finish() }
    }
  }
  async retrySave(taskId: string, jobId: string, automatic = false, parent?: AbortSignal): Promise<void> {
    const { scope, job } = await this.job(taskId, jobId)
    const key = this.key(scope, jobId), activity = this.activities.get(key)
    const epoch = this.epoch
    parent?.throwIfAborted()
    if (!activity?.job) { await this.resume(taskId, jobId, true, automatic); return }
    const current = activity.job
    const signal = parent ? AbortSignal.any([activity.controller.signal, parent]) : activity.controller.signal
    await this.jobWrites.run(key, async () => {
      this.assert(scope, epoch); signal.throwIfAborted()
      if (current.taskId !== job.taskId || !['SUCCEEDED', 'PARTIAL_SUCCEEDED'].includes(current.generationStatus)) return
      if (!automatic && current.downloadRateLimit && current.downloadRateLimit.retryAt > Date.now()) throw mediaCooldownError(current.downloadRateLimit.retryAt)
      try { await this.save(scope, current, signal, true, automatic) } catch (error) {
        if (current.saveStatus === 'SAVING') {
          current.saveStatus = 'SAVE_FAILED'
          await this.options.store.saveJob(scope, current)
        }
        throw error
      }
    })
  }
  async redo(taskId: string, jobId: string): Promise<MediaJobView> {
    const { job } = await this.job(taskId, jobId)
    if (missingImageTargetFailure(job)) throw new AppError('INVALID_ARGUMENT', { message: IMAGE_MISSING_TARGET_MESSAGE })
    if (!terminal.has(job.generationStatus)) throw new AppError('INVALID_STATE', {
      feedback: { reason: imageSubmissionUnconfirmed(job) ? 'image-redo-unconfirmed' : 'image-redo-running' },
    })
    if (job.clientActions?.canStartNewRequest === false) throw new AppError('INVALID_STATE', { feedback: { reason: 'image-redo-unavailable' } })
    return this.generateTaskMedia(taskId, job.input)
  }
  async cancel(taskId: string, jobId: string, cancelUpstream: boolean, binding?: { toolPolicy?: TaskToolPolicy; requestApproval: Approval }, signal?: AbortSignal): Promise<void> {
    const epoch = this.epoch, parent = signal ?? new AbortController().signal
    parent.throwIfAborted()
    const { scope, job: initial } = await this.job(taskId, jobId), key = this.key(scope, jobId)
    const check = () => { this.assert(scope, epoch); parent.throwIfAborted() }
    check()
    if (cancelUpstream) {
      if (!(await this.task(taskId)).subscriptionId) throw new AppError('PERMISSION_DENIED')
      if (!initial.receiptId || !initial.profile.capabilities.cancel || initial.recovery?.canCancel === false || terminal.has(initial.generationStatus)) throw new AppError('INVALID_STATE', { details: { reason: 'media-cancel-unavailable' } })
      const policy = binding ? binding.toolPolicy : await this.options.policy?.(taskId)
      check()
      if (policy && (policy.preset === 'read-only' || (policy.preset !== 'full-local' && !policy.allowedTools.includes('media_cancel_job')))) throw new AppError('PERMISSION_DENIED')
      if (!(policy?.preset === 'full-local' && policy.approvalMode === 'auto-approve')) {
        const approved = await this.network(scope, parent, () => (binding?.requestApproval ?? this.options.requestApproval)({
          taskId, runId: initial.runId, subscriptionId: initial.subscriptionId, toolName: 'media_cancel_job',
          input: { jobId, cancelUpstream: true, billing: '取消不代表退款，上游可能已产生费用。' },
        }))
        check()
        if (!approved) throw new AppError('PERMISSION_DENIED', { details: { reason: 'media-cancel-denied' } })
      }
    }
    const activity = this.activities.get(key), download = this.deferredDownloads.get(key)
    this.jobStops.set(key, (this.jobStops.get(key) ?? 0) + 1)
    this.recoveryQueue.delete(key)
    activity?.controller.abort(explicitStop)
    download?.controller.abort(explicitStop)
    let settlementError: unknown
    try { await activity?.promise } catch (error) { settlementError = error }
    await download?.promise
    check()
    const { job } = await this.job(taskId, jobId)
    check()
    if (cancelUpstream) {
      if (!job.receiptId || !job.profile.capabilities.cancel || job.recovery?.canCancel === false || terminal.has(job.generationStatus)) throw new AppError('INVALID_STATE', { details: { reason: 'media-cancel-unavailable' } })
      this.acceptReceipt(job, await this.network(scope, parent, signal => this.gateway().cancel(job.subscriptionId, job.receiptId!, signal)))
    }
    check()
    job.trackingStatus = 'STOPPED'; job.downloadAutoResumeStopped = true; job.updatedAt = Date.now()
    await this.options.store.saveJob(scope, job)
    check()
    if (settlementError) throw settlementError
  }
  async waitForRun(taskId: string, runId: string, options: { recoverOriginal?: boolean; allowIncomplete?: boolean; continueRecovery?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    const { scope } = await this.task(taskId)
    const stopKey = this.key(scope, taskId), stopVersion = this.taskStops.get(stopKey) ?? 0, epoch = this.epoch
    const recoveries = new Map<string, number>()
    const isDelivered = (job: LocalMediaJob): boolean =>
      (job.generationStatus === 'SUCCEEDED' || job.generationStatus === 'PARTIAL_SUCCEEDED') && job.saveStatus === 'SAVED'
    for (;;) {
      options.signal?.throwIfAborted()
      this.assert(scope, epoch)
      if ((this.taskStops.get(stopKey) ?? 0) !== stopVersion) throw new Error('Media run stopped.')
      const recoveredIds = this.runRecoveries.get(this.key(scope, taskId) + ':' + runId) ?? []
      const recoveredSet = new Set(recoveredIds)
      const jobs = (await this.options.store.listJobs(scope, taskId)).filter(job => job.runId === runId || recoveredSet.has(job.jobId))
      // Runs without image work are valid (for example, video-only runs).
      if (jobs.length === 0) return
      const pending = []
      for (const job of jobs) {
        let saved = isDelivered(job)
        if (saved && options.recoverOriginal) for (const output of job.outputs) {
          if (!await this.outputSaved(scope, job, output.outputId)) { saved = false; break }
        }
        if (!saved) pending.push(job.saveStatus === 'SAVED' ? { ...job, saveStatus: 'MISSING' as const } : job)
      }
      if (!pending.length) return
      if (!options.allowIncomplete && pending.some(missingImageTargetFailure)) {
        throw new ArrangementMediaRecoveryError('image-missing-target', new Error('Upstream rejected the image submission because it found no image target.'))
      }
      if (!options.allowIncomplete && pending.some(job => mediaSubmissionRejected(job.submissionFailure) ||
        job.receiptVersion === 2 && job.execution && ['not_submitted', 'rejected', 'failed', 'protocol_error'].includes(job.execution.submissionStatus))) {
        throw new ArrangementMediaRecoveryError('submission-rejected', new Error('The original media submission has ended; inspect its recorded rejection.'))
      }
      if (!options.allowIncomplete && pending.some(job => ['FAILED', 'CANCELLED', 'RESULT_EXPIRED'].includes(job.generationStatus))) {
        if (options.recoverOriginal) {
          const phase = pending.some(job => job.generationStatus === 'RESULT_EXPIRED') ? 'expired' : 'generation'
          throw new ArrangementMediaRecoveryError(phase, new Error('Original image generation did not deliver an available result.'))
        }
        throw new AppError('INVALID_STATE', { message: '图片尚未完整交付，请查看图片任务状态。' })
      }
      const failedSave = pending.find(job => job.saveStatus === 'SAVE_FAILED' || job.saveStatus === 'MISSING')
      const activity = pending.filter(job => job.saveStatus !== 'SAVE_FAILED' && job.saveStatus !== 'MISSING' &&
        !['FAILED', 'CANCELLED', 'RESULT_EXPIRED'].includes(job.generationStatus)).map(job => this.activities.get(this.key(scope, job.jobId))?.promise).find(Boolean)
      if (failedSave && !options.allowIncomplete) {
        if (!options.recoverOriginal) throw new AppError('INVALID_STATE', { message: '图片尚未完整交付，请查看图片任务状态。' })
        if (failedSave.trackingStatus === 'AUTH_REQUIRED') throw new AppError('AUTH_REQUIRED')
        if (this.downloadDeadline(failedSave) !== undefined) {
          options.signal?.throwIfAborted()
          this.assert(scope, epoch)
          if ((this.taskStops.get(stopKey) ?? 0) !== stopVersion) throw new Error('Media run stopped.')
          this.scheduleDownload(scope, failedSave)
          await delay(100, undefined, { signal: options.signal })
          continue
        }
        if (activity || mediaRetryDeferred(failedSave.downloadRateLimit, Date.now(), true)) {
          throw new ArrangementMediaRecoveryError('download', new Error('Original image output could not be saved.'))
        }
      }
      if (activity) {
        // A tracker owns provider polling. Waiting here only blocks until generation
        // and local materialization are ready; billing reconciliation may continue.
        await Promise.race([activity, delay(100, undefined, { signal: options.signal })])
        continue
      }
      if (options.allowIncomplete) return
      if (options.recoverOriginal) {
        const denied = pending.find(job => job.trackingStatus === 'AUTH_REQUIRED')
        if (denied) throw new AppError(denied.failure?.code === 'PERMISSION_DENIED' ? 'PERMISSION_DENIED' : 'AUTH_REQUIRED')
        if (options.continueRecovery) {
          const recoverableCodes = new Set(['NETWORK_ERROR', 'NETWORK_TIMEOUT', 'RATE_LIMITED', 'SERVICE_UNAVAILABLE', 'TRACKING_LIMIT'])
          const retry = pending.find(job => {
            const generating = ['SUBMITTING', 'QUEUED', 'RUNNING', 'SUBMISSION_UNKNOWN'].includes(job.generationStatus)
            const deliveryPending = job.receiptVersion === 2 && job.clientActions?.shouldPoll && job.clientActions.pollPurpose === 'delivery'
            const transientSave = ['SAVE_FAILED', 'MISSING'].includes(job.saveStatus) &&
              !!job.failure && recoverableCodes.has(job.failure.code)
            const canPoll = job.recovery?.canQuery !== false && (!!job.receiptId || job.profile.capabilities.recoverByRequestId)
            const canDownload = transientSave && !!job.receiptId && job.recovery?.canDownload !== false &&
              job.outputs.some(output => output.expiresAt === null || output.expiresAt > Date.now())
            return job.submission !== 'NOT_SENT' && (job.trackingStatus !== 'STOPPED' || canDownload && this.publicJobError(job.error) !== 'TRACKING_STOPPED') &&
              ((generating || deliveryPending) && canPoll || canDownload)
          })
          if (retry) {
            const key = this.key(scope, retry.jobId), jobStop = this.jobStops.get(key)
            const attempt = (recoveries.get(retry.jobId) ?? 0) + 1
            recoveries.set(retry.jobId, attempt)
            const hint = Math.max(0, retry.nextPollAt - Date.now())
            await delay(mediaRecoveryDelay(attempt, this.options.pollFloorMs ?? MEDIA_RECOVERY_DEFAULTS.floorMs, hint,
              this.options.tracker?.maxDelayMs ?? MEDIA_RECOVERY_DEFAULTS.maxDelayMs), undefined, { signal: options.signal })
            this.assert(scope, epoch)
            if ((this.taskStops.get(stopKey) ?? 0) !== stopVersion) throw new Error('Media run stopped.')
            if (this.jobStops.get(key) !== jobStop) throw new ArrangementMediaRecoveryError('query', new Error('Original image recovery was stopped.'))
            await this.resume(taskId, retry.jobId, ['SAVE_FAILED', 'MISSING'].includes(retry.saveStatus))
            continue
          }
        }
        if (pending.some(job => job.generationStatus === 'SUBMISSION_UNKNOWN')) {
          throw new ArrangementMediaRecoveryError('submission', new Error('Original image submission is unconfirmed.'))
        }
        if (pending.some(job => !['SUCCEEDED', 'PARTIAL_SUCCEEDED'].includes(job.generationStatus))) {
          throw new ArrangementMediaRecoveryError('query', new Error('Original image tracking ended before a generation result was confirmed.'))
        }
        const recoverable = pending.find(job => (recoveries.get(job.jobId) ?? 0) < 3 && job.receiptId &&
          !job.downloadAutoResumeStopped && job.recovery?.canDownload !== false && !mediaRetryDeferred(job.downloadRateLimit, Date.now(), true) &&
          job.outputs.some(output => output.expiresAt === null || output.expiresAt > Date.now()))
        if (recoverable) {
          recoveries.set(recoverable.jobId, (recoveries.get(recoverable.jobId) ?? 0) + 1)
          await delay(100 * 2 ** ((recoveries.get(recoverable.jobId) ?? 1) - 1), undefined, { signal: options.signal })
          this.assert(scope, epoch)
          if ((this.taskStops.get(stopKey) ?? 0) !== stopVersion) throw new Error('Media run stopped.')
          await this.retrySave(taskId, recoverable.jobId, true, options.signal)
          continue
        }
        throw new ArrangementMediaRecoveryError('download', new Error('Original image output unavailable or automatic saving exhausted.'))
      }
      if (pending.some(job => job.saveStatus === 'SAVE_FAILED')) {
        throw new AppError('INVALID_STATE', { message: '图片尚未完整交付，请查看图片任务状态。' })
      }
      throw new AppError('INVALID_STATE', { message: '图片任务未在本地跟踪，请恢复原请求。' })
    }
  }
  async stopTask(taskId: string, options: { preserveDeferredDownloads?: boolean } = {}): Promise<void> {
    mediaId.parse(taskId)
    const scope = this.options.scope.currentScope()
    if (scope) {
      const key = this.key(scope, taskId)
      this.taskStops.set(key, (this.taskStops.get(key) ?? 0) + 1)
    }
    const queued: string[] = []
    for (const key of this.runRecoveries.keys()) if (key.startsWith(`${scope ? this.key(scope, taskId) : ''}:`)) this.runRecoveries.delete(key)
    for (const [key, job] of this.recoveryQueue) if (job.taskId === taskId) { this.recoveryQueue.delete(key); queued.push(job.jobId) }
    const matches = [...this.activities.values()].filter(activity => activity.taskId === taskId)
    const downloads = [...this.deferredDownloads.values()].filter(activity => activity.taskId === taskId)
    for (const activity of matches) activity.controller.abort(explicitStop)
    for (const download of downloads) download.controller.abort(explicitStop)
    await Promise.allSettled([...matches, ...downloads].map(activity => activity.promise))
    // An accepted local stop remains valid for this captured owner during logout.
    if (scope && (!options.preserveDeferredDownloads || queued.length)) {
      const queuedIds = new Set(queued)
      const jobs = await this.options.store.listJobs(scope, taskId)
      for (const { jobId, downloadRateLimit, downloadAutoResumeStopped } of jobs) {
        if (!queuedIds.has(jobId) && (options.preserveDeferredDownloads || !downloadRateLimit || downloadAutoResumeStopped)) continue
        await this.jobWrites.run(this.key(scope, jobId), async () => {
          const job = this.activities.get(this.key(scope, jobId))?.job ?? await this.options.store.getJob(scope, taskId, jobId)
          if (!job) return
          if (!options.preserveDeferredDownloads && job.downloadRateLimit) job.downloadAutoResumeStopped = true
          if (queuedIds.has(jobId) && hasPendingTracking(job)) job.trackingStatus = 'STOPPED'
          job.updatedAt = Date.now()
          await this.options.store.saveJob(scope, job)
        })
      }
    }
  }
  async stopAll(): Promise<void> {
    this.epoch++; this.caps.clear(); this.capabilityLoads.clear(); this.selectedReferences.clear(); this.taskStops.clear(); this.jobStops.clear(); this.runRecoveries.clear()
    this.recoveryQueue.clear()
    this.sessionController.abort()
    this.sessionController = new AbortController()
    const activities = [...this.activities.values(), ...this.deferredDownloads.values()]
    for (const activity of activities) activity.controller.abort()
    await Promise.allSettled(activities.map(activity => activity.promise))
  }
  async resumePending(): Promise<void> {
    if (!this.options.gateway) return
    const scope = this.scope(), epoch = this.epoch
    const stops = new Map(this.taskStops)
    const jobStops = new Map(this.jobStops)
    for (const job of await this.options.store.listJobs(scope)) {
      this.assert(scope, epoch)
      const key = this.key(scope, job.jobId)
      const taskKey = this.key(scope, job.taskId)
      if (jobStops.get(key) !== this.jobStops.get(key)) continue
      if (stops.get(taskKey) !== this.taskStops.get(taskKey)) {
        await this.jobWrites.run(key, async () => {
          const current = this.activities.get(key)?.job ?? await this.options.store.getJob(scope, job.taskId, job.jobId)
          this.assert(scope, epoch)
          if (current && hasPendingTracking(current)) {
            current.trackingStatus = 'STOPPED'; current.updatedAt = Date.now(); await this.options.store.saveJob(scope, current)
          }
        })
        continue
      }
      this.scheduleDownload(scope, job)
      if (hasPendingTracking(job) && !missingImageTargetFailure(job) && !this.activities.has(key)) this.recoveryQueue.set(key, { taskId: job.taskId, jobId: job.jobId })
    }
    await this.drainRecoveryQueue()
  }
  private releaseActivity(key: string, controller: AbortController): void {
    if (this.activities.get(key)?.controller !== controller) return
    this.activities.delete(key)
    void this.drainRecoveryQueue()
  }
  private async drainRecoveryQueue(): Promise<void> {
    if (this.recoveryDraining || !this.recoveryQueue.size) return
    this.recoveryDraining = true
    const epoch = this.epoch
    try {
      while (epoch === this.epoch && this.recoveryQueue.size && this.activities.size < 4) {
        const [key, job] = this.recoveryQueue.entries().next().value!
        this.recoveryQueue.delete(key)
        try { await this.resumeTracking(job.taskId, job.jobId, { automatic: true, fromRecoveryQueue: true }) } catch (error) {
          if (epoch !== this.epoch) return
          if (error instanceof AppError && error.code === 'RATE_LIMITED') { this.recoveryQueue.set(key, job); break }
          log.warn('media recovery unavailable', { taskId: job.taskId, jobId: job.jobId, errorType: error instanceof Error ? error.name : 'unknown' })
        }
      }
    } finally {
      this.recoveryDraining = false
      if (epoch !== this.epoch && this.recoveryQueue.size) void this.drainRecoveryQueue()
    }
  }
  async archiveIfMedia(taskId: string): Promise<boolean> {
    mediaId.parse(taskId)
    const scope = this.scope(), epoch = this.epoch
    if (!await this.options.getTask(taskId)) throw new AppError('NOT_FOUND')
    this.assert(scope, epoch)
    const [jobs, assets] = await Promise.all([this.options.store.listJobs(scope, taskId), this.options.store.listAssets(scope, taskId)])
    this.assert(scope, epoch)
    if (!jobs.length && !assets.length) return false
    await this.options.store.archive(scope, taskId)
    this.assert(scope, epoch)
    return true
  }
  async isArchived(taskId: string): Promise<boolean> {
    return this.options.store.isArchived(this.scope(), taskId)
  }
}
