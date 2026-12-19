import { afterEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { deflateSync, inflateSync } from 'node:zlib'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { MediaGenerationInput } from '../../src/shared/media'
import type { ToolAuthorizationRequest } from '../../src/shared/types'
import { MOCK_MEDIA_CAPABILITIES, MOCK_MEDIA_PNG, MOCK_MEDIA_PNG_SHA256, MockMediaGateway } from '../data/mock-media-gateway'
import { MediaStore } from '../data/media-store'
import { SepRealMediaGateway } from '../data/sep-real-media-gateway'
import { inspectMediaImage } from '../data/media-image'
import type { TaskOwnerScope } from '../data/scope-path'
import { ScopePath } from '../data/scope-path'
import { mediaJobActions } from '../../src/shared/media-view'
import { mediaIssueMessage } from '../../src/shared/media-feedback'
import { IMAGE_MISSING_TARGET_MESSAGE } from '../../src/shared/media-failure'
import type { LocalMediaAsset, LocalMediaJob } from '../domain/media'
import { AppError } from '../errors/app-error'
import { config } from '../common/config'
import { realMediaSemanticHash } from '../common/platform/real-media-semantics'
import type { EmployeeRuntimeConfig, TaskToolPolicy } from '../runtime/run-types'
import { MediaService, type MediaServiceOptions } from './media-service'
import { EmployeeAuthorizer } from './employee-authorizer'
import { EmployeeDirectory } from './employee-directory'
import { PiCodingAgentAdapter } from '../pi/sdk/pi-coding-agent-adapter'
import { PiTaskWorker } from '../pi/sdk/pi-task-worker'
import { runtimeFeedback } from '../errors/runtime-feedback'

const owner = { memberId: 'member-a', enterpriseId: 'enterprise-a' }

for (const status of [400, 401, 403, 409, 422, 429, 500, 502, 503]) it(`recovers a stored image HTTP ${status} through GET without replaying its POST`, async context => {
  const f = await fixture({ tracker: { budgetMs: 1000 } }, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
  const submit = f.gateway.submit.bind(f.gateway), get = f.gateway.getReceipt.bind(f.gateway)
  let posts = 0, queries = 0, notBefore = 0
  context.mock.method(f.gateway, 'submit', async (...args: Parameters<typeof submit>) => {
    assert.equal(++posts, 1, 'A stored request must only recover through GET')
    const receipt = await submit(...args)
    notBefore = Date.now() + (status === 429 ? 1100 : 0)
    throw new AppError('SERVICE_UNAVAILABLE', { diagnostic: { httpStatus: status, source: 'upstream',
      sepReceiptId: receipt.receiptId, clientRequestId: receipt.clientRequestId,
      headers: { 'x-sep-receipt-id': receipt.receiptId, 'x-sep-client-request-id': receipt.clientRequestId,
        ...(status === 429 ? { 'retry-after': '1.1' } : {}) }, body: { error: { message: 'Original failure' } } } })
  })
  context.mock.method(f.gateway, 'findReceipt', async () => assert.fail('Use the correlated SEP receipt ID'))
  context.mock.method(f.gateway, 'getReceipt', async (...args: Parameters<typeof get>) => {
    queries++
    assert.ok(Date.now() >= notBefore, 'Recovery must honor the current Retry-After')
    return get(...args)
  })
  const created = await f.service.generateTaskMedia('task-a', input())
  await waitUntil(async () => (await f.store.getJob(owner, 'task-a', created.jobId))?.saveStatus === 'SAVED', 4000)
  const saved = (await f.store.getJob(owner, 'task-a', created.jobId))!
  assert.equal(saved.generationStatus, 'SUCCEEDED')
  assert.equal(saved.rateLimitRetryAt, undefined)
  assert.equal(posts, 1)
  assert.equal(queries, 1)
})

it('clears recovered image operation errors while retaining the true generation failure', async context => {
  const f = await fixture()
  const submit = f.gateway.submit.bind(f.gateway)
  const taskError = { message: 'Original generation failed' }
  const operationError = { status: 429, headers: { 'retry-after': '600' }, body: { error: { message: 'Old query limit' } } }
  let original: Awaited<ReturnType<typeof submit>>
  const receipt = (recovered: boolean) => ({ ...original, status: 'FAILED', outputs: [], receiptVersion: 2,
    fileStatus: 'unavailable', billingStatus: recovered ? 'RELEASED' : 'RECONCILING', pollAfterMs: recovered ? null : 1,
    execution: { requestId: 'original-upstream', taskId: 'original-task', submissionStatus: 'accepted', generationStatus: 'failed',
      isFinal: true, observedAt: 1, statusSource: 'upstream', operation: 'query', taskError,
      billing: { status: 'not_charged', actualCostUsd: '0' }, ...(recovered ? {} : { operationError }) },
    clientActions: { submissionFinished: true, generationFinished: true, shouldPoll: !recovered,
      pollPurpose: recovered ? 'none' : 'billing', canStartNewRequest: true, canRetryDownload: false },
    recovery: { canQuery: true, canDownload: false, canCancel: false },
    ...(recovered ? {} : { upstreamError: operationError, billingError: { status: 503, body: 'Old billing error' } }) })
  context.mock.method(f.gateway, 'submit', async (...args: Parameters<typeof submit>) => {
    original = await submit(...args)
    return receipt(false)
  })
  context.mock.method(f.gateway, 'getReceipt', async () => receipt(true))
  const created = await f.service.generateTaskMedia('task-a', input())
  assert.equal(created.rateLimitRetryAt, undefined)
  await waitUntil(async () => (await f.store.getJob(owner, 'task-a', created.jobId))?.trackingStatus === 'STOPPED')
  const saved = (await f.store.getJob(owner, 'task-a', created.jobId))!
  assert.equal(saved.generationStatus, 'FAILED')
  assert.equal(saved.upstreamError, undefined)
  assert.equal(saved.execution?.operationError, undefined)
  assert.equal(saved.billingError, undefined)
  assert.deepEqual(saved.execution?.taskError, taskError)
})

it('waits through HTTP 429 on image submit and download without failed states or new identities', async context => {
  const f = await fixture({ tracker: { budgetMs: 1000 } }, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
  const submit = f.gateway.submit.bind(f.gateway), content = f.gateway.content.bind(f.gateway)
  const identities: string[] = []
  let downloads = 0
  context.mock.method(f.gateway, 'submit', async (...args: Parameters<typeof submit>) => {
    identities.push(args[1].clientRequestId)
    if (identities.length <= 2) throw new AppError('RATE_LIMITED', { diagnostic: { httpStatus: 429, headers: { 'retry-after': '1.1' } } })
    return submit(...args)
  })
  context.mock.method(f.gateway, 'content', async (...args: Parameters<typeof content>) => {
    if (++downloads <= 2) throw new AppError('RATE_LIMITED', { diagnostic: { httpStatus: 429, body: { retryAfterSeconds: 1.1 } } })
    return content(...args)
  })
  const execution = f.service.generateTaskMedia('task-a', input())
  let job: LocalMediaJob | undefined
  await waitUntil(async () => { job = (await f.store.listJobs(owner, 'task-a'))[0]; return job?.rateLimitRetryAt !== undefined })
  assert.equal(job?.generationStatus, 'SUBMITTING')
  assert.notEqual(job?.saveStatus, 'SAVE_FAILED')
  const created = await execution
  await f.service.waitForRun('task-a', created.runId, { recoverOriginal: true, continueRecovery: true })
  assert.equal(new Set(identities).size, 1)
  assert.equal(identities.length, 3)
  assert.equal(downloads, 3)
  const saved = await f.store.getJob(owner, 'task-a', created.jobId)
  assert.equal(saved?.saveStatus, 'SAVED')
  assert.equal(saved?.rateLimitRetryAt, undefined)
  assert.equal(f.gateway.calls.quote.length, 1)
})

for (const status of [400, 401, 403, 409, 422, 500, 502, 503]) it(`ends a proven image HTTP ${status} rejection without querying or blocking replay`, async context => {
  const f = await fixture()
  f.employee.media = { ...MOCK_MEDIA_CAPABILITIES, profiles: MOCK_MEDIA_CAPABILITIES.profiles.map(profile => ({ ...profile,
    allowedSizes: ['1024x1024'], allowedQualities: ['medium'] })) }
  const real = new SepRealMediaGateway({ baseUrl: 'https://sep.invalid/api', token: async () => 'test-token',
    fetch: async () => new Response(JSON.stringify({ error: { code: 'INVALID_PARAMETER', source: 'platform', requestId: 'sep-reject',
      message: 'Original rejection', submissionState: 'not_submitted', billingState: 'not_reserved' } }),
    { status, headers: { 'Content-Type': 'application/json' } }) })
  context.mock.method(f.gateway, 'submit', real.submit.bind(real))
  context.mock.method(f.gateway, 'findReceipt', async () => assert.fail('A proven pre-reserve rejection needs no recovery'))
  const created = await f.service.generateTaskMedia('task-a', input({ parameters: { aspectRatio: '1:1', size: '1024x1024', count: 1, quality: 'medium' } }))
  assert.equal(created.generationStatus, 'FAILED', JSON.stringify(created.failure))
  assert.equal(created.trackingStatus, 'STOPPED')
  assert.equal(created.billingStatus, 'NOT_RESERVED')
  assert.equal(created.failure?.httpStatus, status)
  const stored = await new MediaStore(f.root).getJob(owner, 'task-a', created.jobId)
  assert.equal(stored?.submissionFailure?.submissionState, 'not_submitted')
  assert.match(mediaIssueMessage(created, 'image')!, /未提交.*生成参数无效/)
  assert.doesNotMatch(mediaIssueMessage(created, 'image')!, /Original rejection|HTTP|sep-reject/)
  await assert.rejects(f.service.waitForRun('task-a', created.runId, { recoverOriginal: true, continueRecovery: true }), error => {
    assert.equal(runtimeFeedback(error).code, 'MEDIA_SUBMISSION_REJECTED'); return true
  })
  await f.service.resume('task-a', created.jobId)
  assert.equal((await f.store.getJob(owner, 'task-a', created.jobId))?.generationStatus, 'FAILED')
})

it('ends image protocol errors while allowing independent billing reconciliation', async context => {
  const f = await fixture()
  const submit = f.gateway.submit.bind(f.gateway)
  context.mock.method(f.gateway, 'submit', async (...args: Parameters<typeof submit>) => ({ ...await submit(...args),
    receiptVersion: 2, status: 'FAILED', billingStatus: 'RECONCILING', fileStatus: 'unavailable', outputs: [],
    execution: { requestId: 'original', taskId: 'diagnostic-task', submissionStatus: 'protocol_error', generationStatus: null,
      isFinal: null, observedAt: null, statusSource: null, operation: 'query', submissionError: { message: 'Model mismatch' },
      submissionHttpStatus: 502, billing: { status: 'unknown', actualCostUsd: null } },
    clientActions: { submissionFinished: true, generationFinished: true, shouldPoll: true,
      pollPurpose: 'billing', canStartNewRequest: true, canRetryDownload: false },
    recovery: { canQuery: true, canDownload: false, canCancel: false }, pollAfterMs: 15_000 }))
  const created = await f.service.generateTaskMedia('task-a', input())
  assert.equal(created.generationStatus, 'FAILED')
  assert.equal(created.clientActions?.canStartNewRequest, true)
  await assert.rejects(f.service.waitForRun('task-a', created.runId, { recoverOriginal: true, continueRecovery: true }), error => {
    assert.equal(runtimeFeedback(error).code, 'MEDIA_SUBMISSION_REJECTED'); return true
  })
})

it('preserves a proven image rejection through unknown billing recovery responses', async context => {
  const f = await fixture({ tracker: { maxAttempts: 1 } })
  const submit = f.gateway.submit.bind(f.gateway)
  context.mock.method(f.gateway, 'submit', async () => { throw new AppError('SERVICE_UNAVAILABLE', { details: {
    stage: 'image-submit', submissionState: 'not_submitted', billingState: 'unknown', submissionConfirmedNotSent: true } }) })
  context.mock.method(f.gateway, 'findReceipt', async (subscriptionId: string, clientRequestId: string, signal: AbortSignal) => {
    const saved = (await f.store.listJobs(owner))[0]!
    return { ...await submit(subscriptionId, saved.request, signal), clientRequestId, status: 'SUBMISSION_UNKNOWN' }
  })
  const created = await f.service.generateTaskMedia('task-a', input())
  await waitUntil(async () => (await f.store.getJob(owner, 'task-a', created.jobId))?.trackingStatus !== 'ACTIVE')
  const stored = (await f.store.getJob(owner, 'task-a', created.jobId))!
  assert.equal(stored.generationStatus, 'FAILED')
  assert.equal(stored.submissionFailure?.submissionState, 'not_submitted')
  assert.equal(stored.billingStatus, 'UNKNOWN')
})

it('continues original image polling across bounded rounds in a conversation without submitting again', { timeout: 5000 }, async () => {
  const f = await fixture({ tracker: { maxAttempts: 1, budgetMs: 1000 } })
  const created = await f.service.generateTaskMedia('task-a', input())
  await f.service.waitForRun('task-a', created.runId, { recoverOriginal: true, continueRecovery: true })
  const stored = await f.store.getJob(owner, 'task-a', created.jobId)
  assert.equal(stored?.saveStatus, 'SAVED')
  assert.equal(f.gateway.calls.submit.length, 1)
  assert.equal(f.gateway.calls.quote.length, 1)
})

it('keeps finding a lost image submission beyond eight failed lookups within the shared round budget', { timeout: 5000 }, async context => {
  const gateway = new MockMediaGateway({ initialStatus: 'SUCCEEDED' })
  const f = await fixture({ maxAttempts: undefined, tracker: { maxDelayMs: 1 } }, gateway)
  const submit = gateway.submit.bind(gateway), find = gateway.findReceipt.bind(gateway)
  let lookups = 0
  context.mock.method(gateway, 'submit', async (...args: Parameters<typeof submit>) => { await submit(...args); throw new Error('Lost response') })
  context.mock.method(gateway, 'findReceipt', async (...args: Parameters<typeof find>) => ++lookups <= 10 ? null : find(...args))
  const created = await f.service.generateTaskMedia('task-a', input())
  await waitUntil(async () => (await f.store.getJob(owner, 'task-a', created.jobId))?.trackingStatus !== 'ACTIVE')
  const stored = await f.store.getJob(owner, 'task-a', created.jobId)
  assert.equal(lookups, 11)
  assert.equal(stored?.saveStatus, 'SAVED')
  assert.equal(gateway.calls.submit.length, 1)
})

it('pauses an image recovery round at its query cap without declaring generation failed', async context => {
  const f = await fixture({ tracker: { maxAttempts: 2, budgetMs: 1000 } })
  const job = await pendingJob(f)
  const get = f.gateway.getReceipt.bind(f.gateway)
  let polls = 0
  context.mock.method(f.gateway, 'getReceipt', async (...args: Parameters<typeof get>) => {
    polls++
    const receipt = await get(...args)
    return { ...receipt, status: 'RUNNING', outputs: [], pollAfterMs: 1 }
  })
  await f.service.resume('task-a', job.jobId)
  await waitUntil(async () => (await f.store.getJob(owner, 'task-a', job.jobId))?.trackingStatus !== 'ACTIVE')
  const view = (await f.service.getTaskMedia('task-a')).jobs[0]!
  assert.equal(polls, 2)
  assert.equal(view.generationStatus, 'RUNNING')
  assert.equal(view.trackingStatus, 'INTERRUPTED')
  assert.equal(view.error, 'TRACKING_LIMIT')
})

it('aborts an in-flight original image lookup at the round deadline while preserving its request', async context => {
  const f = await fixture({ tracker: { budgetMs: 200 } })
  const job = await pendingJob(f)
  let aborted = false
  context.mock.method(f.gateway, 'getReceipt', async (...args: Parameters<typeof f.gateway.getReceipt>) => {
    const signal = args[2]
    await delay(10_000, undefined, { signal }).catch(error => { aborted = true; throw error })
    throw new Error('must abort')
  })
  await f.service.resume('task-a', job.jobId)
  await waitUntil(async () => (await f.store.getJob(owner, 'task-a', job.jobId))?.trackingStatus !== 'ACTIVE')
  const stored = await f.store.getJob(owner, 'task-a', job.jobId)
  assert.equal(aborted, true)
  assert.equal(stored?.trackingStatus, 'INTERRUPTED')
  assert.equal(stored?.generationStatus, job.generationStatus)
  assert.equal((await f.service.getTaskMedia('task-a')).jobs[0]?.error, 'TRACKING_LIMIT')
})

it('continues retryable original image downloads beyond three attempts in a conversation', { timeout: 5000 }, async context => {
  const f = await fixture({ tracker: { maxDelayMs: 1 } }, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
  const content = f.gateway.content.bind(f.gateway)
  let downloads = 0
  context.mock.method(f.gateway, 'content', async (...args: Parameters<typeof content>) => {
    if (++downloads <= 5) throw new AppError('RATE_LIMITED')
    return content(...args)
  })
  const created = await f.service.generateTaskMedia('task-a', input())
  await f.service.waitForRun('task-a', created.runId, { recoverOriginal: true, continueRecovery: true })
  assert.equal((await f.store.getJob(owner, 'task-a', created.jobId))?.saveStatus, 'SAVED')
  assert.equal(downloads, 6)
  assert.equal(f.gateway.calls.submit.length, 1)
})

it('cancels conversation image recovery between rounds without changing the original identity', { timeout: 5000 }, async context => {
  const f = await fixture({ tracker: { maxAttempts: 1, budgetMs: 1000 } })
  const submit = f.gateway.submit.bind(f.gateway)
  context.mock.method(f.gateway, 'submit', async (...args: Parameters<typeof submit>) => { await submit(...args); throw new Error('Lost response') })
  let lookups = 0
  context.mock.method(f.gateway, 'findReceipt', async () => { lookups++; return null })
  const created = await f.service.generateTaskMedia('task-a', input())
  const controller = new AbortController()
  const waiting = f.service.waitForRun('task-a', created.runId, { recoverOriginal: true, continueRecovery: true, signal: controller.signal })
  const rejected = assert.rejects(waiting)
  await waitUntil(async () => lookups >= 3)
  controller.abort(new Error('User stopped waiting'))
  await rejected
  await f.service.stopTask('task-a')
  const stored = await f.store.getJob(owner, 'task-a', created.jobId)
  assert.equal(stored?.generationStatus, 'SUBMISSION_UNKNOWN')
  assert.equal(stored?.clientRequestId, f.gateway.calls.submit[0]?.request.clientRequestId)
  assert.equal(f.gateway.calls.submit.length, 1)
})

it('does not restart image polling when the user explicitly stopped the original job', async context => {
  const f = await fixture()
  const job = await pendingJob(f)
  await f.service.cancel('task-a', job.jobId, false)
  context.mock.method(f.gateway, 'getReceipt', async () => assert.fail('A stopped original must not restart'))
  await assert.rejects(f.service.waitForRun('task-a', job.runId, { recoverOriginal: true, continueRecovery: true }), error => {
    assert.equal(runtimeFeedback(error).code, 'MEDIA_QUERY_UNAVAILABLE')
    return true
  })
})
it('receipt v2 recovers delivery without treating completed generation or pending billing as unknown', async context => {
  const gateway = new MockMediaGateway({ initialStatus: 'SUCCEEDED' })
  const f = await fixture({}, gateway)
  const submit = gateway.submit.bind(gateway)
  let original: Awaited<ReturnType<typeof submit>>
  const evidence = (available: boolean) => ({ receiptVersion: 2 as const,
    execution: { requestId: 'original-upstream-request', taskId: 'original-upstream-task', submissionStatus: 'accepted' as const,
      generationStatus: 'completed' as const, isFinal: true, observedAt: Date.now(), statusSource: 'upstream' as const,
      billing: { status: 'unknown' as const, actualCostUsd: null } },
    fileStatus: available ? 'available' as const : 'download_failed' as const,
    clientActions: { submissionFinished: true, generationFinished: true, shouldPoll: true,
      pollPurpose: available ? 'billing' as const : 'delivery' as const, canStartNewRequest: true, canRetryDownload: !available } })
  context.mock.method(gateway, 'submit', async (...args: Parameters<typeof submit>) => {
    original = await submit(...args)
    return { ...original, ...evidence(false), status: 'RUNNING', outputs: [], billingStatus: 'RECONCILING',
      recovery: { canQuery: true, canDownload: false, canCancel: false }, pollAfterMs: 1 }
  })
  context.mock.method(gateway, 'getReceipt', async () => ({ ...original, ...evidence(true),
    billingStatus: 'RECONCILING', recovery: { canQuery: true, canDownload: true, canCancel: false }, pollAfterMs: 15_000 }))
  const view = await f.service.generateTaskMedia('task-a', input())
  await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.saveStatus === 'SAVED')
  await f.service.waitForRun('task-a', view.runId, { recoverOriginal: true })
  const stored = await new MediaStore(f.root).getJob(owner, 'task-a', view.jobId)
  assert.equal(stored?.generationStatus, 'SUCCEEDED')
  assert.equal(stored?.fileStatus, 'available')
  assert.equal(stored?.execution?.billing.actualCostUsd, null)
  assert.equal(stored?.billingStatus, 'RECONCILING')
  assert.notEqual(stored?.errorCode, 'OUTPUT_SPEC_MISMATCH')
  assert.equal(gateway.calls.submit.length, 1)
})
const GENERATE_PREFIX = 'Create a new image from the following text description.\n\n'
const EDIT_PREFIX = 'Edit the provided image(s) according to the following instructions.\n\n'

for (const [status, expected] of [
  ['SUBMISSION_UNKNOWN', 'MEDIA_SUBMISSION_UNKNOWN'], ['RUNNING', 'MEDIA_QUERY_UNAVAILABLE'],
  ['FAILED', 'MEDIA_GENERATION_FAILED'], ['RESULT_EXPIRED', 'MEDIA_RESULT_EXPIRED'],
] as const) it(`reports ${status} without misclassifying it as an image download failure`, async () => {
  const f = await fixture()
  const job = notSentJob()
  job.generationStatus = status
  job.trackingStatus = 'STOPPED'
  job.submission = 'MAYBE_SENT'
  job.recovery = { canQuery: false, canDownload: false, canCancel: false }
  await f.store.saveJob(owner, job)
  await assert.rejects(f.service.waitForRun(job.taskId, job.runId, { recoverOriginal: true }), error => {
    const feedback = runtimeFeedback(error)
    assert.equal(feedback.code, expected)
    assert.doesNotMatch(feedback.message, /下载失败/)
    return true
  })
  assert.equal(f.gateway.calls.submit.length, 0)
  assert.equal(f.gateway.calls.quote.length, 0)
  assert.equal(f.gateway.calls.content.length, 0)
})

it('V3 image references upload in order and share one quote and submission', async context => {
  const f = await fixture({}, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
  const capabilities = structuredClone(MOCK_MEDIA_CAPABILITIES)
  capabilities.protocolVersion = 3
  capabilities.profiles[0]!.adapter = { id: 'image-adapter', version: '3', available: true, operations: ['edit'],
    referenceSupport: { maxCount: 3, maxInputBytes: 5 * 1024 * 1024, mimeTypes: ['image/png'] }, supportsTaskQuery: true, supportsCancel: false }
  f.employee.media = capabilities
  Object.assign(f.gateway, { quoteRequiresUploadedReferences: true })
  const quote = f.gateway.quote.bind(f.gateway)
  context.mock.method(f.gateway, 'quote', async (...args: Parameters<typeof quote>) => ({ ...await quote(...args), effectiveSpec: args[1].requestedSpec }))
  const path = join(f.directory, 'reference.png')
  const assets = []
  for (const width of [1, 2, 3]) {
    await writeFile(path, png(width, 1))
    assets.push(...await f.service.importReferences('task-a', [path]))
  }
  const ordered = assets.map(asset => asset.localAssetId).reverse()
  let uploads = 0
  context.mock.method(f.gateway, 'uploadReference', async (...args: Parameters<typeof f.gateway.uploadReference>) => ({ referenceId: `reference-${++uploads}`, sha256: args[1].sha256, expiresAt: Date.now() + 60_000 }))
  const request = input({ protocolVersion: 3, requestedSpec: { count: 1 }, parameterSources: { count: 'user' }, specRevision: 1,
    operation: 'edit', localAssetIds: ordered, parameters: { count: 1 } })
  request.parameters = { count: 1 }
  const view = await f.service.generateTaskMedia('task-a', request)
  await f.service.waitForRun('task-a', view.runId)
  assert.equal(uploads, 3)
  assert.equal(f.gateway.calls.quote.length, 1)
  assert.equal(f.gateway.calls.submit.length, 1)
  assert.deepEqual(f.gateway.calls.quote[0]!.request.referenceIds, ['reference-1', 'reference-2', 'reference-3'])
  assert.deepEqual(f.gateway.calls.submit[0]!.request.referenceIds, f.gateway.calls.quote[0]!.request.referenceIds)
  const saved = await new MediaStore(f.root).getJob(owner, 'task-a', view.jobId)
  assert.deepEqual(saved?.input.localAssetIds, ordered)
  assert.equal(saved?.saveStatus, 'SAVED')
  capabilities.profiles[0]!.adapter!.referenceSupport.maxCount = 2
  f.employee.media = capabilities
  await assert.rejects(f.service.generateTaskMedia('task-a', request), { code: 'INVALID_ARGUMENT' })
  assert.equal(uploads, 3)
})
const other = { memberId: 'member-b', enterpriseId: 'enterprise-a' }
const directories: string[] = []
const services: MediaService[] = []

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.stopAll()))
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

function input(overrides: Partial<MediaGenerationInput> = {}): MediaGenerationInput {
  return { profileId: 'mock-image', operation: 'generate', localAssetIds: [], creativeBrief: 'A product photograph',
    ...overrides, parameters: { ...(overrides.profileId === 'image-prod' ? { aspectRatio: '1:1', count: 1, size: '1024x1024', quality: 'medium' }
      : { aspectRatio: '1:1', count: 1, size: 'small', quality: 'standard' }), ...overrides.parameters } }
}

function policy(preset: TaskToolPolicy['preset'] = 'full-local', approvalMode: TaskToolPolicy['approvalMode'] = 'auto-approve'): TaskToolPolicy {
  return { preset, approvalMode, allowedTools: [], allowedPaths: [], deniedPaths: [], commandPolicy: 'restricted', workspaceDir: '/unused-mock-workspace' }
}

async function fixture(overrides: Partial<MediaServiceOptions> = {}, gateway = new MockMediaGateway()) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'sep-media-service-'))
  directories.push(directory)
  const root = join(directory, 'user-data')
  const store = new MediaStore(root)
  let activeScope: TaskOwnerScope | null = owner
  const approvalRequests: Omit<ToolAuthorizationRequest, 'requestId' | 'timestamp'>[] = []
  const employee: EmployeeRuntimeConfig = { subscriptionId: 'subscription-a', modelId: 'model-a', gatewayUrl: 'mock://no-network',
    systemPrompt: 'Product photography employee', media: structuredClone(MOCK_MEDIA_CAPABILITIES) }
  if ('quoteRequiresUploadedReferences' in gateway && gateway.quoteRequiresUploadedReferences) {
    employee.media = { ...MOCK_MEDIA_CAPABILITIES, profiles: MOCK_MEDIA_CAPABILITIES.profiles.map(profile => ({ ...profile,
      allowedSizes: ['1024x1024'], allowedQualities: ['medium'] })) }
  }
  const options: MediaServiceOptions = {
    scope: { currentScope: () => activeScope }, store, gateway,
    getTask: async taskId => ['task-a', 'task-b'].includes(taskId) ? { subscriptionId: employee.subscriptionId } : null,
    authorize: async () => employee,
    requestApproval: async request => { approvalRequests.push(request); return true },
    pollFloorMs: 1, maxAttempts: 3, operationTimeoutMs: 1_000,
    ...overrides,
  }
  const service = new MediaService(options)
  services.push(service)
  return { service, store, gateway, root, directory, employee, options, approvalRequests, setScope: (scope: TaskOwnerScope | null) => { activeScope = scope } }
}

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!await check()) {
    if (Date.now() >= deadline) assert.fail('Media operation did not settle within the test deadline.')
    await delay(2)
  }
}

function code(expected: string): (error: unknown) => boolean {
  return error => error instanceof AppError && error.code === expected
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function pendingJob(f: Awaited<ReturnType<typeof fixture>>, taskId = 'task-a', id = 'pending-job'): Promise<LocalMediaJob> {
  const job = notSentJob()
  job.jobId = id; job.taskId = taskId; job.clientRequestId = `request-${id}`
  job.request.clientRequestId = job.clientRequestId
  const receipt = await f.gateway.submit(job.subscriptionId, job.request, new AbortController().signal)
  job.receiptId = receipt.receiptId; job.submission = 'RECEIPTED'; job.generationStatus = receipt.status
  await f.store.saveJob(owner, job)
  return job
}

async function realFixture(initial: {
  billingStatus?: 'RESERVED' | 'RECONCILING' | 'SETTLED' | 'RELEASED'
  status?: 'SUCCEEDED' | 'PARTIAL_SUCCEEDED' | 'FAILED'
  canQuery?: boolean
  lostSubmit?: boolean
  submitRejection?: { code: string; status: number; source: string; savedReceipt?: boolean }
} = {}) {
  const state = { billingStatus: initial.billingStatus ?? 'RECONCILING', status: initial.status ?? 'SUCCEEDED',
    canQuery: initial.canQuery ?? true, queryFailure: 0, clientRequestId: '' }
  const calls: { path: string; method: string; body: Record<string, unknown> | null }[] = []
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
  const receipt = () => ({ mock: false, receiptId: 'real-receipt', clientRequestId: state.clientRequestId,
    profileId: 'image-prod', configVersion: 'cfg-v1', executionMode: 'sync-response', status: state.status, pollAfterMs: 1,
    billingStatus: state.billingStatus, errorCode: null, outputErrors: state.status === 'PARTIAL_SUCCEEDED' ? [{ index: 1, code: 'OUTPUT_FAILED' }] : [],
    recovery: { canQuery: state.canQuery, canCancel: false, canDownload: state.status !== 'FAILED' },
    outputs: state.status === 'FAILED' ? [] : [{ outputId: 'real-output', kind: 'image', mimeType: 'image/png',
      byteLength: MOCK_MEDIA_PNG.length, width: 1, height: 1, sha256: MOCK_MEDIA_PNG_SHA256,
      expiresAt: new Date(Date.now() + 60_000).toISOString() }] })
  const gateway = new SepRealMediaGateway({ baseUrl: 'https://sep.invalid/api', token: async () => 'fixture-token-not-real',
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('Origin'), config.SEP_WEB_ORIGIN)
      assert.equal(headers.get('Referer'), `${config.SEP_WEB_ORIGIN}/`)
      const path = new URL(String(url)).pathname.replace('/api/gateway/v1/media/real', '')
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null
      calls.push({ path, method, body })
      if (path === '/quotes' && method === 'POST') return json({ mock: false, quoteId: 'real-quote',
        expiresAt: new Date(Date.now() + 60_000).toISOString(), semanticSha256: realMediaSemanticHash({
          profileId: String(body!.profileId), configVersion: String(body!.configVersion), operation: body!.operation as 'generate',
          referenceHashes: [], creativeBrief: String(body!.creativeBrief), parameters: {
            aspectRatio: ({ '1024x1024': '1:1', '1536x1024': '3:2', '1024x1536': '2:3' } as Record<string, string>)[(body!.parameters as { size: string }).size]!,
            ...(body!.parameters as { size: string; count: number; quality: string }),
          },
        }), pricingStatus: 'quoted',
        amountCny: '0.120000', pricingVersion: 'price-v1', billingStatus: 'NOT_RESERVED',
        funding: { creditCny: '0.120000', memberWalletCny: '0.000000', personalCny: '0.000000' } })
      if (path === '/requests' && method === 'POST') {
        assert.equal(state.clientRequestId, '', 'Generation must never be resubmitted.')
        state.clientRequestId = String(body?.clientRequestId)
        if (initial.lostSubmit) throw new Error('Simulated lost submission response')
        if (initial.submitRejection) {
          const { code, status, source } = initial.submitRejection
          return new Response(JSON.stringify({ error: { code, type: 'invalid_request_error', upstream_status: status,
            message: 'Private upstream rejection text' } }), { status, headers: {
            'Content-Type': 'application/json', 'X-SEP-Error-Source': source, 'X-Request-Id': 'req-image-rejection',
            ...(initial.submitRejection.savedReceipt ? { 'X-SEP-Receipt-ID': 'real-receipt',
              'X-SEP-Client-Request-ID': state.clientRequestId, 'Retry-After': '0.05' } : {}),
          } })
        }
        return json(receipt(), 202)
      }
      if (method === 'GET' && (path === '/requests/real-receipt' || path === `/requests/by-client-id/${state.clientRequestId}`)) {
        if (state.queryFailure) return json({}, state.queryFailure)
        return json(receipt())
      }
      if (path === '/requests/real-receipt/outputs/real-output/content' && method === 'GET') {
        return new Response(MOCK_MEDIA_PNG, { headers: { 'Content-Type': 'image/png', 'Content-Length': String(MOCK_MEDIA_PNG.length),
          'X-SHA256': MOCK_MEDIA_PNG_SHA256, 'X-SEP-Media-Mock': 'false' } })
      }
      assert.fail(`Unexpected media request: ${method} ${path}`)
    } })
  const f = await fixture({ gateway })
  f.employee.media = { protocolVersion: 1, executionAvailable: true, defaultProfileId: 'image-prod', tools: ['image_generate'], profiles: [{
    profileId: 'image-prod', kind: 'image', displayName: 'Production image', configVersion: 'cfg-v1', operations: ['generate'], executionMode: 'sync-response',
    capabilities: { supportsReferenceImage: false, maxOutputs: 4, sizes: ['1024x1024', '1536x1024', '1024x1536'], maxWidth: 1536, maxHeight: 1536 },
  }] }
  return { ...f, state, calls, generate: (parameters: MediaGenerationInput['parameters'] = { aspectRatio: '1:1', size: '1024x1024', count: 1, quality: 'medium' }) =>
    f.service.generateTaskMedia('task-a', { ...input({ profileId: 'image-prod' }), parameters }) }
}

describe('real media billing recovery and canonical sizes', () => {
  for (const status of [403, 429, 502]) it(`recovers real SEP HTTP ${status} through the correlated receipt instead of another POST`, async () => {
    const f = await realFixture({ billingStatus: 'SETTLED', canQuery: false,
      submitRejection: { code: 'temporary_upstream_failure', source: 'upstream', status, savedReceipt: true } })
    const created = await f.generate()
    await waitUntil(async () => (await f.store.getJob(owner, 'task-a', created.jobId))?.saveStatus === 'SAVED')
    assert.equal((await f.store.getJob(owner, 'task-a', created.jobId))?.recoveryReceiptId, 'real-receipt')
    assert.equal(f.calls.filter(call => call.path === '/requests' && call.method === 'POST').length, 1)
    assert.ok(f.calls.some(call => call.path === '/requests/real-receipt' && call.method === 'GET'))
    assert.ok(!f.calls.some(call => call.path.includes('by-client-id')))
  })
  it('rejects mismatched size and ratio before quote, approval or submission', async () => {
    const f = await realFixture({})
    await assert.rejects(f.generate({ aspectRatio: '1:1', size: '1536x1024', count: 1, quality: 'medium' }), code('INVALID_ARGUMENT'))
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.approvalRequests, [])
  })

  it('freezes explicit v2 specifications into quote, submission and recovery', async () => {
    const f = await realFixture({ billingStatus: 'SETTLED' })
    const runtime = f.employee.media as { protocolVersion: number; profiles: { capabilities: Record<string, unknown> }[] }
    runtime.protocolVersion = 2
    Object.assign(runtime.profiles[0].capabilities, { qualities: ['low', 'medium', 'high'], defaultQuality: 'high', defaultSize: '1536x1024' })
    await assert.rejects(f.generate({ aspectRatio: '3:2', count: 1 }), code('MISSING_SPEC'))
    const first = await f.generate({ aspectRatio: '3:2', count: 1, size: '1536x1024', quality: 'high' })
    await f.service.waitForRun('task-a', first.runId)
    const saved = (await f.store.getJob(owner, 'task-a', first.jobId))!
    assert.deepEqual(saved.input.parameters, { aspectRatio: '3:2', size: '1536x1024', count: 1, quality: 'high' })
    assert.equal(f.approvalRequests.length, 0)
    const quoted = f.calls.find(call => call.path === '/quotes')!.body!
    const submitted = f.calls.find(call => call.path === '/requests')!.body!
    assert.deepEqual(quoted.parameters, { size: '1536x1024', count: 1, quality: 'high' })
    assert.deepEqual(submitted.parameters, quoted.parameters)
    assert.equal(saved.requestHash, realMediaSemanticHash(saved.request))
    Object.assign(runtime.profiles[0].capabilities, { qualities: ['low'], defaultQuality: 'low' })
    const before = f.calls.length
    await f.service.retrySave('task-a', first.jobId)
    const restored = (await f.store.getJob(owner, 'task-a', first.jobId))!
    assert.equal(restored.input.parameters.quality, 'high')
    assert.equal(restored.requestHash, saved.requestHash)
    assert.equal(f.calls.slice(before).filter(call => call.method === 'POST').length, 0)
  })

  it('requires missing legacy size before quoting or submitting', async () => {
    const f = await realFixture({})
    await assert.rejects(f.generate({ aspectRatio: '2:3', count: 1, quality: 'high' }), error => {
      assert.ok(error instanceof AppError)
      assert.equal(error.code, 'MISSING_SPEC')
      return true
    })
    assert.deepEqual(f.calls, [])
  })

  for (const [aspectRatio, explicitSize, expectedSize] of [
    ['1:1', undefined, '1024x1024'], ['3:2', undefined, '1536x1024'], ['2:3', undefined, '1024x1536'],
    ['3:2', '1536x1024', '1536x1024'],
  ] as const) {
    it(`uses the same quote and submission hash for explicit ${aspectRatio} ${expectedSize}`, async () => {
      const f = await realFixture({ billingStatus: 'SETTLED' })
      const view = await f.generate({ aspectRatio, count: 1, size: explicitSize ?? expectedSize, quality: 'medium' })
      await f.service.waitForRun('task-a', view.runId)
      const quoted = f.calls.find(call => call.path === '/quotes')!.body!
      const submitted = f.calls.find(call => call.path === '/requests')!.body!
      assert.deepEqual(quoted.parameters, { size: expectedSize, count: 1, quality: 'medium' })
      assert.deepEqual(submitted.parameters, quoted.parameters)
      assert.equal(quoted.creativeBrief, GENERATE_PREFIX + input().creativeBrief)
      assert.equal(submitted.creativeBrief, quoted.creativeBrief)
      const job = (await f.store.getJob(owner, 'task-a', view.jobId))!
      const expectedHash = realMediaSemanticHash({ profileId: 'image-prod', configVersion: 'cfg-v1',
        operation: 'generate', creativeBrief: GENERATE_PREFIX + input().creativeBrief, parameters: { aspectRatio, size: expectedSize, count: 1 }, referenceHashes: [] })
      assert.equal(job.requestHash, expectedHash)
      assert.equal(job.quote.requestHash, expectedHash)
      assert.equal(job.request.requestHash, expectedHash)
      assert.equal(job.approval, 'automatic')
      assert.equal(f.approvalRequests.length, 0)
      assert.equal(f.calls.filter(call => call.path === '/requests').length, 1)
    })
  }

  for (const status of ['SUCCEEDED', 'PARTIAL_SUCCEEDED', 'FAILED'] as const) {
    for (const billingStatus of ['RESERVED', 'RECONCILING'] as const) {
      it(`continues original receipt queries after ${status} with ${billingStatus}`, async () => {
        const f = await realFixture({ status, billingStatus })
        const view = await f.generate({ aspectRatio: '1:1', size: '1024x1024', count: status === 'PARTIAL_SUCCEEDED' ? 2 : 1, quality: 'medium' })
        if (status !== 'FAILED') {
          assert.equal(view.saveStatus, 'SAVED', 'Synchronous generation returns the local delivery state before billing settles.')
          assert.equal(view.assets.length, 1)
          assert.equal(view.billingStatus, billingStatus)
        }
        await waitUntil(async () => f.calls.some(call => call.path === '/requests/real-receipt'))
        const pending = (await f.store.getJob(owner, 'task-a', view.jobId))!
        assert.equal(pending.generationStatus, status)
        assert.equal(pending.trackingStatus, 'ACTIVE')
        assert.equal(pending.billingStatus, billingStatus)
        if (status !== 'FAILED') {
          const assets = await f.store.listAssets(owner, 'task-a')
          assert.equal(assets.length, 1, 'Save outputs before billing settles.')
          assert.equal(assets[0].status, 'SAVED')
        }
        assert.equal((await f.service.getTaskMedia('task-a')).jobs[0].canResumeTracking, true)
        f.state.billingStatus = status === 'FAILED' ? 'RELEASED' : 'SETTLED'
        await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus === 'STOPPED')
        const settled = (await f.store.getJob(owner, 'task-a', view.jobId))!
        assert.equal(settled.billingStatus, f.state.billingStatus)
        assert.equal((await f.service.getTaskMedia('task-a')).jobs[0].canResumeTracking, false)
        assert.equal(f.calls.filter(call => call.path.endsWith('/content')).length, status === 'FAILED' ? 0 : 1)
        assert.equal(f.calls.filter(call => call.path === '/requests').length, 1)
        assert.equal(f.calls.filter(call => call.path === '/quotes').length, 1)
      })
    }
  }

  it('waits for synchronous local saving but returns before billing reconciliation', async context => {
    const f = await realFixture()
    const entered = deferred<void>(), release = deferred<void>()
    const gateway = f.options.gateway!
    const content = gateway.content.bind(gateway)
    context.mock.method(gateway, 'content', async (...args: Parameters<typeof content>) => {
      entered.resolve()
      await release.promise
      return content(...args)
    })
    let returned = false
    const generating = f.generate().then(view => { returned = true; return view })
    try {
      await entered.promise
      assert.equal(returned, false)
      release.resolve()
      const view = await generating
      assert.equal(view.saveStatus, 'SAVED')
      assert.equal(view.assets.length, 1)
      assert.equal(view.billingStatus, 'RECONCILING')
      assert.equal(f.calls.filter(call => call.path === '/requests').length, 1)
    } finally { release.resolve(); await generating }
  })

  it('reports synchronous save failure without losing the successful generation or resubmitting', async context => {
    const f = await realFixture({ billingStatus: 'SETTLED' })
    context.mock.method(f.options.gateway!, 'content', async () => { throw new Error('download failed') })
    const view = await f.generate()
    assert.equal(view.generationStatus, 'SUCCEEDED')
    assert.equal(view.saveStatus, 'SAVE_FAILED')
    assert.equal(view.assets.length, 0)
    assert.equal(view.error, 'MEDIA_FAILED')
    assert.equal(f.calls.filter(call => call.path === '/requests').length, 1)
  })

  it('records a structured upstream missing-target rejection without polling, downloading or resubmitting', async () => {
    const f = await realFixture({ submitRejection: { code: 'upstream_missing_image_target', status: 400, source: 'upstream' } })
    const view = await f.generate()
    assert.equal(view.generationStatus, 'FAILED')
    assert.equal(view.trackingStatus, 'STOPPED')
    assert.equal(view.billingStatus, 'UNKNOWN')
    assert.equal(view.canResumeTracking, false)
    assert.equal(view.canRetrySave, false)
    assert.equal(mediaJobActions(view, false).redo, false)
    assert.equal(mediaIssueMessage(view, 'image'), IMAGE_MISSING_TARGET_MESSAGE)
    const saved = (await f.store.getJob(owner, 'task-a', view.jobId))!
    assert.equal(saved.generationStatus, 'FAILED')
    assert.equal(saved.submission, 'MAYBE_SENT')
    assert.equal(saved.receiptId, null)
    assert.equal(saved.failure?.httpStatus, 400)
    assert.equal(saved.failure?.diagnostic?.code, 'upstream_missing_image_target')
    assert.equal(saved.failure?.diagnostic?.sepRequestId, 'req-image-rejection')
    assert.deepEqual(saved.failure?.diagnostic?.body, { error: { code: 'upstream_missing_image_target', type: 'invalid_request_error',
      upstream_status: 400, message: 'Private upstream rejection text' } })

    const restarted = new MediaService(f.options)
    services.push(restarted)
    // Exercise the old on-disk representation with no receipt and an unsuccessful follow-up query.
    const legacy = { ...saved, jobId: 'legacy-rejection', runId: 'legacy-run', clientRequestId: 'legacy-request',
      request: { ...saved.request, clientRequestId: 'legacy-request' }, generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'INTERRUPTED',
      failure: { code: 'SERVICE_UNAVAILABLE', stage: 'image-query' }, submissionFailure: saved.failure } satisfies LocalMediaJob
    await f.store.saveJob(owner, legacy)
    await restarted.resumePending()
    const task = await restarted.getTaskMedia('task-a')
    const legacyView = task.jobs.find(job => job.jobId === legacy.jobId)!
    assert.equal(legacyView.generationStatus, 'FAILED')
    assert.equal(mediaIssueMessage(legacyView, 'image'), IMAGE_MISSING_TARGET_MESSAGE)
    for (const jobId of [view.jobId, legacy.jobId]) {
      const runId = `recover-${jobId}`
      await restarted.prepareRun({ taskId: 'task-a', runId, subscriptionId: f.employee.subscriptionId,
        employee: f.employee, requestApproval: f.options.requestApproval, recoverJobIds: [jobId] })
      await restarted.resume('task-a', jobId)
      await assert.rejects(restarted.redo('task-a', jobId), code('INVALID_ARGUMENT'))
      await assert.rejects(restarted.waitForRun('task-a', runId, { recoverOriginal: true }), error => {
        assert.deepEqual(runtimeFeedback(error), { code: 'IMAGE_MISSING_TARGET', message: IMAGE_MISSING_TARGET_MESSAGE })
        return true
      })
    }
    assert.deepEqual(f.calls.map(({ method, path }) => `${method} ${path}`), ['POST /quotes', 'POST /requests'])
    assert.equal(f.calls[1]!.body?.operation, 'generate')
    assert.deepEqual(f.calls[1]!.body?.referenceIds, [])
  })

  for (const rejection of [
    { code: 'another_error', status: 400, source: 'upstream' },
    { code: 'upstream_missing_image_target', status: 400, source: 'sep' },
    { code: 'upstream_missing_image_target', status: 503, source: 'upstream' },
  ]) it(`keeps submit outcome unknown for ${rejection.source} ${rejection.status} ${rejection.code}`, async () => {
    const f = await realFixture({ submitRejection: rejection })
    f.state.queryFailure = 404
    const view = await f.generate()
    assert.equal(view.generationStatus, 'SUBMISSION_UNKNOWN')
    assert.match(mediaIssueMessage(view, 'image')!, /提交结果尚未确认/)
    await waitUntil(async () => f.calls.some(call => call.path === `/requests/by-client-id/${f.state.clientRequestId}`))
    assert.equal(f.calls.filter(call => call.path === '/requests').length, 1)
  })

  it('recovers a lost submission response by original client ID then receipt ID without another POST', async () => {
    const f = await realFixture({ lostSubmit: true })
    const view = await f.generate()
    await waitUntil(async () => f.calls.some(call => call.path === '/requests/real-receipt'))
    assert.equal(f.calls.filter(call => call.path === `/requests/by-client-id/${f.state.clientRequestId}`).length, 1)
    assert.equal((await f.store.listAssets(owner, 'task-a'))[0]?.status, 'SAVED')
    f.state.billingStatus = 'SETTLED'
    await f.service.waitForRun('task-a', view.runId)
    assert.equal(f.calls.filter(call => call.path === '/requests').length, 1)
  })

  it('restores terminal pending billing after restart without redownloading or resubmitting', async () => {
    const f = await realFixture()
    const view = await f.generate()
    await waitUntil(async () => f.calls.some(call => call.path === '/requests/real-receipt'))
    await f.service.stopAll()
    assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus, 'INTERRUPTED')
    const queries = f.calls.filter(call => call.path === '/requests/real-receipt').length
    const restarted = new MediaService({ ...f.options, store: new MediaStore(f.root) })
    services.push(restarted)
    f.state.billingStatus = 'SETTLED'
    await restarted.resumePending()
    await restarted.waitForRun('task-a', view.runId)
    await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.billingStatus === 'SETTLED')
    assert.ok(f.calls.filter(call => call.path === '/requests/real-receipt').length > queries)
    assert.equal(f.calls.filter(call => call.path.endsWith('/content')).length, 1)
    assert.equal(f.calls.filter(call => call.path === '/requests').length, 1)
  })

  for (const failure of [503, 401]) {
    it(`preserves query failure state ${failure} and resumes billing against the original receipt`, async () => {
      const f = await realFixture()
      f.state.queryFailure = failure
      const view = await f.generate()
      const expectedStatus = failure === 401 ? 'AUTH_REQUIRED' : 'STOPPED'
      await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus === expectedStatus)
      const job = (await f.store.getJob(owner, 'task-a', view.jobId))!
      assert.equal(job.saveStatus, 'SAVED')
      assert.equal(job.billingStatus, 'RECONCILING')
      assert.match(job.error!, failure === 401 ? /授权/ : /重试已达上限/)
      assert.equal(f.calls.filter(call => call.path === '/requests/real-receipt').length, failure === 401 ? 1 : 3)
      f.state.queryFailure = 0
      f.state.billingStatus = 'SETTLED'
      await f.service.resume('task-a', view.jobId)
      await f.service.waitForRun('task-a', view.runId)
      await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.billingStatus === 'SETTLED')
      assert.equal(f.calls.filter(call => call.path.endsWith('/content')).length, 1)
      assert.equal(f.calls.filter(call => call.path === '/requests').length, 1)
    })
  }

  for (const failure of ['AUTH_REQUIRED', 'PERMISSION_DENIED'] as const) {
    it(`preserves gateway download ${failure} after a query reaches terminal settled billing`, async context => {
      const f = await realFixture({ lostSubmit: true, billingStatus: 'SETTLED' })
      const stub = context.mock.method(f.options.gateway!, 'content', async () => { throw new AppError(failure) })
      const view = await f.generate()
      await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus === 'AUTH_REQUIRED')
      const job = (await f.store.getJob(owner, 'task-a', view.jobId))!
      assert.equal(job.generationStatus, 'SUCCEEDED')
      assert.equal(job.billingStatus, 'SETTLED')
      assert.match(job.error!, /授权/)
      assert.equal((await f.store.listAssets(owner, 'task-a')).length, 0)
      stub.mock.restore()
      await f.service.resume('task-a', view.jobId)
      await f.service.waitForRun('task-a', view.runId)
      assert.equal((await f.store.listAssets(owner, 'task-a'))[0]?.status, 'SAVED')
      assert.equal(f.calls.filter(call => call.path === '/requests').length, 1)
      assert.equal(f.calls.filter(call => call.path === '/quotes').length, 1)
    })
  }

  it('honors canQuery=false even when terminal billing is unresolved', async () => {
    const f = await realFixture({ canQuery: false })
    const view = await f.generate()
    await f.service.waitForRun('task-a', view.runId)
    assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.billingStatus, 'RECONCILING')
    assert.equal((await f.service.getTaskMedia('task-a')).jobs[0].canResumeTracking, false)
    assert.equal(f.calls.filter(call => call.path === '/requests/real-receipt').length, 0)
    assert.equal(f.calls.filter(call => call.path === '/requests').length, 1)
  })

  it('does not automatically revive terminal billing queries explicitly stopped by the user', async () => {
    const f = await realFixture()
    const view = await f.generate()
    await waitUntil(async () => f.calls.some(call => call.path === '/requests/real-receipt'))
    await f.service.stopTask('task-a')
    const queries = f.calls.filter(call => call.path === '/requests/real-receipt').length
    await f.service.stopAll()
    const restarted = new MediaService({ ...f.options, store: new MediaStore(f.root) })
    services.push(restarted)
    await restarted.resumePending()
    assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus, 'STOPPED')
    assert.equal(f.calls.filter(call => call.path === '/requests/real-receipt').length, queries)
    assert.equal(f.calls.filter(call => call.path === '/requests').length, 1)
  })
})

it('allows ordinary legacy tasks without an employee binding to bypass media archival', async () => {
  const f = await fixture({ getTask: async () => ({ subscriptionId: null }) })
  assert.equal(await f.service.archiveIfMedia('task-a'), false)
  assert.equal(await f.store.isArchived(owner, 'task-a'), false)
  assert.equal(f.gateway.calls.submit.length, 0)
})

function notSentJob(): LocalMediaJob {
  const requestHash = 'a'.repeat(64)
  const generationInput = input()
  return {
    version: 1, owner, jobId: 'not-sent-job', taskId: 'task-a', runId: 'original-run', subscriptionId: 'subscription-a', clientRequestId: 'original-request', requestHash,
    input: generationInput, profile: structuredClone(MOCK_MEDIA_CAPABILITIES.profiles[0]),
    request: { clientRequestId: 'original-request', requestHash, quoteId: 'quote-a', profileId: 'mock-image', configVersion: 'mock-v1',
      operation: 'generate', referenceIds: [], referenceHashes: [], creativeBrief: generationInput.creativeBrief, parameters: generationInput.parameters },
    quote: { quoteId: 'quote-a', requestHash, expiresAt: Date.now() + 60_000, status: 'quoted', amount: '0', currency: 'MOCK', authorized: true,
      budgetAuthorized: true, allowUnknownCost: false },
    approval: 'manual', receiptId: null, submission: 'NOT_SENT', generationStatus: 'SUBMITTING', trackingStatus: 'ACTIVE', saveStatus: 'PENDING',
    outputs: [], billingStatus: 'UNKNOWN', nextPollAt: 0, attempts: 0, error: null, createdAt: 1, updatedAt: 1,
  }
}

it('disables recovery for an unconfirmed submission when the channel cannot find the original request', async context => {
  const f = await fixture()
  const job = notSentJob()
  job.submission = 'MAYBE_SENT'
  job.generationStatus = 'SUBMISSION_UNKNOWN'
  job.trackingStatus = 'STOPPED'
  job.profile.capabilities.recoverByRequestId = false
  job.failure = { code: 'SERVICE_UNAVAILABLE', stage: 'image-submit', source: 'upstream', httpStatus: 502,
    message: 'Upstream service temporarily unavailable' }
  await f.store.saveJob(owner, job)
  context.mock.method(f.gateway, 'submit', async () => assert.fail('An uncertain submission must never be resubmitted.'))

  assert.equal((await f.service.getTaskMedia(job.taskId)).jobs[0].canResumeTracking, false)
  await assert.rejects(f.service.waitForRun(job.taskId, job.runId, { recoverOriginal: true }), error => {
    assert.equal(runtimeFeedback(error).code, 'MEDIA_SUBMISSION_UNKNOWN')
    return true
  })
  const saved = (await f.store.getJob(owner, job.taskId, job.jobId))!
  assert.equal(saved.generationStatus, 'SUBMISSION_UNKNOWN')
  assert.deepEqual(saved.failure, job.failure)
  assert.equal(f.gateway.calls.findReceipt.length, 0)
  assert.equal(f.gateway.calls.getReceipt.length, 0)

  job.receiptId = 'known-receipt'
  job.submission = 'RECEIPTED'
  job.generationStatus = 'RUNNING'
  job.failure = undefined
  await f.store.saveJob(owner, job)
  assert.equal((await f.service.getTaskMedia(job.taskId)).jobs[0].canResumeTracking, true)
  job.recovery = { canQuery: false, canDownload: false, canCancel: false }
  await f.store.saveJob(owner, job)
  assert.equal((await f.service.getTaskMedia(job.taskId)).jobs[0].canResumeTracking, false)
})

function unconfirmedImage(jobId = 'original-image', runId = 'original-run', creativeBrief = input().creativeBrief): LocalMediaJob {
  const job = notSentJob()
  const clientRequestId = `${jobId}-request`
  return { ...job, jobId, runId, clientRequestId, submission: 'MAYBE_SENT', generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'STOPPED',
    input: { ...job.input, creativeBrief }, request: { ...job.request, clientRequestId, creativeBrief },
    profile: { ...job.profile, capabilities: { ...job.profile.capabilities, recoverByRequestId: false } } }
}

async function imageConversation(f: Awaited<ReturnType<typeof fixture>>, runId: string, service = f.service) {
  const tools = await service.prepareRun({ taskId: 'task-a', runId, subscriptionId: f.employee.subscriptionId,
    employee: f.employee, toolPolicy: policy('full-local', 'auto-approve'), allowImageReplacement: true, requestApproval: f.options.requestApproval })
  assert.ok(tools?.names.includes('media_replace_images'))
  return tools!
}

it('generates distinct images in the same and later turns despite an unconfirmed original', async () => {
  const f = await fixture()
  const original = unconfirmedImage()
  await f.store.saveJob(owner, original)
  const current = await imageConversation(f, original.runId)
  for (const creativeBrief of ['Cover', 'First illustration', 'Second illustration']) {
    await current.execute('media_generate_image', input({ creativeBrief }))
  }
  const next = await imageConversation(f, 'later-run')
  await next.execute('media_generate_image', input({ creativeBrief: 'Third illustration' }))
  assert.equal(f.gateway.calls.submit.length, 4)
  assert.equal(f.approvalRequests.length, 0)
  assert.deepEqual(await f.store.getJob(owner, 'task-a', original.jobId), original)
})

it('automatically replaces a batch once across runs and restarts', async () => {
  const f = await fixture({ requestApproval: async () => assert.fail('Replacement must not request approval') })
  const originals = [unconfirmedImage('cover-old', 'original-run', 'Cover'), unconfirmedImage('body-old', 'original-run', 'Body')]
  for (const original of originals) await f.store.saveJob(owner, original)
  const jobIds = originals.map(job => job.jobId)
  const tools = await imageConversation(f, 'replacement-run')
  const task = await tools.execute('media_get_capabilities', {}) as { unconfirmedJobs: { jobId: string; replacementAvailable: boolean }[] }
  assert.deepEqual(task.unconfirmedJobs.map(job => job.jobId).sort(), [...jobIds].sort())
  assert.ok(task.unconfirmedJobs.every(job => job.replacementAvailable))
  await tools.execute('media_replace_images', { jobIds })
  await f.service.waitForRun('task-a', 'replacement-run', { recoverOriginal: true })
  assert.deepEqual(f.gateway.calls.submit.map(call => call.request.creativeBrief), ['Cover', 'Body'])
  assert.ok(f.gateway.calls.submit.every(call => originals.every(original => call.request.clientRequestId !== original.clientRequestId)))
  assert.equal(f.gateway.calls.quote.length, 2)
  for (const original of originals) assert.deepEqual(await f.store.getJob(owner, 'task-a', original.jobId), original)

  await f.service.stopAll()
  const restarted = new MediaService({ ...f.options, store: new MediaStore(f.root) })
  services.push(restarted)
  const later = await imageConversation(f, 'later-run', restarted)
  await assert.rejects(later.execute('media_replace_images', { jobIds }), code('CONFLICT'))
  await assert.rejects(later.execute('media_generate_image', input({ creativeBrief: 'Cover' })), code('CONFLICT'))
  const newlyUnknown = unconfirmedImage('new-problem', 'another-run', 'Another illustration')
  await f.store.saveJob(owner, newlyUnknown)
  await later.execute('media_replace_images', { jobIds: [...jobIds, newlyUnknown.jobId] })
  assert.equal(f.gateway.calls.submit.length, 3)
})

it('blocks automatic image resubmission within the same run without showing a new risk confirmation', async () => {
  const f = await fixture()
  const original = notSentJob()
  original.submission = 'MAYBE_SENT'
  original.generationStatus = 'SUBMISSION_UNKNOWN'
  original.trackingStatus = 'STOPPED'
  await f.store.saveJob(owner, original)
  const tools = await imageConversation(f, original.runId)
  await assert.rejects(tools.execute('media_replace_images', { jobIds: [original.jobId] }), code('CONFLICT'))
  await assert.rejects(tools.execute('media_generate_image', input()), code('CONFLICT'))
  assert.equal(f.approvalRequests.length, 0)
  assert.equal(f.gateway.calls.quote.length, 0)
  assert.equal(f.gateway.calls.submit.length, 0)
})

it('stops an aborted replacement before quoting or submitting', async () => {
  const f = await fixture()
  const original = unconfirmedImage()
  await f.store.saveJob(owner, original)
  const tools = await imageConversation(f, 'later-run')
  await assert.rejects(tools.execute('media_replace_images', { jobIds: [original.jobId] }, AbortSignal.abort()))
  assert.equal((await f.store.imageReplacementDecisions(owner, 'task-a')).size, 0)
  assert.equal(f.gateway.calls.quote.length, 0)
  assert.equal(f.gateway.calls.submit.length, 0)
})
describe('media capability and handoff regressions', () => {
  for (const scenario of ['reference-count', 'reference-mime', 'reference-bytes', 'reference-width'] as const) {
    it(`${scenario === 'reference-bytes' || scenario === 'reference-mime' ? 'validates local reference safety for' : 'does not duplicate backend business limits for'} real ${scenario}`, async context => {
      const f = await realFixture()
      const runtime = f.employee.media as { profiles: { capabilities: { supportsReferenceImage: boolean } }[] }
      runtime.profiles[0].capabilities.supportsReferenceImage = true
      const reference: LocalMediaAsset = { version: 1, owner, taskId: 'task-a', localAssetId: 'reference-a',
        jobId: null, outputId: null, source: 'reference', relativePath: 'references/reference-a.png',
        mime: scenario === 'reference-mime' ? 'image/jpeg' : 'image/png', status: 'SAVED',
        size: scenario === 'reference-bytes' ? 5 * 1024 * 1024 + 1 : MOCK_MEDIA_PNG.length,
        width: scenario === 'reference-width' ? 4097 : 1, height: 1, sha256: MOCK_MEDIA_PNG_SHA256, createdAt: Date.now() }
      context.mock.method(f.store, 'getAsset', async (_scope: TaskOwnerScope, _taskId: string, id: string) => ({ ...reference, localAssetId: id }))
      context.mock.method(f.store, 'readAsset', async () => MOCK_MEDIA_PNG)
      const requested = input({ profileId: 'image-prod',
        creativeBrief: 'Edit this reference',
        localAssetIds: scenario === 'reference-count'
          ? Array.from({ length: 5 }, (_, index) => `reference-${index}`) : ['reference-a'] })
      await assert.rejects(f.service.generateTaskMedia('task-a', requested))
      if (scenario === 'reference-bytes' || scenario === 'reference-mime') {
        assert.equal(f.calls.length, 0)
        assert.equal(f.approvalRequests.length, 0)
      } else assert.ok(f.calls.length > 0)
    })
  }

  it('preserves the body and counts the prefix against the real prompt UTF-16 limit before network activity', async () => {
    const f = await realFixture({ billingStatus: 'SETTLED' })
    const budget = 4000 - GENERATE_PREFIX.length
    const creativeBrief = '😀'.repeat(Math.floor(budget / 2)) + 'x'.repeat(budget % 2)
    await assert.rejects(f.service.generateTaskMedia('task-a', input({ profileId: 'image-prod', creativeBrief: creativeBrief + 'x' })), error => {
      assert.ok(error instanceof AppError)
      assert.equal(error.code, 'INVALID_ARGUMENT')
      assert.equal(error.details?.field, 'creativeBrief')
      assert.equal(error.details?.submissionState, 'not_submitted')
      return true
    })
    assert.equal(f.calls.length, 0)
    assert.deepEqual(f.approvalRequests, [])
    const job = await f.service.generateTaskMedia('task-a', input({ profileId: 'image-prod', creativeBrief }))
    await f.service.waitForRun('task-a', job.runId)
    assert.equal(f.calls.find(call => call.path === '/requests')?.body?.creativeBrief, GENERATE_PREFIX + creativeBrief)
  })

  it('still blocks a duplicate of an unconfirmed image stored before the prefix was introduced', async () => {
    const f = await realFixture()
    const legacy = unconfirmedImage()
    const { parameters } = input({ profileId: 'image-prod' })
    legacy.input.parameters = parameters
    legacy.request.parameters = parameters
    await f.store.saveJob(owner, legacy)
    await assert.rejects(f.generate(), code('CONFLICT'))
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.approvalRequests, [])
    assert.deepEqual(await f.store.getJob(owner, legacy.taskId, legacy.jobId), legacy)
  })

  it('keeps an accepted download alive after the real SDK hands off its tool turn', { timeout: 20_000 }, async context => {
    const entered = deferred<void>(), release = deferred<void>()
    const f = await fixture({}, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
    const content = f.gateway.content.bind(f.gateway)
    context.mock.method(f.gateway, 'content', async (...args: Parameters<typeof content>) => {
      entered.resolve()
      await release.promise
      return content(...args)
    })
    let requests = 0
    const server = createServer((request, response) => {
      request.resume()
      request.on('end', () => {
        requests++
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const chunk = (delta: unknown, finishReason: string | null = null) => response.write(`data: ${JSON.stringify({
          id: 'media-handoff', object: 'chat.completion.chunk', created: 1, model: 'model-a',
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`)
        chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'generate-image', type: 'function',
          function: { name: 'media_generate_image', arguments: JSON.stringify({ creativeBrief: 'Product photograph', parameters: input().parameters }) } }] })
        chunk({}, 'tool_calls')
        response.end('data: [DONE]\n\n')
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const tools = await f.service.prepareRun({ taskId: 'task-a', runId: 'sdk-handoff', subscriptionId: f.employee.subscriptionId,
      employee: f.employee, toolPolicy: policy(), requestApproval: f.options.requestApproval })
    assert.ok(tools)
    let toolSignal: AbortSignal | undefined
    const worker = new PiTaskWorker({
      context: { taskId: 'task-a', runId: 'sdk-handoff', subscriptionId: f.employee.subscriptionId, modelId: 'model-a',
        gatewayUrl: `http://127.0.0.1:${address.port}/v1`, workspaceDir: f.directory,
        agentDir: join(f.directory, 'agent'), sessionDir: join(f.directory, 'sessions'), toolPolicy: policy(),
        mediaTools: { names: tools.names, execute: async (name, raw, signal) => {
          toolSignal = signal
          const result = await tools.execute(name, raw, signal)
          await entered.promise
          return result
        } } },
      runtime: { createSession: config => new PiCodingAgentAdapter().createSession({ ...config, mcpServers: [] }) },
      createTokenManager: () => ({ async initialize() {}, async getValidToken() { return 'local-fixture' }, stop() {} }),
      getRefreshToken: () => 'local-fixture', onAuthenticationRequired() {}, onApprovalRequest: async () => true, onEvent() {},
      shouldYieldAfterToolTurn: () => f.gateway.calls.submit.length > 0,
    })
    try {
      await worker.run('Generate a product image and leave saving to the host.')
      await entered.promise
      assert.equal(toolSignal?.aborted, true, 'The real SDK cancels its tool signal during handoff.')
      release.resolve()
      await f.service.waitForRun('task-a', 'sdk-handoff')
      const [job] = await f.store.listJobs(owner, 'task-a')
      assert.equal(job.saveStatus, 'SAVED')
      assert.equal(requests, 1)
      assert.equal(f.gateway.calls.submit.length, 1)
      assert.equal(f.gateway.calls.quote.length, 1)
    } finally {
      release.resolve()
      await worker.dispose()
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })

  for (const action of ['handoff', 'stopTask', 'stopAll'] as const) {
    it(`preserves the tracker cancellation owner during ${action}`, async context => {
      const entered = deferred<void>(), release = deferred<void>()
      const f = await fixture({}, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
      let downloadSignal: AbortSignal | undefined
      const content = f.gateway.content.bind(f.gateway)
      context.mock.method(f.gateway, 'content', async (...args: Parameters<typeof content>) => {
        downloadSignal = args[3]
        entered.resolve()
        await release.promise
        return content(...args)
      })
      const tools = await f.service.prepareRun({ taskId: 'task-a', runId: 'handoff', subscriptionId: f.employee.subscriptionId,
        employee: f.employee, toolPolicy: policy(), requestApproval: f.options.requestApproval })
      const toolController = new AbortController()
      const view = await tools!.execute('media_generate_image', { creativeBrief: 'Product photograph', parameters: input().parameters }, toolController.signal) as { jobId: string }
      await entered.promise
      toolController.abort()
      if (action === 'handoff') {
        assert.equal(downloadSignal?.aborted, false)
        release.resolve()
        await f.service.waitForRun('task-a', 'handoff')
        assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.saveStatus, 'SAVED')
      } else {
        if (action === 'stopTask') await f.service.stopTask('task-a')
        else await f.service.stopAll()
        assert.equal(downloadSignal?.aborted, true)
        release.resolve()
        const stopped = await f.store.getJob(owner, 'task-a', view.jobId)
        assert.equal(stopped?.saveStatus, 'SAVE_FAILED')
        assert.equal(stopped?.trackingStatus, action === 'stopAll' ? 'INTERRUPTED' : 'STOPPED')
        await f.service.retrySave('task-a', view.jobId)
        await f.service.waitForRun('task-a', 'handoff')
        assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.clientRequestId, stopped?.clientRequestId)
      }
      release.resolve()
      assert.equal(f.gateway.calls.submit.length, 1)
      assert.equal(f.gateway.calls.quote.length, 1)
    })
  }

  it('returns missing specs for ratio-only legacy tool input without applying advertised defaults', async () => {
    const f = await realFixture({ billingStatus: 'SETTLED' })
    const runtime = f.employee.media as { protocolVersion: number; profiles: { capabilities: Record<string, unknown> }[] }
    runtime.protocolVersion = 2
    Object.assign(runtime.profiles[0].capabilities, { qualities: ['medium'], defaultQuality: 'medium', defaultSize: '1024x1024' })
    const tools = await f.service.prepareRun({ taskId: 'task-a', runId: 'ratio-only', subscriptionId: f.employee.subscriptionId,
      employee: f.employee, toolPolicy: policy(), requestApproval: f.options.requestApproval })
    await assert.rejects(tools!.execute('media_generate_image', { creativeBrief: 'Wide product photo', parameters: { aspectRatio: '3:2' } }), code('MISSING_SPEC'))
    assert.deepEqual(f.calls, [])
  })
})

describe('MediaService authorization and request semantics', () => {
  it('edits from a completed task when the runtime default model has been retired', async () => {
    const f = await fixture({ getTask: async () => ({ subscriptionId: 'subscription-a', status: 'completed' }) })
    const directory = new EmployeeDirectory(async () => [{
      id: 'subscription-a', subscriptionId: 'subscription-a', employeeId: 'employee-a', name: 'Designer',
      status: 'ACTIVE', templateVersion: '1', template: { id: 'employee-a', name: 'Designer', avatar: null },
      allowedModels: ['current-model'], department: null, upgradeAvailable: false,
    }])
    const authorizer = new EmployeeAuthorizer({ getValidAccessToken: async () => 'mock-token', getMeta: () => owner }, directory,
      { prepare: async () => ({ skillPaths: [], skills: [] }), invalidate() {} }, 'mock://no-network', {
        getRuntime: async () => ({ manifestVersion: 1, subscriptionId: 'subscription-a', templateVersion: '1',
          employee: { id: 'employee-a', name: 'Designer', version: '1', maxSteps: 10 },
          runtime: { systemPrompt: 'Designer', modelId: 'old-template-model', allowedModels: ['retired-model', 'current-model'],
            media: MOCK_MEDIA_CAPABILITIES, skills: [] } }),
      })
    f.options.authorize = subscriptionId => authorizer.authorizeRuntime(subscriptionId)
    const selected = join(f.directory, 'reference.png')
    await writeFile(selected, MOCK_MEDIA_PNG)
    const [asset] = await f.service.importReferences('task-a', [selected])
    const view = await f.service.generateTaskMedia('task-a', input({ operation: 'edit', localAssetIds: [asset.localAssetId] }))
    await f.service.waitForRun('task-a', view.runId)
    assert.equal(f.gateway.calls.submit.length, 1)
    assert.equal(f.gateway.calls.submit[0].request.operation, 'edit')
    const saved = await f.service.getTaskMedia('task-a')
    assert.equal(saved.jobs[0].generationStatus, 'SUCCEEDED')
    assert.equal(saved.jobs[0].saveStatus, 'SAVED')
    assert.ok(saved.assets.some(output => output.source === 'output' && output.status === 'SAVED'))
  })

  it('offers original download recovery after a saved local image is deleted without generating again', async () => {
    const f = await fixture({}, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
    const generated = await f.service.generateTaskMedia('task-a', input())
    await f.service.waitForRun('task-a', generated.runId)
    const [asset] = await f.store.listAssets(owner, 'task-a')
    await rm(join(new ScopePath(f.root).mediaRoot(owner, 'task-a'), asset.relativePath))
    const missing = (await f.service.getTaskMedia('task-a')).jobs[0]
    assert.equal(missing.assets[0].status, 'MISSING')
    assert.equal(missing.saveStatus, 'MISSING')
    assert.equal(mediaJobActions(missing, false).retrySave, true)
    await f.service.retrySave('task-a', generated.jobId)
    await waitUntil(async () => (await f.service.getTaskMedia('task-a')).jobs[0].saveStatus === 'SAVED')
    assert.equal(f.gateway.calls.submit.length, 1)
    assert.equal(f.gateway.calls.quote.length, 1)
    assert.deepEqual(await f.store.readAsset(owner, 'task-a', asset.localAssetId), MOCK_MEDIA_PNG)
  })

  for (const damage of ['missing', 'corrupt'] as const) it('automatically restores ' + damage + ' image bytes from the original job in arrangement mode', async () => {
    const f = await fixture({}, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
    const generated = await f.service.generateTaskMedia('task-a', input())
    await f.service.waitForRun('task-a', generated.runId)
    const [asset] = await f.store.listAssets(owner, 'task-a')
    const path = join(new ScopePath(f.root).mediaRoot(owner, 'task-a'), asset.relativePath)
    if (damage === 'missing') await rm(path)
    else await writeFile(path, 'broken image')
    await f.service.waitForRun('task-a', generated.runId, { recoverOriginal: true })
    assert.deepEqual(await f.store.readAsset(owner, 'task-a', asset.localAssetId), MOCK_MEDIA_PNG)
    assert.equal(f.gateway.calls.submit.length, 1)
    assert.equal(f.gateway.calls.quote.length, 1)
  })

  it('rechecks authoritative cancellation permission after waiting for approval', async () => {
    const approval = deferred<boolean>()
    const entered = deferred<void>()
    const f = await fixture({ requestApproval: async () => { entered.resolve(); return approval.promise } })
    const job = await pendingJob(f)
    job.recovery = { canQuery: true, canCancel: true, canDownload: false }
    await f.store.saveJob(owner, job)
    const cancelling = f.service.cancel('task-a', job.jobId, true)
    const rejected = assert.rejects(cancelling, code('INVALID_STATE'))
    await entered.promise
    job.recovery.canCancel = false
    await f.store.saveJob(owner, job)
    approval.resolve(true)
    await rejected
    assert.equal(f.gateway.calls.cancel.length, 0)
  })

  it('preserves the legacy gateway hash including local aspect ratio and quality semantics', async () => {
    const f = await fixture({}, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
    const view = await f.service.generateTaskMedia('task-a', input())
    await f.service.waitForRun('task-a', view.runId)
    const quoted = f.gateway.calls.quote[0].request
    assert.equal(quoted.requestHash, createHash('sha256').update(JSON.stringify({ profileId: quoted.profileId,
      configVersion: quoted.configVersion, operation: quoted.operation, referenceHashes: quoted.referenceHashes,
      creativeBrief: quoted.creativeBrief, parameters: quoted.parameters })).digest('hex'))
  })

  it('uploads selected references automatically and binds them to the SEP quote', async () => {
    const gateway = new MockMediaGateway({ initialStatus: 'SUCCEEDED' })
    Object.assign(gateway, { quoteRequiresUploadedReferences: true })
    const f = await fixture({ requestApproval: async () => assert.fail('Must not request approval') }, gateway)
    const selected = join(f.directory, 'reference.png')
    await writeFile(selected, MOCK_MEDIA_PNG)
    const [asset] = await f.service.importReferences('task-a', [selected])
    const view = await f.service.generateTaskMedia('task-a', input({ operation: 'edit', localAssetIds: [asset.localAssetId], parameters: { aspectRatio: '1:1', size: '1024x1024', count: 1, quality: 'medium' } }))
    await f.service.waitForRun('task-a', view.runId)
    assert.equal(gateway.calls.uploadReference.length, 1)
    const quoted = gateway.calls.quote[0].request
    assert.equal(quoted.referenceIds.length, 1)
    assert.deepEqual(quoted.referenceIds, gateway.calls.submit[0].request.referenceIds)
    assert.equal(quoted.requestHash, realMediaSemanticHash(quoted))
    assert.equal(quoted.creativeBrief, EDIT_PREFIX + input().creativeBrief)
    assert.equal(gateway.calls.submit[0].request.creativeBrief, quoted.creativeBrief)
    const stored = (await f.store.getJob(owner, 'task-a', view.jobId))!
    assert.equal(stored.request.creativeBrief, quoted.creativeBrief)
    const repeated = await f.service.redo('task-a', view.jobId)
    await f.service.waitForRun('task-a', repeated.runId)
    assert.equal(gateway.calls.quote[1].request.creativeBrief, quoted.creativeBrief, 'Redo must not stack mode prefixes.')
    assert.equal(gateway.calls.submit[1].request.creativeBrief, quoted.creativeBrief)
  })

  it('does not upload or quote if image generation is disallowed', async () => {
    const gateway = new MockMediaGateway()
    Object.assign(gateway, { quoteRequiresUploadedReferences: true })
    const f = await fixture({ policy: async () => policy('read-only') }, gateway)
    const selected = join(f.directory, 'reference.png')
    await writeFile(selected, MOCK_MEDIA_PNG)
    const [asset] = await f.service.importReferences('task-a', [selected])
    await assert.rejects(f.service.generateTaskMedia('task-a', input({ operation: 'edit', localAssetIds: [asset.localAssetId], parameters: { aspectRatio: '1:1', size: '1024x1024', count: 1, quality: 'medium' } })), code('PERMISSION_DENIED'))
    assert.equal(gateway.calls.uploadReference.length, 0)
    assert.equal(gateway.calls.quote.length, 0)
    assert.equal(gateway.calls.submit.length, 0)
  })

  it('uploads an image and submits the valid paid quote without requesting approval', async () => {
    const gateway = new MockMediaGateway({ quote: { amount: '1.250000', currency: 'CNY' } })
    Object.assign(gateway, { quoteRequiresUploadedReferences: true })
    const f = await fixture({}, gateway)
    const selected = join(f.directory, 'reference.png')
    await writeFile(selected, MOCK_MEDIA_PNG)
    const [asset] = await f.service.importReferences('task-a', [selected])
    const view = await f.service.generateTaskMedia('task-a', input({ operation: 'edit', localAssetIds: [asset.localAssetId],
      parameters: { aspectRatio: '1:1', size: '1024x1024', count: 1, quality: 'medium' } }))
    await f.service.waitForRun('task-a', view.runId)
    assert.equal(gateway.calls.uploadReference.length, 1)
    assert.equal(gateway.calls.quote.length, 1)
    assert.equal(f.approvalRequests.length, 0)
    assert.equal(gateway.calls.submit.length, 1)
    assert.equal(gateway.calls.submit[0].request.quoteId, (await f.store.getJob(owner, 'task-a', view.jobId))?.quote.quoteId)
  })

  it('does not submit after uploaded references receive a denied SEP budget', async () => {
    const gateway = new MockMediaGateway({ quote: { budgetAuthorized: false } })
    Object.assign(gateway, { quoteRequiresUploadedReferences: true })
    const f = await fixture({}, gateway)
    const selected = join(f.directory, 'reference.png')
    await writeFile(selected, MOCK_MEDIA_PNG)
    const [asset] = await f.service.importReferences('task-a', [selected])
    await assert.rejects(f.service.generateTaskMedia('task-a', input({ operation: 'edit', localAssetIds: [asset.localAssetId], parameters: { aspectRatio: '1:1', size: '1024x1024', count: 1, quality: 'medium' } })), code('PERMISSION_DENIED'))
    assert.equal(gateway.calls.uploadReference.length, 1)
    assert.equal(gateway.calls.quote.length, 1)
    assert.equal(gateway.calls.submit.length, 0)
    assert.deepEqual(await f.store.listJobs(owner), [])
  })

  it('persists authoritative UNKNOWN recovery flags and stops querying without enabling redo', async context => {
    const gateway = new MockMediaGateway()
    const original = gateway.submit.bind(gateway)
    context.mock.method(gateway, 'submit', async (...args: Parameters<typeof gateway.submit>) => ({
      ...await original(...args), status: 'SUBMISSION_UNKNOWN' as const, pollAfterMs: null,
      recovery: { canQuery: false, canCancel: false, canDownload: false }, errorCode: 'SUBMISSION_UNKNOWN', outputErrors: [],
    }))
    const f = await fixture({}, gateway)
    const view = await f.service.generateTaskMedia('task-a', input())
    await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus === 'STOPPED')
    await f.service.resume('task-a', view.jobId)
    await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus === 'STOPPED')
    const restored = await new MediaStore(f.root).getJob(owner, 'task-a', view.jobId)
    assert.equal(restored?.generationStatus, 'SUBMISSION_UNKNOWN')
    assert.deepEqual(restored?.recovery, { canQuery: false, canCancel: false, canDownload: false })
    assert.equal(restored?.errorCode, 'SUBMISSION_UNKNOWN')
    assert.equal(gateway.calls.getReceipt.length, 0)
    await assert.rejects(f.service.redo('task-a', view.jobId), code('INVALID_STATE'))
    await assert.rejects(f.service.cancel('task-a', view.jobId, true), code('INVALID_STATE'))
    assert.equal(gateway.calls.submit.length, 1)
  })

  it('identifies a missing production SEP gateway on read without issuing authorization requests', async () => {
    let authorizationCalls = 0
    const f = await fixture({ gateway: undefined, authorize: async () => { authorizationCalls++; return null } })
    const view = await f.service.getTaskMedia('task-a')
    assert.equal(view.capabilities, null)
    assert.match(view.unavailableReason!, /SEP 图片执行接口尚未接通/)
    assert.equal(authorizationCalls, 0)
    assert.equal(f.gateway.calls.submit.length, 0)
  })

  it('keeps configured but disabled SEP runtime non-executable even with a gateway injected', async () => {
    const sepFixtures: { media: unknown }[] = JSON.parse(readFileSync(
      new URL('../common/platform/fixtures/sep-media-runtime-v1.json', import.meta.url), 'utf8',
    ))
    const f = await fixture()
    f.employee.media = sepFixtures[1].media
    assert.equal((await f.service.getTaskMedia('task-a')).capabilities, null)
    await assert.rejects(f.service.generateTaskMedia('task-a', input()), code('SERVICE_UNAVAILABLE'))
    assert.equal(f.gateway.calls.quote.length, 0)
    assert.equal(f.gateway.calls.submit.length, 0)
    assert.equal(f.gateway.calls.uploadReference.length, 0)
  })

  it('uses a deterministic valid PNG fixture with matching chunks, pixels and sha256', () => {
    assert.deepEqual(inspectMediaImage(MOCK_MEDIA_PNG), { mime: 'image/png', width: 1, height: 1, size: MOCK_MEDIA_PNG.length })
    assert.equal(createHash('sha256').update(MOCK_MEDIA_PNG).digest('hex'), MOCK_MEDIA_PNG_SHA256)
    for (let offset = 8; offset < MOCK_MEDIA_PNG.length;) {
      const length = MOCK_MEDIA_PNG.readUInt32BE(offset)
      const chunk = MOCK_MEDIA_PNG.subarray(offset + 4, offset + 8 + length)
      let crc = 0xffffffff
      for (const byte of chunk) {
        crc ^= byte
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
      }
      assert.equal(MOCK_MEDIA_PNG.readUInt32BE(offset + 8 + length), (crc ^ 0xffffffff) >>> 0)
      if (chunk.toString('ascii', 0, 4) === 'IDAT') assert.deepEqual(inflateSync(chunk.subarray(4)), Buffer.from([1, 255, 255]))
      offset += 12 + length
    }
  })

  it('returns mock capabilities and degrades cleanly when the employee has no media capability', async () => {
    const f = await fixture()
    assert.deepEqual((await f.service.getTaskMedia('task-a')).capabilities, MOCK_MEDIA_CAPABILITIES)
    f.employee.media = undefined
    await f.service.stopAll()
    const view = await f.service.getTaskMedia('task-a')
    assert.equal(view.capabilities, null)
    assert.ok(view.unavailableReason)
    await assert.rejects(f.service.generateTaskMedia('task-a', input()), code('SERVICE_UNAVAILABLE'))
    assert.equal(f.gateway.calls.submit.length, 0)
  })

  it('blocks auto-approved requests whose quote lacks budget or platform authorization', async () => {
    for (const quote of [{ budgetAuthorized: false }, { authorized: false }, { expiresAt: 1 }, { requestHash: 'b'.repeat(64) },
      { status: 'unavailable' as const, amount: null, currency: null, allowUnknownCost: false }]) {
      const f = await fixture({ policy: async () => policy() }, new MockMediaGateway({ quote }))
      await assert.rejects(f.service.generateTaskMedia('task-a', input()), code('PERMISSION_DENIED'))
      assert.equal(f.gateway.calls.submit.length, 0)
      assert.equal(f.gateway.calls.uploadReference.length, 0)
      assert.equal(f.approvalRequests.length, 0)
      assert.deepEqual(await f.store.listJobs(owner), [])
    }
  })

  for (const mode of ['manual', 'automatic'] as const) {
    const selectedPolicy = policy('full-local', mode === 'manual' ? 'confirm-each' : 'auto-approve')

    it(`blocks unavailable prices in ${mode} mode even when legacy allowUnknownCost is true`, async () => {
      for (const allowUnknownCost of [false, true]) {
        for (const price of [{ amount: null, currency: null }, { amount: '1.25', currency: 'CNY' }]) {
          const f = await fixture({ policy: async () => selectedPolicy }, new MockMediaGateway({
            quote: { status: 'unavailable', ...price, allowUnknownCost },
          }))
          await assert.rejects(f.service.generateTaskMedia('task-a', input()), code('PERMISSION_DENIED'))
          assert.equal(f.gateway.calls.quote.length, 1)
          assert.equal(f.gateway.calls.submit.length, 0)
          assert.equal(f.gateway.calls.uploadReference.length, 0)
          assert.equal(f.approvalRequests.length, 0)
          assert.deepEqual(await f.store.listJobs(owner), [])
        }
      }
    })

    it(`blocks invalid quoted amounts and currencies before ${mode} approval or submission`, async () => {
      for (const price of [
        { amount: null }, { amount: '' }, { amount: '-1' }, { amount: 'NaN' },
        { amount: '1e3' }, { amount: '9'.repeat(101) },
        { currency: null }, { currency: '' }, { currency: ' \t ' },
      ]) {
        const f = await fixture({ policy: async () => selectedPolicy }, new MockMediaGateway({
          quote: { status: 'quoted', allowUnknownCost: true, ...price },
        }))
        await assert.rejects(f.service.generateTaskMedia('task-a', input()))
        assert.equal(f.gateway.calls.quote.length, 1)
        assert.equal(f.gateway.calls.submit.length, 0)
        assert.equal(f.gateway.calls.uploadReference.length, 0)
        assert.equal(f.approvalRequests.length, 0)
        assert.deepEqual(await f.store.listJobs(owner), [])
      }
    })

    it(`submits valid quoted prices in ${mode} mode while retaining legacy quote fields`, async () => {
      for (const amount of ['0', '1.25']) {
        for (const allowUnknownCost of [false, true]) {
          const f = await fixture({ policy: async () => selectedPolicy }, new MockMediaGateway({
            quote: { status: 'quoted', amount, currency: 'CNY', allowUnknownCost },
          }))
          const view = await f.service.generateTaskMedia('task-a', input())
          await f.service.waitForRun('task-a', view.runId)
          assert.equal(f.gateway.calls.quote.length, 1)
          assert.equal(f.gateway.calls.submit.length, 1)
          assert.equal(f.approvalRequests.length, 0)
          const job = await f.store.getJob(owner, 'task-a', view.jobId)
          assert.equal(job?.approval, 'automatic')
          assert.equal(job?.generationStatus, 'SUCCEEDED')
          assert.equal(job?.quote.amount, amount)
          assert.equal(job?.quote.currency, 'CNY')
          assert.equal(job?.quote.allowUnknownCost, allowUnknownCost)
        }
      }
    })
  }

  it('submits automatically after a valid quote under all allowed policies', async () => {
    for (const selectedPolicy of [{ ...policy('workspace-edit'), allowedTools: ['media_generate_image'] }, policy('full-local', 'confirm-each')]) {
      const f = await fixture({ policy: async () => selectedPolicy })
      const view = await f.service.generateTaskMedia('task-a', input())
      await f.service.waitForRun('task-a', view.runId)
      assert.equal(f.approvalRequests.length, 0)
      assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.approval, 'automatic')
    }
    const automatic = await fixture({ policy: async () => policy() })
    const view = await automatic.service.generateTaskMedia('task-a', input())
    await automatic.service.waitForRun('task-a', view.runId)
    assert.equal(automatic.approvalRequests.length, 0)
    assert.equal((await automatic.store.getJob(owner, 'task-a', view.jobId))?.approval, 'automatic')
  })

  it('blocks read-only and tools not included in a restricted policy before quote or approval', async () => {
    for (const selectedPolicy of [policy('read-only'), { ...policy('read-only'), allowedTools: ['media_generate_image'] }, policy('workspace-edit')]) {
      const f = await fixture({ policy: async () => selectedPolicy })
      await assert.rejects(f.service.generateTaskMedia('task-a', input()), code('PERMISSION_DENIED'))
      assert.equal(f.gateway.calls.quote.length, 0)
      assert.equal(f.gateway.calls.submit.length, 0)
      assert.equal(f.approvalRequests.length, 0)
    }
  })

  it('bounds a stalled quote operation without performing a submission', async () => {
    const gateway = new MockMediaGateway()
    gateway.quote = () => new Promise(() => undefined)
    const f = await fixture({ operationTimeoutMs: 15 }, gateway)
    // AbortSignal.timeout is unref'ed; keep this isolated test alive while awaiting it.
    const timer = setTimeout(() => undefined, 100)
    try { await assert.rejects(f.service.generateTaskMedia('task-a', input())) } finally { clearTimeout(timer) }
    assert.equal(f.gateway.calls.submit.length, 0)
    assert.deepEqual(await f.store.listJobs(owner), [])
  })

  it('re-quotes once when the initial quote is expired and submits with the original request identity', async context => {
    const gateway = new MockMediaGateway()
    let quotes = 0
    context.mock.method(gateway, 'quote', async (_subscriptionId: string, request: Parameters<MockMediaGateway['quote']>[1], signal: AbortSignal) => {
      signal.throwIfAborted()
      quotes++
      return { quoteId: `quote-${quotes}`, requestHash: request.requestHash, expiresAt: quotes === 1 ? Date.now() - 1 : Date.now() + 60_000,
        status: 'quoted' as const, amount: '0', currency: 'MOCK', authorized: true, budgetAuthorized: true, allowUnknownCost: false }
    })
    let approvals = 0
    const f = await fixture({ requestApproval: async () => { approvals++; return true } }, gateway)
    const view = await f.service.generateTaskMedia('task-a', input())
    await f.service.waitForRun('task-a', view.runId)
    assert.equal(quotes, 2)
    assert.equal(approvals, 0)
    assert.equal(gateway.calls.submit.length, 1)
    assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.quote.quoteId, 'quote-2')
  })

  it('validates the refreshed quote when price or currency changes', async context => {
    const gateway = new MockMediaGateway()
    let quotes = 0
    context.mock.method(gateway, 'quote', async (_subscriptionId: string, request: Parameters<MockMediaGateway['quote']>[1], signal: AbortSignal) => {
      signal.throwIfAborted()
      quotes++
      return { quoteId: `quote-${quotes}`, requestHash: request.requestHash, expiresAt: quotes === 1 ? Date.now() - 1 : Date.now() + 60_000,
        status: 'quoted' as const, amount: quotes === 1 ? '0' : '1', currency: quotes === 1 ? 'MOCK' : 'CNY', authorized: true, budgetAuthorized: true, allowUnknownCost: false }
    })
    let approvals = 0
    const f = await fixture({ requestApproval: async () => { approvals++; return true } }, gateway)
    const view = await f.service.generateTaskMedia('task-a', input())
    await f.service.waitForRun('task-a', view.runId)
    assert.equal(quotes, 2)
    assert.equal(approvals, 0)
    assert.equal(gateway.calls.submit.length, 1)
  })

  it('does not retry indefinitely when the replacement quote is already expired', async context => {
    const gateway = new MockMediaGateway()
    let quotes = 0
    context.mock.method(gateway, 'quote', async (_subscriptionId: string, request: Parameters<MockMediaGateway['quote']>[1], signal: AbortSignal) => {
      signal.throwIfAborted()
      quotes++
      return { quoteId: `quote-${quotes}`, requestHash: request.requestHash, expiresAt: Date.now() - 1,
        status: 'quoted' as const, amount: '0', currency: 'MOCK', authorized: true, budgetAuthorized: true, allowUnknownCost: false }
    })
    const f = await fixture({ requestApproval: async () => true }, gateway)
    await assert.rejects(f.service.generateTaskMedia('task-a', input()), code('PERMISSION_DENIED'))
    assert.equal(quotes, 2)
    assert.equal(gateway.calls.submit.length, 0)
  })

  it('hashes semantic parameters, configuration and reference content rather than quote/request/run IDs', async () => {
    const f = await fixture({ policy: async () => policy() }, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
    const selected = join(f.directory, 'reference.png')
    await writeFile(selected, MOCK_MEDIA_PNG)
    const [a] = await f.service.importReferences('task-a', [selected])
    const [b] = await f.service.importReferences('task-b', [selected])
    const first = await f.service.generateTaskMedia('task-a', input({ operation: 'edit', localAssetIds: [a.localAssetId] }))
    await f.service.waitForRun('task-a', first.runId)
    const second = await f.service.generateTaskMedia('task-b', input({ parameters: { count: 1, aspectRatio: '1:1', size: 'small', quality: 'standard' }, operation: 'edit', localAssetIds: [b.localAssetId] }))
    await f.service.waitForRun('task-b', second.runId)
    const [requestA, requestB] = f.gateway.calls.submit.map(call => call.request)
    assert.equal(requestA.requestHash, requestB.requestHash)
    assert.notEqual(requestA.clientRequestId, requestB.clientRequestId)
    assert.notEqual(requestA.quoteId, requestB.quoteId)
    assert.notEqual(first.runId, second.runId)
    assert.deepEqual(requestA.referenceHashes, [MOCK_MEDIA_PNG_SHA256])
    assert.deepEqual(f.gateway.calls.quote[0].request.referenceIds, [])
    const changed = await f.service.generateTaskMedia('task-a', input({ creativeBrief: 'Different product photograph' }))
    await f.service.waitForRun('task-a', changed.runId)
    assert.notEqual(f.gateway.calls.submit[2].request.requestHash, requestA.requestHash)
    const changedCount = await f.service.generateTaskMedia('task-a', input({ parameters: { aspectRatio: '1:1', count: 2, size: 'small', quality: 'standard' } }))
    await f.service.waitForRun('task-a', changedCount.runId)
    assert.notEqual(f.gateway.calls.submit[3].request.requestHash, f.gateway.calls.submit[2].request.requestHash)
    const changedCapabilities = structuredClone(MOCK_MEDIA_CAPABILITIES)
    changedCapabilities.profiles[0].configVersion = 'mock-v2'
    f.employee.media = changedCapabilities
    const changedConfig = await f.service.generateTaskMedia('task-a', input({ parameters: { aspectRatio: '1:1', count: 2 } }))
    await f.service.waitForRun('task-a', changedConfig.runId)
    assert.notEqual(f.gateway.calls.submit[4].request.requestHash, f.gateway.calls.submit[3].request.requestHash)
  })

  it('rejects unknown fields, cross-task assets, unsupported parameters and duplicate references before quote', async () => {
    const f = await fixture()
    const selected = join(f.directory, 'reference.png')
    await writeFile(selected, MOCK_MEDIA_PNG)
    const [asset] = await f.service.importReferences('task-b', [selected])
    for (const invalid of [input({ profileId: 'unknown' }), input({ operation: 'edit' }), input({ parameters: { aspectRatio: '4:3', count: 1 } }),
      input({ parameters: { aspectRatio: '1:1', count: 5 } }), input({ parameters: { aspectRatio: '1:1', count: 1, quality: 'arbitrary' } }),
      input({ localAssetIds: [asset.localAssetId] }), input({ localAssetIds: [asset.localAssetId, asset.localAssetId] }), { ...input(), upstreamUrl: 'https://untrusted.invalid' }]) {
      await assert.rejects(f.service.generateTaskMedia('task-a', invalid))
    }
    assert.equal(f.gateway.calls.quote.length, 0)
    assert.equal(f.gateway.calls.submit.length, 0)
  })
})

describe('MediaService local delivery and original-request recovery', () => {
  for (const authCode of ['AUTH_REQUIRED', 'PERMISSION_DENIED'] as const) {
    it(`pauses all downloads on ${authCode} and resumes only the original outputs`, async context => {
      const f = await fixture({}, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
      const content = f.gateway.content.bind(f.gateway)
      let attempted = 0
      const stub = context.mock.method(f.gateway, 'content', async () => { attempted++; throw new AppError(authCode) })
      const view = await f.service.generateTaskMedia('task-a', input({ parameters: { aspectRatio: '1:1', count: 2 } }))
      await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus === 'AUTH_REQUIRED')
      assert.equal(attempted, 1)
      const blocked = await f.store.getJob(owner, 'task-a', view.jobId)
      assert.equal(blocked?.saveStatus, 'SAVE_FAILED')
      assert.match(blocked!.error!, /读取授权/)
      stub.mock.restore()
      context.mock.method(f.gateway, 'content', content)
      await f.service.retrySave('task-a', view.jobId)
      await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.saveStatus === 'SAVED')
      assert.equal(f.gateway.calls.submit.length, 1)
      assert.equal(f.gateway.calls.quote.length, 1)
      assert.equal((await f.store.listAssets(owner, 'task-a')).length, 2)
    })
  }

  for (const [error, code] of [[new Error('Request timed out.'), 'NETWORK_TIMEOUT'], [Object.assign(new Error('private network detail'), { code: 'ECONNRESET' }), 'NETWORK_ERROR']] as const) {
    it(`projects ${code} after exhausted original image queries without resubmitting`, async context => {
      const f = await fixture({}, new MockMediaGateway({ initialStatus: 'QUEUED' }))
      context.mock.method(f.gateway, 'getReceipt', async () => { throw error })
      const view = await f.service.generateTaskMedia('task-a', input())
      await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus === 'STOPPED')
      const [job] = (await f.service.getTaskMedia('task-a')).jobs
      assert.equal(job.error, code)
      assert.equal(f.gateway.calls.submit.length, 1)
      assert.equal(f.gateway.calls.quote.length, 1)
    })
  }

  it('labels expired unsaved outputs and disables ineffective save/recovery actions without losing successful history', async context => {
    const f = await fixture({}, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
    const submit = f.gateway.submit.bind(f.gateway)
    context.mock.method(f.gateway, 'submit', async (...args: Parameters<typeof f.gateway.submit>) => {
      const receipt = await submit(...args)
      return { ...receipt, outputs: receipt.outputs.map(output => ({ ...output, expiresAt: 1 })) }
    })
    const view = await f.service.generateTaskMedia('task-a', input())
    await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus === 'STOPPED')
    const [restored] = (await f.service.getTaskMedia('task-a')).jobs
    assert.equal(restored.generationStatus, 'SUCCEEDED')
    assert.equal(restored.saveStatus, 'SAVE_FAILED')
    assert.equal(restored.error, 'RESULT_EXPIRED')
    assert.equal(restored.canRetrySave, false)
    assert.equal(restored.canResumeTracking, false)
    assert.equal(f.gateway.calls.content.length, 0)
  })

  it('persists the complete employee, approved and installed skills, and model configuration for a run', async () => {
    const f = await fixture()
    f.employee.runtimeSnapshot = {
      manifestVersion: 1, subscriptionId: f.employee.subscriptionId, ...owner,
      employeeId: 'employee-a', templateVersion: 'template-1', employeeVersion: 'employee-2', maxSteps: 20,
      systemPrompt: f.employee.systemPrompt!, modelId: 'model-a', allowedModels: ['model-a', 'model-b'],
      approvedSkills: [{ capabilityId: 'product', name: 'Product', description: null, versionId: 'approved-1', version: '1', content: 'Approved contents' }],
      skills: [{ capabilityId: 'product', versionId: 'local-1', baseSkillVersionId: 'approved-1', version: '2', source: 'owner-local',
        name: 'product', description: 'Actual product skill', content: 'Installed contents', path: '/local/skills/product/SKILL.md', sha256: 'c'.repeat(64) }],
    }
    const expected = structuredClone(f.employee.runtimeSnapshot)
    const view = await f.service.generateTaskMedia('task-a', input())
    await f.service.waitForRun('task-a', view.runId)
    const saved = await new MediaStore(f.root).getSnapshot(owner, 'task-a', view.runId)
    assert.deepEqual(saved?.runtimeSnapshot, expected)
    assert.deepEqual(saved?.skills, [{ path: '/local/skills/product/SKILL.md', sha256: 'c'.repeat(64), version: '2' }])
    f.employee.runtimeSnapshot = { ...expected, modelId: 'model-b', skills: [] }
    assert.deepEqual((await f.store.getSnapshot(owner, 'task-a', view.runId))?.runtimeSnapshot, expected)
  })

  it('delivers validated PNG files and returns sanitized views without local paths or request details', async () => {
    const f = await fixture()
    const view = await f.service.generateTaskMedia('task-a', input())
    await f.service.waitForRun('task-a', view.runId)
    const task = await f.service.getTaskMedia('task-a')
    assert.equal(task.jobs[0].generationStatus, 'SUCCEEDED')
    assert.equal(task.jobs[0].saveStatus, 'SAVED')
    assert.equal(task.assets.length, 1)
    assert.equal(task.assets[0].mime, 'image/png')
    assert.equal(f.gateway.calls.submit.length, 1)
    assert.equal(f.gateway.calls.content.length, 1)
    const preview = await f.service.preview('task-a', task.assets[0].localAssetId)
    assert.equal(preview.mime, 'image/png')
    assert.deepEqual(preview.bytes, MOCK_MEDIA_PNG)
    const exported = join(f.directory, 'export.png')
    await f.service.export('task-a', task.assets[0].localAssetId, exported)
    assert.deepEqual(await readFile(exported), MOCK_MEDIA_PNG)
    for (const field of ['relativePath', 'owner', 'requestHash', 'clientRequestId', 'quoteId', 'systemPrompt']) assert.ok(!JSON.stringify(task).includes(`"${field}"`))
    assert.ok(!JSON.stringify(task).includes(f.directory))
    assert.ok(await f.store.getSnapshot(owner, 'task-a', view.runId))
  })

  it('delivers saved images while billing is blocked and retains stable timings after reconciliation', async () => {
    const f = await realFixture({ billingStatus: 'RECONCILING' })
    const queryStarted = deferred<void>()
    const releaseQuery = deferred<void>()
    const gateway = f.options.gateway!
    const getReceipt = gateway.getReceipt.bind(gateway)
    gateway.getReceipt = async (...args) => {
      queryStarted.resolve()
      await releaseQuery.promise
      return getReceipt(...args)
    }
    try {
      const view = await f.generate()
      await Promise.race([queryStarted.promise, delay(1000).then(() => assert.fail('Billing query did not start.'))])
      await Promise.race([f.service.waitForRun('task-a', view.runId), delay(500).then(() => assert.fail('Saved image delivery waited for billing.'))])
      const first = (await f.store.getJob(owner, 'task-a', view.jobId))!
      assert.equal(first.billingStatus, 'RECONCILING')
      assert.equal(first.saveStatus, 'SAVED')
      assert.ok(first.providerWaitMs !== undefined && first.providerWaitMs >= 0)
      assert.ok(first.downloadMs !== undefined && first.downloadMs >= 0)
      f.state.billingStatus = 'SETTLED'
      releaseQuery.resolve()
      await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.billingStatus === 'SETTLED')
      const settled = (await f.store.getJob(owner, 'task-a', view.jobId))!
      assert.equal(settled.providerWaitMs, first.providerWaitMs)
      assert.equal(settled.downloadMs, first.downloadMs)
      assert.equal(f.calls.filter(call => call.path.endsWith('/content')).length, 1)
      assert.equal(f.calls.filter(call => call.path === '/requests' && call.method === 'POST').length, 1)
    } finally { releaseQuery.resolve() }
  })

  it('reports a failed image save and repairs it while the billing query is still pending', async context => {
    const f = await realFixture({ billingStatus: 'RECONCILING' })
    const started = deferred<void>(), release = deferred<void>()
    const gateway = f.options.gateway!
    const content = gateway.content.bind(gateway)
    const getReceipt = gateway.getReceipt.bind(gateway)
    const download = context.mock.method(gateway, 'content', async () => { throw new Error('test download failure') })
    context.mock.method(gateway, 'getReceipt', async (...args: Parameters<typeof getReceipt>) => {
      started.resolve()
      await release.promise
      return getReceipt(...args)
    })
    try {
      const view = await f.generate()
      await started.promise
      const deadline = AbortSignal.timeout(500)
      await assert.rejects(f.service.waitForRun('task-a', view.runId, { signal: deadline }), code('INVALID_STATE'))
      download.mock.mockImplementation(content)
      await Promise.all([f.service.retrySave('task-a', view.jobId), f.service.retrySave('task-a', view.jobId)])
      const saved = await f.store.getJob(owner, 'task-a', view.jobId)
      assert.equal(saved?.saveStatus, 'SAVED')
      assert.equal(saved?.billingStatus, 'RECONCILING')
      assert.equal(download.mock.callCount(), 2)
      f.state.billingStatus = 'SETTLED'
      release.resolve()
      await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.billingStatus === 'SETTLED')
      assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.saveStatus, 'SAVED')
      assert.equal(f.calls.filter(call => call.path === '/requests' && call.method === 'POST').length, 1)
    } finally { release.resolve() }
  })

  it('persists separate 429 cooldowns for original image queries and downloads', async context => {
    const f = await realFixture({ billingStatus: 'RECONCILING' })
    const gateway = f.options.gateway!
    const limited = () => new AppError('RATE_LIMITED', { diagnostic: { httpStatus: 429, headers: { 'retry-after': '60' } } })
    const downloads = context.mock.method(gateway, 'content', async () => { throw limited() })
    const queries = context.mock.method(gateway, 'getReceipt', async () => { throw limited() })
    const view = await f.generate()
    await waitUntil(async () => !!(await f.store.getJob(owner, 'task-a', view.jobId))?.queryRateLimit)
    const restoredStore = new MediaStore(f.root)
    const saved = await restoredStore.getJob(owner, 'task-a', view.jobId)
    assert.ok(saved?.queryRateLimit && saved.queryRateLimit.retryAt - Date.now() > 55_000)
    assert.ok(saved.downloadRateLimit && saved.downloadRateLimit.retryAt - Date.now() > 55_000)
    await f.service.stopAll()
    const restored = new MediaService({ ...f.options, store: restoredStore })
    services.push(restored)
    await assert.rejects(restored.resume('task-a', view.jobId), code('RATE_LIMITED'))
    await assert.rejects(restored.retrySave('task-a', view.jobId), code('RATE_LIMITED'))
    assert.equal(queries.mock.callCount(), 1)
    assert.equal(downloads.mock.callCount(), 1)
    assert.equal(f.calls.filter(call => call.path === '/requests' && call.method === 'POST').length, 1)
  })

  for (const mode of ['settled', 'billing-blocked', 'restart', 'stopTask', 'cancel', 'nonretryable'] as const) {
    it(`handles the deferred original image download: ${mode}`, { timeout: 8_000 }, async context => {
      const f = await realFixture({ billingStatus: mode === 'billing-blocked' ? 'RECONCILING' : 'SETTLED' })
      f.options.operationTimeoutMs = 4_000
      const gateway = f.options.gateway!, content = gateway.content.bind(gateway), getReceipt = gateway.getReceipt.bind(gateway)
      const inQuery = deferred<void>(), releaseQuery = deferred<void>()
      let retryAt = Infinity
      const times: number[] = []
      context.mock.method(gateway, 'content', async (...args: Parameters<typeof content>) => {
        times.push(Date.now())
        if (times.length === 1) throw new AppError('RATE_LIMITED', { diagnostic: {
          httpStatus: 429, headers: { 'retry-after': '1' }, retryable: mode !== 'nonretryable',
        } })
        assert.ok(Date.now() >= retryAt)
        return content(...args)
      })
      const query = context.mock.method(gateway, 'getReceipt', async (...args: Parameters<typeof getReceipt>) => {
        inQuery.resolve()
        await releaseQuery.promise
        return getReceipt(...args)
      })
      try {
        const view = await f.generate()
        const read = () => f.store.getJob(owner, 'task-a', view.jobId)
        const pending = (await read())!
        retryAt = pending.downloadRateLimit!.retryAt
        assert.equal(pending.saveStatus, 'SAVE_FAILED')
        if (mode !== 'nonretryable') {
          const controller = new AbortController()
          let settled = false
          const waiting = f.service.waitForRun('task-a', view.runId, { recoverOriginal: true, signal: controller.signal })
          void waiting.then(() => { settled = true }, () => { settled = true })
          await delay(50)
          assert.equal(settled, false, 'A provider cooldown must keep delivery pending')
          controller.abort()
          await assert.rejects(waiting)
        }
        if (mode === 'billing-blocked') await inQuery.promise
        else await waitUntil(async () => (await read())?.trackingStatus === 'STOPPED')
        if (mode === 'stopTask') await f.service.stopTask('task-a')
        if (mode === 'cancel') await f.service.cancel('task-a', view.jobId, false)
        let service = f.service
        if (['restart', 'stopTask', 'cancel'].includes(mode)) {
          await f.service.stopAll()
          if (mode === 'restart') await f.service.stopTask('task-a', { preserveDeferredDownloads: true })
          service = new MediaService({ ...f.options, store: new MediaStore(f.root) })
          services.push(service)
          await service.resumePending()
        }
        if (mode === 'billing-blocked') {
          // Keep reconciliation genuinely blocked beyond the download's deadline.
          f.state.billingStatus = 'SETTLED'
        } else {
          await assert.rejects(service.retrySave('task-a', view.jobId), code('RATE_LIMITED'))
        }
        assert.equal(times.length, 1)
        if (['stopTask', 'cancel', 'nonretryable'].includes(mode)) {
          await delay(Math.max(0, retryAt - Date.now()) + 100)
          assert.equal(times.length, 1)
          assert.equal((await read())?.saveStatus, 'SAVE_FAILED')
          await service.retrySave('task-a', view.jobId)
        }
        await waitUntil(async () => (await read())?.saveStatus === 'SAVED', 4_000)
        if (mode === 'billing-blocked') {
          assert.equal((await read())?.billingStatus, 'RECONCILING')
          releaseQuery.resolve()
          await waitUntil(async () => (await read())?.billingStatus === 'SETTLED')
        }
        assert.equal(query.mock.callCount(), mode === 'billing-blocked' ? 1 : 0)
        assert.equal(times.length, 2)
        assert.equal((await read())?.receiptId, pending.receiptId)
        assert.equal(f.calls.filter(call => call.path === '/requests' && call.method === 'POST').length, 1)
      } finally { releaseQuery.resolve() }
    })
  }

  it('automatically saves only the missing original images and serializes a competing manual retry', async context => {
    const f = await fixture({}, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
    const content = f.gateway.content.bind(f.gateway)
    const attempted: string[] = []
    const retryStarted = deferred<void>(), release = deferred<void>()
    context.mock.method(f.gateway, 'content', async (...args: Parameters<typeof content>) => {
      attempted.push(args[2])
      if (attempted.length === 2) throw new AppError('RATE_LIMITED', { diagnostic: { headers: { 'retry-after': '1' } } })
      if (attempted.length === 3) { retryStarted.resolve(); await release.promise }
      return content(...args)
    })
    try {
      const view = await f.service.generateTaskMedia('task-a', input({ parameters: { count: 2 } }))
      const read = () => f.store.getJob(owner, 'task-a', view.jobId)
      await waitUntil(async () => (await read())?.saveStatus === 'SAVE_FAILED')
      const keepAlive = delay(3_000).then(() => assert.fail('Deferred image download did not start.'))
      await Promise.race([retryStarted.promise, keepAlive])
      const manual = f.service.retrySave('task-a', view.jobId)
      release.resolve()
      await manual
      await waitUntil(async () => (await read())?.saveStatus === 'SAVED')
      assert.equal(attempted.length, 3)
      assert.notEqual(attempted[0], attempted[1])
      assert.equal(attempted[1], attempted[2])
      assert.equal(f.gateway.calls.submit.length, 1)
    } finally { release.resolve() }
  })

  for (const recovered of [false, true]) it(`reports image generation failure before billing settles${recovered ? ' after recovery' : ''}`, async () => {
    const f = await realFixture({ status: 'FAILED', billingStatus: 'RECONCILING' })
    const queryStarted = deferred<void>()
    const releaseQuery = deferred<void>()
    const gateway = f.options.gateway!
    const getReceipt = gateway.getReceipt.bind(gateway)
    gateway.getReceipt = async (...args) => {
      queryStarted.resolve()
      await releaseQuery.promise
      return getReceipt(...args)
    }
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      const view = await f.generate()
      await queryStarted.promise
      const runId = recovered ? 'recovered-run' : view.runId
      if (recovered) await f.service.prepareRun({ taskId: 'task-a', runId, subscriptionId: f.employee.subscriptionId,
        employee: f.employee, requestApproval: f.options.requestApproval, recoverJobIds: [view.jobId] })
      await Promise.race([
        assert.rejects(f.service.waitForRun('task-a', runId), code('INVALID_STATE')),
        new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error('Image failure waited for billing.')), 500) }),
      ])
      assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.billingStatus, 'RECONCILING')
      f.state.billingStatus = 'RELEASED'
      releaseQuery.resolve()
      await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.billingStatus === 'RELEASED')
      assert.equal(f.calls.filter(call => call.path === '/requests' && call.method === 'POST').length, 1)
    } finally { clearTimeout(deadline); releaseQuery.resolve() }
  })

  it('finds a lost submit response by its original request ID and never resubmits or changes the run', async () => {
    const f = await fixture({}, new MockMediaGateway({ submitResponseLost: true }))
    const view = await f.service.generateTaskMedia('task-a', input())
    await f.service.waitForRun('task-a', view.runId)
    const job = await f.store.getJob(owner, 'task-a', view.jobId)
    assert.equal(f.gateway.calls.submit.length, 1)
    assert.ok(f.gateway.calls.findReceipt.length > 0)
    assert.ok(f.gateway.calls.findReceipt.every(call => call.clientRequestId === f.gateway.calls.submit[0].request.clientRequestId))
    assert.equal(job?.clientRequestId, f.gateway.calls.submit[0].request.clientRequestId)
    assert.equal(job?.runId, view.runId)
    assert.equal(job?.generationStatus, 'SUCCEEDED')
    assert.equal(job?.saveStatus, 'SAVED')
  })

  it('stops bounded missing-receipt recovery without turning it into a second generation', async () => {
    const f = await fixture({}, new MockMediaGateway({ submitResponseLost: true, missingFinds: 100 }))
    const view = await f.service.generateTaskMedia('task-a', input())
    await assert.rejects(f.service.waitForRun('task-a', view.runId), code('INVALID_STATE'))
    const job = await f.store.getJob(owner, 'task-a', view.jobId)
    assert.equal(job?.generationStatus, 'SUBMISSION_UNKNOWN')
    assert.equal(job?.trackingStatus, 'STOPPED')
    assert.equal(f.gateway.calls.findReceipt.length, 3)
    assert.equal(f.gateway.calls.submit.length, 1)
    await assert.rejects(f.service.redo('task-a', view.jobId), code('INVALID_STATE'))
    await f.service.resume('task-a', view.jobId)
    await assert.rejects(f.service.waitForRun('task-a', view.runId))
    assert.equal(f.gateway.calls.submit.length, 1)
    assert.ok(f.gateway.calls.findReceipt.every(call => call.clientRequestId === job?.clientRequestId))
  })

  it('preserves image submit diagnostics on disk and public views during missing-receipt recovery', async context => {
    const f = await fixture({}, new MockMediaGateway({ missingFinds: 100 }))
    const diagnostic = { httpStatus: 502, source: 'upstream', code: 123, body: { error: { code: 123, message: 'Specific rejection',
      details: [{ width: 1300 }] }, sepDiagnostics: [{ stage: 'billing', message: 'Lookup failed' }] }, computeRequestId: 'compute-id' }
    let posts = 0
    context.mock.method(f.gateway, 'submit', async () => {
      posts++
      throw new AppError('SERVICE_UNAVAILABLE', { diagnostic, details: { businessCode: 'PROVIDER_OVERLOADED', stage: 'image-submit',
        requestId: 'req-image-persisted', statusCode: 503, source: 'upstream', upstreamMessage: 'Supplier account disabled', rawResponse: 'private raw body' } })
    })
    const first = await f.service.generateTaskMedia('task-a', input())
    assert.equal(first.error, 'SERVICE_UNAVAILABLE')
    assert.equal(first.failure?.businessCode, 'PROVIDER_OVERLOADED')
    await assert.rejects(f.service.waitForRun('task-a', first.runId))
    const restored = await new MediaStore(f.root).getJob(owner, 'task-a', first.jobId)
    assert.deepEqual(restored?.failure, first.failure)
    const view = (await f.service.getTaskMedia('task-a')).jobs.find(job => job.jobId === first.jobId)!
    assert.equal(view.generationStatus, 'SUBMISSION_UNKNOWN')
    assert.equal(view.failure?.requestId, 'req-image-persisted')
    assert.equal(view.failure?.httpStatus, 503)
    assert.equal(view.failure?.message, 'Supplier account disabled')
    assert.deepEqual(view.failure?.diagnostic, diagnostic)
    assert.doesNotMatch(JSON.stringify(view), /private raw body|rawResponse/)
    await f.service.resume('task-a', first.jobId)
    await assert.rejects(f.service.waitForRun('task-a', first.runId))
    assert.equal(posts, 1)
  })

  it('keeps the image submit cause after subsequent queries time out without submitting again', async context => {
    const f = await fixture({}, new MockMediaGateway({ submitResponseLost: true }))
    const submit = f.gateway.submit.bind(f.gateway)
    const post = context.mock.method(f.gateway, 'submit', async (...args: Parameters<typeof submit>) => {
      await submit(...args).catch(() => undefined)
      throw new AppError('SERVICE_UNAVAILABLE', { details: { source: 'upstream', businessCode: 'PROVIDER_ACCOUNT_DISABLED' } })
    })
    const query = context.mock.method(f.gateway, 'findReceipt', async () => { throw new DOMException('Query timed out', 'TimeoutError') })
    const first = await f.service.generateTaskMedia('task-a', input())
    await assert.rejects(f.service.waitForRun('task-a', first.runId))
    const restored = await new MediaStore(f.root).getJob(owner, 'task-a', first.jobId)
    assert.equal(restored?.failure?.stage, 'image-query')
    assert.equal(restored?.submissionFailure?.businessCode, 'PROVIDER_ACCOUNT_DISABLED')
    const view = (await f.service.getTaskMedia('task-a')).jobs[0]!
    assert.match(mediaIssueMessage(view, 'image')!, /提交结果尚未确认.*图片提交：生成供应商账号已停用.*图片查询：请求超时.*勿重复提交/)
    query.mock.restore()
    await f.service.resume('task-a', first.jobId)
    await f.service.waitForRun('task-a', first.runId)
    const confirmed = await f.store.getJob(owner, 'task-a', first.jobId)
    assert.equal(confirmed?.generationStatus, 'SUCCEEDED')
    assert.equal(confirmed?.submissionFailure, undefined)
    assert.equal(confirmed?.diagnosticErrors?.entries[0]?.stage, 'image-submit')
    assert.ok(confirmed?.diagnosticErrors?.entries.some(entry => entry.stage === 'image-query'))
    assert.equal(post.mock.callCount(), 1)
  })

  it('recovers NOT_SENT jobs as not submitted and never automatically generates them', async () => {
    const f = await fixture()
    await f.store.saveJob(owner, notSentJob())
    await f.service.resumePending()
    await waitUntil(async () => (await f.store.getJob(owner, 'task-a', 'not-sent-job'))?.trackingStatus === 'STOPPED')
    const restored = await f.store.getJob(owner, 'task-a', 'not-sent-job')
    assert.equal(restored?.submission, 'NOT_SENT')
    assert.equal(restored?.clientRequestId, 'original-request')
    assert.equal(restored?.runId, 'original-run')
    assert.match(restored?.error ?? '', /未提交/)
    assert.equal(f.gateway.calls.submit.length, 0)
    assert.equal(f.gateway.calls.findReceipt.length, 0)
    assert.equal(f.gateway.calls.getReceipt.length, 0)
  })

  it('drains every pending original request while limiting recovery to four activities', async () => {
    const f = await fixture({}, new MockMediaGateway({ initialStatus: 'QUEUED', pollStatuses: ['SUCCEEDED'] }))
    let active = 0, maximum = 0
    const overlap = deferred<void>()
    const original = f.gateway.getReceipt.bind(f.gateway)
    f.gateway.getReceipt = async (...args) => {
      active++; maximum = Math.max(maximum, active)
      if (active >= 2) overlap.resolve()
      try {
        await Promise.race([overlap.promise, delay(1000).then(() => assert.fail('Recovery did not start concurrent requests.'))])
        return await original(...args)
      } finally { active-- }
    }
    for (let i = 0; i < 7; i++) {
      const job = notSentJob()
      job.jobId = `recovery-${i}`; job.clientRequestId = `original-${i}`
      job.request = { ...job.request, clientRequestId: job.clientRequestId }
      const receipt = await f.gateway.submit(job.subscriptionId, job.request, new AbortController().signal)
      job.receiptId = receipt.receiptId; job.submission = 'RECEIPTED'
      job.generationStatus = 'QUEUED'; job.trackingStatus = 'INTERRUPTED'
      await f.store.saveJob(owner, job)
    }
    await f.service.resumePending()
    await waitUntil(async () => (await f.store.listJobs(owner)).every(job => job.saveStatus === 'SAVED' && job.trackingStatus === 'STOPPED'))
    assert.equal(f.gateway.calls.getReceipt.length, 7)
    assert.equal(f.gateway.calls.submit.length, 7)
    assert.ok(maximum > 1 && maximum <= 4)
  })

  it('retries failed saving of original outputs without generation, approval, quote or receipt mutation', async () => {
    const f = await fixture({}, new MockMediaGateway({ initialStatus: 'SUCCEEDED', contentFailures: 2 }))
    const view = await f.service.generateTaskMedia('task-a', input())
    await assert.rejects(f.service.waitForRun('task-a', view.runId))
    const before = await f.store.getJob(owner, 'task-a', view.jobId)
    assert.equal(before?.generationStatus, 'SUCCEEDED')
    assert.equal(before?.saveStatus, 'SAVE_FAILED')
    const paidCalls = { quote: f.gateway.calls.quote.length, submit: f.gateway.calls.submit.length, approval: f.approvalRequests.length }
    f.gateway.contentFailures = 0
    await f.service.retrySave('task-a', view.jobId)
    await f.service.waitForRun('task-a', view.runId)
    const after = await f.store.getJob(owner, 'task-a', view.jobId)
    assert.equal(after?.saveStatus, 'SAVED')
    assert.equal(after?.clientRequestId, before?.clientRequestId)
    assert.equal(after?.receiptId, before?.receiptId)
    assert.equal(after?.runId, before?.runId)
    assert.equal(after?.requestHash, before?.requestHash)
    assert.deepEqual({ quote: f.gateway.calls.quote.length, submit: f.gateway.calls.submit.length, approval: f.approvalRequests.length }, paidCalls)
    assert.equal((await f.store.listAssets(owner, 'task-a')).length, 1)
  })

  it('retries a failed filesystem save using the same original result', async context => {
    const f = await fixture({}, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
    const stub = context.mock.method(f.store, 'saveOutput', async () => { throw new Error('Mock disk full') })
    const view = await f.service.generateTaskMedia('task-a', input())
    await assert.rejects(f.service.waitForRun('task-a', view.runId))
    assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.saveStatus, 'SAVE_FAILED')
    stub.mock.restore()
    await f.service.retrySave('task-a', view.jobId)
    await f.service.waitForRun('task-a', view.runId)
    assert.equal(f.gateway.calls.submit.length, 1)
    assert.equal((await f.store.listAssets(owner, 'task-a')).length, 1)
  })

  it('does not downgrade an accepted receipt when persisting that receipt fails', async context => {
    for (const persistedBeforeError of [false, true]) {
      const f = await fixture({}, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
      const saveJob = f.store.saveJob.bind(f.store)
      let injected = false
      context.mock.method(f.store, 'saveJob', async (scope: TaskOwnerScope, job: LocalMediaJob) => {
        if (!injected && job.submission === 'RECEIPTED') {
          injected = true
          if (persistedBeforeError) await saveJob(scope, job)
          throw new Error('Mock receipt persistence failure')
        }
        assert.ok(!injected || job.generationStatus !== 'SUBMISSION_UNKNOWN', 'Accepted receipts must not become unknown submissions.')
        await saveJob(scope, job)
      })
      try { await f.service.generateTaskMedia('task-a', input()) } catch { /* Local persistence may reject delivery, but must retain receipt identity. */ }
      const [job] = await f.store.listJobs(owner, 'task-a')
      assert.equal(injected, true)
      assert.equal(job.submission, 'RECEIPTED')
      assert.equal(job.receiptId, 'mock-receipt-1')
      assert.equal(job.generationStatus, 'SUCCEEDED')
      await f.service.resume('task-a', job.jobId)
      await f.service.waitForRun('task-a', job.runId)
      assert.equal(f.gateway.calls.submit.length, 1)
      assert.equal(f.gateway.calls.findReceipt.length, 0)
      assert.equal((await f.store.getJob(owner, 'task-a', job.jobId))?.saveStatus, 'SAVED')
    }
  })

  it('preserves INTERRUPTED original requests across stopAll and resumes them after restart', async () => {
    const states = ['RUNNING'] as ('RUNNING' | 'SUCCEEDED')[]
    const f = await fixture({ pollFloorMs: 50 }, new MockMediaGateway({ pollStatuses: states }))
    const view = await f.service.generateTaskMedia('task-a', input())
    await f.service.stopAll()
    assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus, 'INTERRUPTED')
    states.splice(0, 1, 'SUCCEEDED')
    const restarted = new MediaService({ ...f.options, store: new MediaStore(f.root), pollFloorMs: 1 })
    services.push(restarted)
    await restarted.resumePending()
    await restarted.waitForRun('task-a', view.runId)
    assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.saveStatus, 'SAVED')
    assert.equal(f.gateway.calls.submit.length, 1)
  })
})

describe('MediaService mock permission changes and recovery failures', () => {
  function reviewedEmployee(employee: EmployeeRuntimeConfig, revision = '1'): void {
    const content = `Approved product image instructions revision ${revision}`
    employee.runtimeSnapshot = {
      manifestVersion: 1, subscriptionId: employee.subscriptionId, ...owner,
      employeeId: 'employee-a', templateVersion: 'template-1', employeeVersion: revision, maxSteps: 20,
      systemPrompt: employee.systemPrompt!, modelId: employee.modelId!, allowedModels: [employee.modelId!],
      approvedSkills: [{ capabilityId: 'product', name: 'Product', description: null,
        versionId: `approved-${revision}`, version: revision, content }],
      skills: [{ capabilityId: 'product', versionId: `platform-approved-${revision}`, baseSkillVersionId: `approved-${revision}`,
        version: revision, source: 'approved', name: 'product', description: 'Product image skill', content,
        path: `/local/skills/approved-${revision}`, sha256: createHash('sha256').update(content).digest('hex') }],
    }
  }
  function identity(job: LocalMediaJob) {
    return { jobId: job.jobId, runId: job.runId, subscriptionId: job.subscriptionId,
      clientRequestId: job.clientRequestId, requestHash: job.requestHash, receiptId: job.receiptId,
      request: job.request, profile: job.profile, quote: job.quote, approval: job.approval }
  }
  function restart(f: Awaited<ReturnType<typeof fixture>>) {
    const service = new MediaService({ ...f.options, store: new MediaStore(f.root) })
    services.push(service)
    return service
  }

  for (const explicitlyStopped of [false, true]) {
    it(`retains ${explicitlyStopped ? 'explicit stop' : 'interrupted recovery'} when shutdown races the next polling boundary`, async context => {
      const f = await fixture({}, new MockMediaGateway({ pollStatuses: ['RUNNING', 'SUCCEEDED'] }))
      const entered = deferred<void>(), release = deferred<void>()
      const saveJob = f.store.saveJob.bind(f.store)
      let blocked = false
      context.mock.method(f.store, 'saveJob', async (...args: Parameters<typeof saveJob>) => {
        await saveJob(...args)
        if (!blocked && args[1].generationStatus === 'RUNNING') {
          blocked = true
          entered.resolve()
          await release.promise
        }
      })
      const original = await f.service.generateTaskMedia('task-a', input())
      await entered.promise
      const stopTask = explicitlyStopped ? f.service.stopTask('task-a') : Promise.resolve()
      const stopping = f.service.stopAll()
      release.resolve()
      await Promise.all([stopTask, stopping])
      const before = (await f.store.getJob(owner, 'task-a', original.jobId))!
      assert.equal(before.trackingStatus, explicitlyStopped ? 'STOPPED' : 'INTERRUPTED')
      const restored = restart(f)
      await restored.resumePending()
      if (explicitlyStopped) {
        assert.equal((await f.store.getJob(owner, 'task-a', original.jobId))?.trackingStatus, 'STOPPED')
        assert.equal(f.gateway.calls.getReceipt.length, 1, 'An explicitly stopped job must not automatically query after restart.')
        await assert.rejects(restored.waitForRun('task-a', original.runId), code('INVALID_STATE'))
        await restored.resume('task-a', original.jobId)
      }
      await restored.waitForRun('task-a', original.runId)
      const after = (await f.store.getJob(owner, 'task-a', original.jobId))!
      assert.equal(after.saveStatus, 'SAVED')
      assert.deepEqual(identity(after), identity(before))
      assert.equal(f.gateway.calls.submit.length, 1)
      assert.equal(f.gateway.calls.quote.length, 1)
    })
  }

  it('keeps the original approved Skill and profile frozen across updates and uses the new version only for a new run', async () => {
    const states = ['RUNNING'] as ('RUNNING' | 'SUCCEEDED')[]
    const f = await fixture({ policy: async () => policy() }, new MockMediaGateway({ pollStatuses: states }))
    reviewedEmployee(f.employee)
    const original = await f.service.generateTaskMedia('task-a', input())
    await waitUntil(async () => {
      const job = await f.store.getJob(owner, 'task-a', original.jobId)
      return !!job?.receiptId && job.generationStatus === 'RUNNING'
    })
    await f.service.stopAll()
    const before = (await f.store.getJob(owner, 'task-a', original.jobId))!
    const snapshot = await f.store.getSnapshot(owner, 'task-a', original.runId)
    assert.ok(before.receiptId)
    assert.equal(snapshot?.runtimeSnapshot?.approvedSkills[0].versionId, 'approved-1')
    reviewedEmployee(f.employee, '2')
    f.employee.media = { ...structuredClone(MOCK_MEDIA_CAPABILITIES), profiles: [
      { ...structuredClone(MOCK_MEDIA_CAPABILITIES.profiles[0]), configVersion: 'mock-v2' },
    ] }
    states.splice(0, 1, 'SUCCEEDED')
    const restored = restart(f)
    await restored.resumePending()
    await restored.waitForRun('task-a', original.runId)
    assert.deepEqual(identity((await f.store.getJob(owner, 'task-a', original.jobId))!), identity(before))
    assert.deepEqual(await f.store.getSnapshot(owner, 'task-a', original.runId), snapshot)
    assert.equal(f.gateway.calls.submit.length, 1)
    assert.equal(f.gateway.calls.quote.length, 1)
    const next = await restored.generateTaskMedia('task-b', input())
    await restored.waitForRun('task-b', next.runId)
    assert.notEqual(next.runId, original.runId)
    assert.equal((await f.store.getJob(owner, 'task-b', next.jobId))?.profile.configVersion, 'mock-v2')
    assert.equal((await f.store.getSnapshot(owner, 'task-b', next.runId))?.runtimeSnapshot?.approvedSkills[0].versionId, 'approved-2')
    assert.deepEqual(await f.store.getSnapshot(owner, 'task-a', original.runId), snapshot)
  })

  for (const authCode of ['AUTH_REQUIRED', 'PERMISSION_DENIED'] as const) {
    for (const stage of ['findReceipt', 'getReceipt', 'content'] as const) {
      it(`persists ${authCode} during ${stage} across restart and recovers only after explicit original-job resume`, async context => {
        const gateway = new MockMediaGateway({ initialStatus: stage === 'content' ? 'SUCCEEDED' : 'QUEUED',
          submitResponseLost: stage === 'findReceipt', pollStatuses: ['SUCCEEDED'] })
        const f = await fixture({ policy: async () => policy() }, gateway)
        reviewedEmployee(f.employee)
        const stub = context.mock.method(gateway, stage, async () => { throw new AppError(authCode) })
        const view = await f.service.generateTaskMedia('task-a', input())
        await waitUntil(async () => (await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus === 'AUTH_REQUIRED')
        await assert.rejects(f.service.waitForRun('task-a', view.runId), code('INVALID_STATE'))
        const before = (await f.store.getJob(owner, 'task-a', view.jobId))!
        const snapshot = await f.store.getSnapshot(owner, 'task-a', view.runId)
        assert.match(before.error!, /读取授权/)
        assert.equal((await f.store.listAssets(owner, 'task-a')).length, 0)
        assert.equal(stub.mock.callCount(), 1, 'Authorization failures must stop retries immediately.')
        await f.service.stopAll()
        const restored = restart(f)
        await restored.resumePending()
        assert.equal(stub.mock.callCount(), 1, 'Restart must not silently retry a job paused for authorization.')
        assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus, 'AUTH_REQUIRED')
        stub.mock.restore()
        const callsBeforeResume = structuredClone(gateway.calls)
        await restored.resumePending()
        assert.deepEqual(gateway.calls, callsBeforeResume, 'Restoring permission alone must not automatically retry the paused job.')
        assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus, 'AUTH_REQUIRED')
        await restored.resume('task-a', view.jobId)
        await restored.waitForRun('task-a', view.runId)
        const after = (await f.store.getJob(owner, 'task-a', view.jobId))!
        assert.equal(after.saveStatus, 'SAVED')
        if (stage === 'findReceipt') {
          assert.equal(before.receiptId, null)
          assert.ok(after.receiptId, 'Lost acknowledgement must acquire its first receipt ID for the original request.')
          assert.deepEqual(identity({ ...after, receiptId: null }), identity(before))
        } else {
          assert.ok(before.receiptId)
          assert.deepEqual(identity(after), identity(before))
        }
        assert.deepEqual(await f.store.getSnapshot(owner, 'task-a', view.runId), snapshot)
        assert.equal(gateway.calls.submit.length, 1)
        assert.equal(gateway.calls.quote.length, 1)
        assert.equal(f.approvalRequests.length, 0)
        assert.equal(after.billingStatus, 'NOT_BILLED_MOCK')
      })
    }
  }

  for (const field of ['receiptId', 'clientRequestId', 'profileId', 'configVersion', 'duplicateOutputs', 'tooManyOutputs'] as const) {
    it(`rejects ${field} in recovered receipts without changing the original identity or downloading results`, async context => {
      const f = await fixture({ policy: async () => policy() }, new MockMediaGateway({ pollStatuses: ['SUCCEEDED'] }))
      reviewedEmployee(f.employee)
      const getReceipt = f.gateway.getReceipt.bind(f.gateway)
      const stub = context.mock.method(f.gateway, 'getReceipt', async (...args: Parameters<typeof getReceipt>) => {
        const receipt = await getReceipt(...args)
        if (field === 'duplicateOutputs') return { ...receipt, outputs: [receipt.outputs[0], receipt.outputs[0]] }
        if (field === 'tooManyOutputs') return { ...receipt, outputs: [receipt.outputs[0], { ...receipt.outputs[0], outputId: 'unexpected-output' }] }
        return { ...receipt, [field]: 'unexpected-identity' }
      })
      const view = await f.service.generateTaskMedia('task-a', input())
      await assert.rejects(f.service.waitForRun('task-a', view.runId), code('INVALID_STATE'))
      const before = (await f.store.getJob(owner, 'task-a', view.jobId))!
      assert.equal(before.trackingStatus, 'STOPPED')
      assert.equal(before.generationStatus, 'QUEUED')
      assert.equal(before.attempts, 3)
      assert.equal(before.outputs.length, 0)
      assert.equal(f.gateway.calls.content.length, 0)
      assert.equal((await f.store.listAssets(owner, 'task-a')).length, 0)
      const snapshot = await f.store.getSnapshot(owner, 'task-a', view.runId)
      await f.service.stopAll()
      stub.mock.restore()
      const restored = restart(f)
      await restored.resume('task-a', view.jobId)
      await restored.waitForRun('task-a', view.runId)
      assert.deepEqual(identity((await f.store.getJob(owner, 'task-a', view.jobId))!), identity(before))
      assert.deepEqual(await f.store.getSnapshot(owner, 'task-a', view.runId), snapshot)
      assert.equal(f.gateway.calls.submit.length, 1)
      assert.equal(f.gateway.calls.quote.length, 1)
      assert.equal(f.gateway.calls.content.length, 1)
    })
  }

  for (const failure of ['truncated', 'wrongHash', 'streamFailure'] as const) {
    it(`preserves a valid sibling image on ${failure} and retries only the missing original output after restart`, async context => {
      const f = await fixture({ policy: async () => policy() }, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
      reviewedEmployee(f.employee)
      const content = f.gateway.content.bind(f.gateway)
      const stub = context.mock.method(f.gateway, 'content', async (...args: Parameters<typeof content>) => {
        const original = await content(...args)
        if (!args[2].endsWith('output-2')) return original
        return (async function* () {
          if (failure === 'wrongHash') {
            const bytes = Buffer.from(MOCK_MEDIA_PNG)
            bytes[bytes.length - 1] ^= 1
            yield bytes
          } else {
            yield MOCK_MEDIA_PNG.subarray(0, 16)
            if (failure === 'streamFailure') throw new Error('Injected mock stream failure')
          }
        })()
      })
      const view = await f.service.generateTaskMedia('task-a', input({ parameters: { aspectRatio: '1:1', count: 2 } }))
      await assert.rejects(f.service.waitForRun('task-a', view.runId), code('INVALID_STATE'))
      const before = (await f.store.getJob(owner, 'task-a', view.jobId))!
      const snapshot = await f.store.getSnapshot(owner, 'task-a', view.runId)
      const [saved] = await f.store.listAssets(owner, 'task-a')
      assert.equal(before.generationStatus, 'SUCCEEDED')
      assert.equal(before.saveStatus, 'SAVE_FAILED')
      assert.equal(saved.outputId, before.outputs[0].outputId)
      assert.deepEqual(await f.store.readAsset(owner, 'task-a', saved.localAssetId), MOCK_MEDIA_PNG)
      const files = await readdir(new ScopePath(f.root).mediaRoot(owner, 'task-a'), { recursive: true })
      assert.equal(files.some(file => file.endsWith('.part')), false)
      assert.equal(files.filter(file => file.endsWith('.png')).length, 1)
      await f.service.stopAll()
      stub.mock.restore()
      const restored = restart(f)
      await restored.retrySave('task-a', view.jobId)
      await restored.waitForRun('task-a', view.runId)
      const assets = await f.store.listAssets(owner, 'task-a')
      assert.equal(assets.length, 2)
      assert.ok(assets.some(asset => asset.localAssetId === saved.localAssetId))
      assert.deepEqual(f.gateway.calls.content.map(call => call.outputId), [before.outputs[0].outputId, before.outputs[1].outputId, before.outputs[1].outputId])
      assert.equal(f.gateway.calls.submit.length, 1)
      assert.equal(f.gateway.calls.quote.length, 1)
      assert.deepEqual(identity((await f.store.getJob(owner, 'task-a', view.jobId))!), identity(before))
      assert.deepEqual(await f.store.getSnapshot(owner, 'task-a', view.runId), snapshot)
      for (const asset of assets) assert.deepEqual(await f.store.readAsset(owner, 'task-a', asset.localAssetId), MOCK_MEDIA_PNG)
    })
  }

  it('re-quotes if the initial quote has expired before uploading references', async context => {
    const f = await fixture()
    const referencePath = join(f.directory, 'reference.png')
    await writeFile(referencePath, MOCK_MEDIA_PNG)
    const [reference] = await f.service.importReferences('task-a', [referencePath])
    const quote = f.gateway.quote.bind(f.gateway)
    context.mock.method(f.gateway, 'quote', async (...args: Parameters<typeof quote>) => {
      const result = await quote(...args)
      return { ...result, expiresAt: Date.now() + (f.gateway.calls.quote.length === 1 ? -1 : 10_000) }
    })
    const view = await f.service.generateTaskMedia('task-a', input({ operation: 'edit', localAssetIds: [reference.localAssetId] }))
    await f.service.waitForRun('task-a', view.runId)
    assert.equal(f.gateway.calls.quote.length, 2)
    assert.equal(f.gateway.calls.uploadReference.length, 1)
    assert.equal(f.gateway.calls.submit.length, 1)
  })
})

describe('MediaService cancellation, scope and archive', () => {
  it('distinguishes local stop from upstream cancellation and rejects premature redo', async () => {
    const f = await fixture({ pollFloorMs: 50 }, new MockMediaGateway({ pollStatuses: ['RUNNING'] }))
    const view = await f.service.generateTaskMedia('task-a', input())
    await assert.rejects(f.service.redo('task-a', view.jobId), code('INVALID_STATE'))
    await f.service.cancel('task-a', view.jobId, false)
    const stopped = await f.store.getJob(owner, 'task-a', view.jobId)
    assert.equal(stopped?.trackingStatus, 'STOPPED')
    assert.notEqual(stopped?.generationStatus, 'CANCELLED')
    assert.equal(f.gateway.calls.cancel.length, 0)
    await f.service.resumePending()
    assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus, 'STOPPED')
    await f.service.cancel('task-a', view.jobId, true)
    assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.generationStatus, 'CANCELLED')
    assert.equal(f.gateway.calls.cancel.length, 1)
  })

  it('creates a fresh quoted request for explicit redo and honors the generation quote decision', async () => {
    let allow = true, confirmations = 0
    const gateway = new MockMediaGateway({ initialStatus: 'SUCCEEDED', quote: { amount: '1.250000', currency: 'CNY' } })
    const f = await fixture({ confirmQuote: async (_scope, _binding, quote) => {
      confirmations++
      assert.equal(quote.kind, 'image')
      assert.equal(quote.amount, '1.250000')
      if (!allow) throw new AppError('PERMISSION_DENIED')
      return true
    } }, gateway)
    const initial = await f.service.generateTaskMedia('task-a', input())
    await f.service.waitForRun('task-a', initial.runId)
    allow = false
    await assert.rejects(f.service.redo('task-a', initial.jobId), code('PERMISSION_DENIED'))
    assert.equal(gateway.calls.submit.length, 1)
    allow = true
    const repeated = await f.service.redo('task-a', initial.jobId)
    await f.service.waitForRun('task-a', repeated.runId)
    assert.equal(confirmations, 3)
    assert.equal((await f.store.getJob(owner, 'task-a', repeated.jobId))?.approval, 'manual')
    assert.notEqual(repeated.jobId, initial.jobId)
    assert.notEqual(repeated.runId, initial.runId)
    assert.notEqual(f.gateway.calls.submit[0].request.clientRequestId, f.gateway.calls.submit[1].request.clientRequestId)
    assert.equal(f.gateway.calls.submit[0].request.requestHash, f.gateway.calls.submit[1].request.requestHash)
    assert.equal(f.gateway.calls.submit.length, 2)
    assert.equal(f.approvalRequests.length, 0)
    assert.equal((await f.store.listJobs(owner, 'task-a')).length, 2)
    assert.equal((await f.store.listAssets(owner, 'task-a')).length, 2)
  })

  it('keeps archived files readable and jobs trackable while blocking new generation/import', async () => {
    const states = ['RUNNING'] as ('RUNNING' | 'SUCCEEDED')[]
    const f = await fixture({ pollFloorMs: 20 }, new MockMediaGateway({ pollStatuses: states }))
    assert.equal(await f.service.archiveIfMedia('task-a'), false)
    const view = await f.service.generateTaskMedia('task-a', input())
    assert.equal(await f.service.archiveIfMedia('task-a'), true)
    await assert.rejects(f.service.generateTaskMedia('task-a', input()), code('INVALID_STATE'))
    await assert.rejects(f.service.importReferences('task-a', []), code('INVALID_STATE'))
    states.splice(0, 1, 'SUCCEEDED')
    await f.service.waitForRun('task-a', view.runId)
    const task = await f.service.getTaskMedia('task-a')
    assert.equal(task.archived, true)
    assert.equal(task.assets.length, 1)
    assert.deepEqual((await f.service.preview('task-a', task.assets[0].localAssetId)).bytes, MOCK_MEDIA_PNG)
    assert.equal((await f.store.listJobs(owner)).length, 1)
    assert.equal(f.gateway.calls.submit.length, 1)
  })

  it('does not expose another owner or task assets/jobs after scope changes', async () => {
    const f = await fixture({}, new MockMediaGateway({ initialStatus: 'SUCCEEDED' }))
    const view = await f.service.generateTaskMedia('task-a', input())
    await f.service.waitForRun('task-a', view.runId)
    const [asset] = await f.store.listAssets(owner, 'task-a')
    await assert.rejects(f.service.preview('task-b', asset.localAssetId), code('NOT_FOUND'))
    await assert.rejects(f.service.cancel('task-b', view.jobId, false), code('NOT_FOUND'))
    f.setScope(other)
    const task = await f.service.getTaskMedia('task-a')
    assert.deepEqual(task.jobs, [])
    assert.deepEqual(task.assets, [])
    await assert.rejects(f.service.preview('task-a', asset.localAssetId), code('NOT_FOUND'))
    await assert.rejects(f.service.retrySave('task-a', view.jobId), code('NOT_FOUND'))
    f.setScope(null)
    await assert.rejects(f.service.getTaskMedia('task-a'), code('AUTH_REQUIRED'))
  })

  it('invalidates native-dialog selection closures on account change or epoch reset', async () => {
    const f = await fixture()
    const selected = join(f.directory, 'reference.png')
    await writeFile(selected, MOCK_MEDIA_PNG)
    const selection = await f.service.nativeSelection('task-a')
    f.setScope(other)
    await assert.rejects(selection.import([selected]), code('AUTH_REQUIRED'))
    assert.deepEqual(await f.store.listAssets(other, 'task-a'), [])
    f.setScope(owner)
    const second = await f.service.nativeSelection('task-a')
    await f.service.stopAll()
    await assert.rejects(second.import([selected]), code('AUTH_REQUIRED'))
    assert.deepEqual(await f.store.listAssets(owner, 'task-a'), [])
  })

  it('invalidates native import and export selections across same-owner logout and login', async () => {
    const f = await fixture()
    const selected = join(f.directory, 'reference.png')
    await writeFile(selected, MOCK_MEDIA_PNG)
    const [asset] = await f.service.importReferences('task-a', [selected])
    const selection = await f.service.nativeSelection('task-a')
    f.setScope(null)
    await f.service.stopAll()
    f.setScope({ ...owner })
    await assert.rejects(selection.import([selected]), code('AUTH_REQUIRED'))
    const destination = join(f.directory, 'stale-export.png')
    await assert.rejects(selection.export(asset.localAssetId, destination), code('AUTH_REQUIRED'))
    await assert.rejects(readFile(destination), { code: 'ENOENT' })
    const current = await f.service.nativeSelection('task-a')
    await current.export(asset.localAssetId, destination)
    assert.deepEqual(await readFile(destination), MOCK_MEDIA_PNG)
    assert.equal((await f.store.listAssets(owner, 'task-a')).length, 1)
  })

  it('does not bind old employee authorization to a different scope after awaiting policy', async () => {
    const f = await fixture({ policy: async () => { f.setScope(other); return policy() } })
    await assert.rejects(f.service.generateTaskMedia('task-a', input()), code('AUTH_REQUIRED'))
    assert.equal(f.gateway.calls.quote.length, 0)
    assert.equal(f.gateway.calls.submit.length, 0)
    assert.deepEqual(await f.store.listJobs(other), [])
    assert.equal(await f.store.getSnapshot(other, 'task-a'), null)
  })

  it('does not submit when scope changes while quoting', async () => {
    const entered = deferred<void>(), release = deferred<void>()
    const gateway = new MockMediaGateway()
    const quote = gateway.quote.bind(gateway)
    gateway.quote = async (...args) => { entered.resolve(); await release.promise; return quote(...args) }
    const f = await fixture({}, gateway)
    const pending = f.service.generateTaskMedia('task-a', input())
    const rejection = assert.rejects(pending, code('AUTH_REQUIRED'))
    await entered.promise
    f.setScope(other)
    release.resolve()
    await rejection
    assert.equal(f.gateway.calls.submit.length, 0)
    assert.deepEqual(await f.store.listJobs(owner), [])
    assert.deepEqual(await f.store.listJobs(other), [])
  })
})

describe('MediaService review lifecycle regressions', () => {
  it('uses selected saved references and authorized defaults for brief-only image tool calls', async () => {
    const f = await fixture()
    const referencePath = join(f.directory, 'reference.png')
    await writeFile(referencePath, MOCK_MEDIA_PNG)
    const reference = await f.store.importReference(owner, 'task-a', referencePath)
    await f.service.setReferenceSelection('task-a', [reference.localAssetId])
    await assert.rejects(f.service.setReferenceSelection('task-a', ['missing-reference']), code('INVALID_ARGUMENT'))

    const tools = await f.service.prepareRun({ taskId: 'task-a', runId: 'brief-run', subscriptionId: f.employee.subscriptionId,
      employee: f.employee, requestApproval: f.options.requestApproval })
    const capabilityView = await tools!.execute('media_get_capabilities', {}) as { referenceAssets: { localAssetId: string }[] }
    assert.deepEqual(capabilityView.referenceAssets.map(asset => asset.localAssetId), [reference.localAssetId])

    const result = await tools!.execute('media_generate_image', { creativeBrief: 'Make a clean product photo', parameters: input().parameters }) as { jobId: string }
    await f.service.waitForRun('task-a', 'brief-run')
    const job = await f.store.getJob(owner, 'task-a', result.jobId)
    assert.equal(job?.profile.profileId, 'mock-image')
    assert.equal(job?.input.operation, 'edit')
    assert.deepEqual(job?.input.localAssetIds, [reference.localAssetId])
    assert.deepEqual(job?.input.parameters, { aspectRatio: '1:1', count: 1, size: 'small', quality: 'standard' })
  })

  it('uses selected references for generation when the authorized profile does not support editing', async () => {
    const f = await fixture()
    const capabilities = structuredClone(MOCK_MEDIA_CAPABILITIES)
    capabilities.profiles[0].operations = ['generate']
    f.employee.media = capabilities
    const referencePath = join(f.directory, 'generation-reference.png')
    await writeFile(referencePath, MOCK_MEDIA_PNG)
    const reference = await f.store.importReference(owner, 'task-a', referencePath)
    await f.service.setReferenceSelection('task-a', [reference.localAssetId])

    const tools = await f.service.prepareRun({ taskId: 'task-a', runId: 'generate-with-reference', subscriptionId: f.employee.subscriptionId,
      employee: f.employee, requestApproval: f.options.requestApproval })
    const result = await tools!.execute('media_generate_image', { creativeBrief: 'Create a new image using this visual reference', parameters: input().parameters }) as { jobId: string }
    await f.service.waitForRun('task-a', 'generate-with-reference')
    const job = await f.store.getJob(owner, 'task-a', result.jobId)
    assert.equal(job?.input.operation, 'generate')
    assert.deepEqual(job?.input.localAssetIds, [reference.localAssetId])
  })

  it('releases generation reservations even when initial and error-state persistence both fail', async context => {
    const f = await fixture({ policy: async () => policy() })
    const stub = context.mock.method(f.store, 'saveJob', async () => { throw new Error('Disk full') })
    try {
      for (let index = 0; index < 4; index++) await assert.rejects(f.service.generateTaskMedia('task-a', input()))
      assert.equal(f.gateway.calls.submit.length, 0)
      const stopped = await Promise.race([f.service.stopTask('task-a').then(() => true), delay(150).then(() => false)])
      assert.equal(stopped, true, 'Failed writes must not leave unresolved activity promises.')
      await f.service.stopAll()
      stub.mock.restore()
      const view = await f.service.generateTaskMedia('task-a', input())
      await f.service.waitForRun('task-a', view.runId)
      assert.equal(f.gateway.calls.submit.length, 1)
    } finally {
      stub.mock.restore()
      // A failing pre-fix service has no running I/O, only unresolved reservations.
      services.splice(services.indexOf(f.service), 1)
    }
  })

  it('does not permanently cache a transient capability authorization failure', async () => {
    let calls = 0
    const f = await fixture({ authorize: async () => {
      if (++calls === 1) throw new Error('Transient authorization outage')
      return f.employee
    } })
    assert.equal((await f.service.getTaskMedia('task-a')).capabilities, null)
    assert.deepEqual((await f.service.getTaskMedia('task-a')).capabilities, MOCK_MEDIA_CAPABILITIES)
    assert.equal(calls, 2)
    const unavailable = await fixture({ gateway: undefined, authorize: async () => { assert.fail('No gateway requires no grant lookup.') } })
    await unavailable.service.getTaskMedia('task-a')
    await unavailable.service.getTaskMedia('task-a')
  })

  it('refreshes capabilities when a temporarily unavailable employee becomes available', async () => {
    let calls = 0
    const f = await fixture({ authorize: async () => ++calls === 1 ? null : f.employee })
    assert.equal((await f.service.getTaskMedia('task-a')).capabilities, null)
    assert.deepEqual((await f.service.getTaskMedia('task-a')).capabilities, MOCK_MEDIA_CAPABILITIES)
    assert.equal(calls, 2)
  })

  it('coalesces concurrent capability reads and refreshes while polling keeps the cache', async () => {
    let calls = 0
    let gate = deferred<void>()
    const entered = deferred<void>()
    const f = await fixture({ authorize: async () => { calls++; entered.resolve(); await gate.promise; return f.employee } })
    const reads = Array.from({ length: 8 }, () => f.service.getTaskMedia('task-a'))
    await entered.promise
    gate.resolve()
    await Promise.all(reads)
    assert.equal(calls, 1)
    await f.service.getTaskMedia('task-a')
    assert.equal(calls, 1, 'Ordinary status polling must not reload runtime.')
    gate = deferred<void>()
    const refreshed = f.service.getTaskMedia('task-a', { refreshCapabilities: true })
    const concurrent = f.service.getTaskMedia('task-a', { refreshCapabilities: true })
    gate.resolve()
    await Promise.all([refreshed, concurrent])
    assert.equal(calls, 2)
  })

  it('refreshes policy changes without requiring a new Profile configVersion and preserves saved history', async () => {
    let granted = true
    const f = await fixture({ authorize: async () => granted ? f.employee : null })
    const created = await f.service.generateTaskMedia('task-a', input())
    await f.service.waitForRun('task-a', created.runId)
    const before = await f.service.getTaskMedia('task-a')
    const media = f.employee.media as typeof MOCK_MEDIA_CAPABILITIES
    media.profiles[0].maxCount = 1
    const changed = await f.service.getTaskMedia('task-a', { refreshCapabilities: true })
    assert.equal(changed.capabilities?.profiles[0].configVersion, before.capabilities?.profiles[0].configVersion)
    assert.equal(changed.capabilities?.profiles[0].maxCount, 1)
    assert.equal((await f.store.getJob(owner, 'task-a', created.jobId))?.profile.maxCount, MOCK_MEDIA_CAPABILITIES.profiles[0].maxCount)
    granted = false
    const revoked = await f.service.getTaskMedia('task-a', { refreshCapabilities: true })
    assert.equal(revoked.capabilities, null)
    assert.equal(revoked.jobs[0].saveStatus, 'SAVED')
    assert.ok(revoked.assets.length)
    assert.equal(f.gateway.calls.submit.length, 1)
  })

  it('clears stale capabilities on refresh failure and retries without losing history', async () => {
    let failed = false
    const f = await fixture({ authorize: async () => { if (failed) throw new Error('Offline'); return f.employee } })
    assert.ok((await f.service.getTaskMedia('task-a')).capabilities)
    failed = true
    assert.equal((await f.service.getTaskMedia('task-a', { refreshCapabilities: true })).capabilities, null)
    failed = false
    assert.ok((await f.service.getTaskMedia('task-a')).capabilities)
  })

  it('invalidates presentation capabilities after the backend reports changed configuration without retrying generation', async context => {
    let calls = 0
    const f = await fixture({ authorize: async () => { calls++; return f.employee } })
    const tools = await f.service.prepareRun({ taskId: 'task-a', runId: 'old-config', subscriptionId: f.employee.subscriptionId,
      employee: f.employee, requestApproval: f.options.requestApproval })
    assert.ok(tools)
    context.mock.method(f.gateway, 'quote', async () => {
      throw new AppError('SERVICE_UNAVAILABLE', { details: { businessCode: 'CONFIG_CHANGED' } })
    })
    await assert.rejects(tools.execute('media_generate_image', { creativeBrief: 'Product image', parameters: input().parameters }), code('SERVICE_UNAVAILABLE'))
    const media = f.employee.media as typeof MOCK_MEDIA_CAPABILITIES
    media.profiles[0].maxCount = 1
    assert.equal((await f.service.getTaskMedia('task-a')).capabilities?.profiles[0].maxCount, 1)
    assert.equal(calls, 1)
    assert.equal(f.gateway.calls.submit.length, 0)
  })

  it('does not let a delayed presentation refresh replace newly admitted run capabilities', async () => {
    const entered = deferred<void>(), gate = deferred<void>()
    const f = await fixture({ authorize: async () => {
      const old = structuredClone(f.employee)
      entered.resolve(); await gate.promise
      return old
    } })
    const reading = f.service.getTaskMedia('task-a')
    await entered.promise
    const media = f.employee.media as typeof MOCK_MEDIA_CAPABILITIES
    media.profiles[0].maxCount = 1
    await f.service.prepareRun({ taskId: 'task-a', runId: 'fresh', subscriptionId: f.employee.subscriptionId,
      employee: f.employee, requestApproval: f.options.requestApproval })
    gate.resolve()
    assert.equal((await reading).capabilities?.profiles[0].maxCount, 1)
    assert.equal((await f.service.getTaskMedia('task-a')).capabilities?.profiles[0].maxCount, 1)
  })

  it('isolates same-task capability loads by owner and cancels pending reads on logout', async () => {
    const entered = deferred<void>(), gate = deferred<void>()
    let calls = 0
    const f = await fixture({ authorize: async () => {
      if (++calls === 1) { entered.resolve(); await gate.promise }
      return f.employee
    } })
    const old = assert.rejects(f.service.getTaskMedia('task-a'), code('AUTH_REQUIRED'))
    await entered.promise
    f.setScope(other)
    assert.ok((await f.service.getTaskMedia('task-a')).capabilities)
    assert.equal(calls, 2)
    await f.service.stopAll()
    await old
    gate.resolve()
    assert.ok((await f.service.getTaskMedia('task-a')).capabilities)
    assert.equal(calls, 3)
  })

  it('does not submit generation prepared before an explicit task stop', async context => {
    const f = await fixture({ policy: async () => policy() })
    const entered = deferred<void>(), release = deferred<void>()
    context.mock.method(f.store, 'isArchived', async () => { entered.resolve(); await release.promise; return false })
    const generating = f.service.generateTaskMedia('task-a', input())
    const rejected = assert.rejects(generating)
    await entered.promise
    await f.service.stopTask('task-a')
    release.resolve()
    await rejected
    assert.equal(f.gateway.calls.quote.length, 0)
    assert.equal(f.gateway.calls.submit.length, 0)
  })

  it('does not revive a cancelled job from an already running recovery scan', async context => {
    const f = await fixture({ pollFloorMs: 60_000 }, new MockMediaGateway({ pollStatuses: ['RUNNING'] }))
    const job = await pendingJob(f)
    const entered = deferred<void>(), release = deferred<void>()
    const listJobs = f.store.listJobs.bind(f.store)
    context.mock.method(f.store, 'listJobs', async (scope: TaskOwnerScope, taskId?: string) => {
      if (taskId) return listJobs(scope, taskId)
      const snapshot = await listJobs(scope)
      entered.resolve(); await release.promise
      return snapshot
    })
    const recovering = f.service.resumePending()
    await entered.promise
    await f.service.cancel('task-a', job.jobId, false)
    release.resolve()
    await recovering
    assert.equal((await f.store.getJob(owner, 'task-a', job.jobId))?.trackingStatus, 'STOPPED')
    assert.equal(f.gateway.calls.getReceipt.length, 0)
  })

  it('rechecks persisted tracking state before resuming a stale recovery candidate', async context => {
    const f = await fixture({ pollFloorMs: 60_000 }, new MockMediaGateway({ pollStatuses: ['RUNNING'] }))
    const finished = await pendingJob(f)
    const eligible = await pendingJob(f, 'task-b', 'still-pending')
    const entered = deferred<void>(), release = deferred<void>()
    const saveJob = f.store.saveJob.bind(f.store)
    const staleWrites: LocalMediaJob['trackingStatus'][] = []
    context.mock.method(f.store, 'saveJob', async (scope: TaskOwnerScope, job: LocalMediaJob) => {
      if (job.jobId === finished.jobId) staleWrites.push(job.trackingStatus)
      return saveJob(scope, job)
    })
    const listJobs = f.store.listJobs.bind(f.store)
    context.mock.method(f.store, 'listJobs', async (scope: TaskOwnerScope, taskId?: string) => {
      if (taskId) return listJobs(scope, taskId)
      const snapshot = await listJobs(scope)
      entered.resolve(); await release.promise
      return snapshot
    })
    const recovering = f.service.resumePending()
    await entered.promise
    try {
      // Another worker settles the job after the scan reads it.
      await saveJob(owner, { ...finished, generationStatus: 'FAILED', trackingStatus: 'STOPPED', billingStatus: 'RELEASED' })
    } finally { release.resolve(); await recovering }
    assert.deepEqual(staleWrites, [])
    assert.equal((await f.store.getJob(owner, finished.taskId, finished.jobId))?.trackingStatus, 'STOPPED')
    assert.equal((await f.store.getJob(owner, eligible.taskId, eligible.jobId))?.trackingStatus, 'ACTIVE')
    assert.equal(f.gateway.calls.submit.length, 2)
    assert.ok(!f.gateway.calls.getReceipt.some(call => call.receiptId === finished.receiptId))
  })

  it('preserves explicit stop when session shutdown races with activity settlement', async () => {
    const f = await fixture({ pollFloorMs: 60_000 }, new MockMediaGateway({ pollStatuses: ['RUNNING'] }))
    const view = await f.service.generateTaskMedia('task-a', input())
    await Promise.all([f.service.stopTask('task-a'), f.service.stopAll()])
    assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus, 'STOPPED')
    await f.service.resumePending()
    assert.equal(f.gateway.calls.getReceipt.length, 0)
  })

  it('persists explicit stop during recovery lookup even when shutdown invalidates that lookup', async context => {
    const f = await fixture()
    const job = await pendingJob(f)
    const getJob = f.store.getJob.bind(f.store)
    const entered = deferred<void>(), release = deferred<void>()
    let first = true
    context.mock.method(f.store, 'getJob', async (scope: TaskOwnerScope, taskId: string, jobId: string) => {
      const snapshot = await getJob(scope, taskId, jobId)
      if (first) { first = false; entered.resolve(); await release.promise }
      return snapshot
    })
    const recovering = f.service.resume('task-a', job.jobId)
    const settlement = recovering.catch(() => undefined)
    await entered.promise
    const stopping = f.service.stopTask('task-a'), shutdown = f.service.stopAll()
    release.resolve()
    await Promise.all([settlement, stopping, shutdown])
    assert.equal((await f.store.getJob(owner, 'task-a', job.jobId))?.trackingStatus, 'STOPPED')
    assert.equal(f.gateway.calls.getReceipt.length, 0)
  })

  it('persists an explicitly stopped queued job during simultaneous session shutdown', async () => {
    const f = await fixture({ getTask: async () => ({ subscriptionId: 'subscription-a' }), pollFloorMs: 60_000 }, new MockMediaGateway({ pollStatuses: ['RUNNING'] }))
    for (let index = 0; index < 5; index++) await pendingJob(f, `task-${index}`, `queued-${index}`)
    await f.service.resumePending()
    await Promise.all([f.service.stopTask('task-4'), f.service.stopAll()])
    assert.equal((await f.store.getJob(owner, 'task-4', 'queued-4'))?.trackingStatus, 'STOPPED')
  })

  for (const stage of ['approval', 'gateway'] as const) {
    it(`aborts host cancellation during ${stage} without accepting a late response`, async context => {
      const entered = deferred<void>(), release = deferred<void>()
      const f = await fixture()
      const job = await pendingJob(f)
      if (stage === 'gateway') {
        const cancel = f.gateway.cancel.bind(f.gateway)
        context.mock.method(f.gateway, 'cancel', async (subscriptionId: string, receiptId: string, signal: AbortSignal) => {
          entered.resolve(); await release.promise
          return cancel(subscriptionId, receiptId, signal)
        })
      }
      const tools = await f.service.prepareRun({ taskId: 'task-a', runId: 'cancel-run', subscriptionId: f.employee.subscriptionId,
        employee: f.employee, toolPolicy: policy('full-local', stage === 'approval' ? 'confirm-each' : 'auto-approve'),
        requestApproval: async () => { entered.resolve(); await release.promise; return true } })
      const controller = new AbortController()
      const rejected = assert.rejects(tools!.execute('media_cancel_job', { jobId: job.jobId, cancelUpstream: true }, controller.signal),
        (error: unknown) => error instanceof Error && error.name === 'AbortError')
      await entered.promise
      controller.abort()
      release.resolve()
      await rejected
      assert.equal(f.gateway.calls.cancel.length, 0)
      assert.notEqual((await f.store.getJob(owner, 'task-a', job.jobId))?.generationStatus, 'CANCELLED')
    })
  }

  for (const action of ['stopTask', 'cancel'] as const) {
    it(`keeps recovery stopped when ${action} races with its task lookup`, async context => {
      const f = await fixture({ pollFloorMs: 60_000 }, new MockMediaGateway({ pollStatuses: ['RUNNING'] }))
      const job = await pendingJob(f)
      const listJobs = f.store.listJobs.bind(f.store)
      context.mock.method(f.store, 'listJobs', async (scope: TaskOwnerScope, taskId?: string) => taskId ? listJobs(scope, taskId) : [structuredClone(job)])
      const entered = deferred<void>(), release = deferred<void>(), cancellationRead = deferred<void>()
      let first = true
      const getJob = f.store.getJob.bind(f.store)
      context.mock.method(f.store, 'getJob', async (scope: TaskOwnerScope, taskId: string, jobId: string) => {
        const snapshot = await getJob(scope, taskId, jobId)
        if (first) { first = false; entered.resolve(); await release.promise }
        else cancellationRead.resolve()
        return snapshot
      })
      const recovering = f.service.resumePending()
      await entered.promise
      const stopping = action === 'stopTask' ? f.service.stopTask('task-a') : f.service.cancel('task-a', job.jobId, false)
      try {
        // Cancellation must finish its own lookup before the recovery lookup is released.
        if (action === 'cancel') {
          await cancellationRead.promise
          await new Promise<void>(resolve => setImmediate(resolve))
        }
        release.resolve()
        await Promise.all([recovering, stopping])
        assert.equal((await f.store.getJob(owner, 'task-a', job.jobId))?.trackingStatus, 'STOPPED')
        assert.equal(f.gateway.calls.getReceipt.length, 0)
      } finally { release.resolve(); await Promise.allSettled([recovering, stopping]) }
    })
  }

  it('persists explicit stop of a queued recovery without reviving it after restart', async () => {
    const f = await fixture({ getTask: async () => ({ subscriptionId: 'subscription-a' }), pollFloorMs: 60_000 }, new MockMediaGateway({ pollStatuses: ['RUNNING'] }))
    const jobs: LocalMediaJob[] = []
    for (let index = 0; index < 5; index++) jobs.push(await pendingJob(f, `task-${index}`, `queued-${index}`))
    await f.service.resumePending()
    await f.service.stopTask('task-4')
    assert.equal((await f.store.getJob(owner, 'task-4', jobs[4].jobId))?.trackingStatus, 'STOPPED')
    await f.service.stopAll()
    assert.equal((await f.store.getJob(owner, 'task-0', jobs[0].jobId))?.trackingStatus, 'INTERRUPTED')
    const restarted = new MediaService({ ...f.options, store: new MediaStore(f.root) })
    services.push(restarted)
    await restarted.resumePending()
    assert.ok(!f.gateway.calls.getReceipt.some(call => call.receiptId === jobs[4].receiptId))
    assert.equal(f.gateway.calls.submit.length, 5)
  })

  it('preserves recoverable jobs when runtime task cleanup follows session shutdown', async () => {
    const f = await fixture({ pollFloorMs: 60_000 }, new MockMediaGateway({ pollStatuses: ['RUNNING'] }))
    const view = await f.service.generateTaskMedia('task-a', input())
    await f.service.stopAll()
    await f.service.stopTask('task-a')
    assert.equal((await f.store.getJob(owner, 'task-a', view.jobId))?.trackingStatus, 'INTERRUPTED')
  })

  it('invalidates upstream cancellation across same-owner logout and login during policy lookup', async () => {
    const entered = deferred<void>(), release = deferred<TaskToolPolicy>()
    const f = await fixture({ policy: async () => { entered.resolve(); return release.promise } })
    const job = await pendingJob(f)
    const cancelling = f.service.cancel('task-a', job.jobId, true)
    const rejected = assert.rejects(cancelling, code('AUTH_REQUIRED'))
    await entered.promise
    f.setScope(null)
    await f.service.stopAll()
    f.setScope({ ...owner })
    release.resolve(policy())
    await rejected
    assert.equal(f.gateway.calls.cancel.length, 0)
  })

  it('forwards host tool abort through cancellation lookup before any upstream call', async context => {
    const f = await fixture()
    const job = await pendingJob(f)
    const tools = await f.service.prepareRun({ taskId: 'task-a', runId: 'cancel-run', subscriptionId: f.employee.subscriptionId,
      employee: f.employee, toolPolicy: policy(), requestApproval: f.options.requestApproval })
    const entered = deferred<void>(), release = deferred<void>()
    context.mock.method(f.options, 'getTask', async () => { entered.resolve(); await release.promise; return { subscriptionId: f.employee.subscriptionId } })
    const controller = new AbortController()
    const cancelling = tools!.execute('media_cancel_job', { jobId: job.jobId, cancelUpstream: true }, controller.signal)
    const rejected = assert.rejects(cancelling, (error: unknown) => error instanceof Error && error.name === 'AbortError')
    await entered.promise
    controller.abort()
    await f.service.stopTask('task-a')
    release.resolve()
    await rejected
    assert.equal(f.gateway.calls.cancel.length, 0)
  })

  it('still sends approved upstream cancellation when tracking settlement cannot be saved', async context => {
    const f = await fixture({ policy: async () => policy(), pollFloorMs: 60_000 }, new MockMediaGateway({ pollStatuses: ['RUNNING'] }))
    const view = await f.service.generateTaskMedia('task-a', input())
    const stub = context.mock.method(f.store, 'saveJob', async () => { throw new Error('Disk full during cancellation') })
    try {
      await assert.rejects(f.service.cancel('task-a', view.jobId, true), /Disk full|persist|cancel/i)
      assert.equal(f.gateway.calls.cancel.length, 1, 'Tracking persistence failure must not prevent approved cancellation.')
      stub.mock.restore()
      await f.service.stopTask('task-a')
    } finally { stub.mock.restore() }
  })
})

describe('V3 image specifications', () => {
  it('rejects invalid real image specifications before reference approval, upload, quote, or submit', async context => {
    const fetch = context.mock.fn<typeof globalThis.fetch>(async () => assert.fail('Preflight must not request SEP.'))
    const token = context.mock.fn(async () => 'fixture-token-not-real')
    const gateway = new SepRealMediaGateway({ baseUrl: 'https://sep.invalid/api', token, fetch })
    const f = await fixture({ gateway })
    const media = structuredClone(MOCK_MEDIA_CAPABILITIES)
    media.protocolVersion = 3
    media.profiles[0]!.parameters = { count: { label: 'Count', type: 'integer', support: 'supported', required: true,
      operations: ['generate', 'edit'], valuesMode: 'unknown', maximum: 2, source: 'profile-config', confidence: 'declared', observedAt: null } }
    f.employee.media = media
    const selected = join(f.directory, 'reference.png')
    await writeFile(selected, MOCK_MEDIA_PNG)
    const [asset] = await f.service.importReferences('task-a', [selected])
    type Spec = NonNullable<MediaGenerationInput['requestedSpec']>
    const valid = { size: '1024x1536', count: 1, quality: 'high' }
    const cases: [Spec, string, string][] = [
      [{ ...valid, outputFormat: 'image/png' }, 'ADAPTER_FIELD_UNMAPPED', 'outputFormat'],
      [{ count: 1, quality: 'high', aspectRatio: '2:3' }, 'MISSING_SPEC', 'requestedSpec.size'],
      [{ ...valid, count: undefined }, 'MISSING_SPEC', 'requestedSpec.count'],
      [{ ...valid, quality: undefined }, 'MISSING_SPEC', 'requestedSpec.quality'],
      [{ ...valid, count: 3 }, 'INVALID_ARGUMENT', 'requestedSpec.count'],
    ]
    for (const [spec, expected, field] of cases) {
      const parameterSources = Object.fromEntries(Object.entries(spec).filter(([, value]) => value !== undefined).map(([key]) => [key, 'user' as const]))
      await assert.rejects(f.service.generateTaskMedia('task-a', { profileId: 'mock-image', operation: 'edit', localAssetIds: [asset.localAssetId],
        creativeBrief: 'poster', protocolVersion: 3, requestedSpec: spec, parameters: spec, parameterSources, specRevision: 1 }), error => {
        assert.ok(error instanceof AppError, String(error))
        assert.equal(error.code, expected)
        assert.equal(error.details?.field, field)
        assert.equal(error.details?.stage, 'input-validation')
        assert.equal(error.details?.submissionState, 'not_submitted')
        assert.equal(error.details?.billingState, 'not_reserved')
        return true
      })
    }
    assert.equal(f.approvalRequests.length, 0)
    assert.equal(token.mock.callCount(), 0)
    assert.equal(fetch.mock.callCount(), 0)
    assert.deepEqual(await f.store.listJobs(owner), [])
  })

  it('accepts a quoted pixel size derived from explicit dimensions without adding generation defaults', async () => {
    const gateway = new MockMediaGateway({ initialStatus: 'SUCCEEDED' })
    const quote = gateway.quote.bind(gateway)
    gateway.quote = async (...args) => ({ ...await quote(...args),
      effectiveSpec: { ...args[1].requestedSpec, size: '1600x2400' } })
    const f = await fixture({}, gateway)
    f.employee.media = { protocolVersion: 3, executionAvailable: true, defaultProfileId: 'image-v3', tools: ['image_generate'], profiles: [{
      profileId: 'image-v3', kind: 'image', displayName: 'V3', configVersion: 'cfg', operations: ['generate'], executionMode: 'sync-response',
      capabilities: { supportsReferenceImage: false },
    }] }
    const spec = { width: 1600, height: 2400, count: 1, quality: 'high' }
    const view = await f.service.generateTaskMedia('task-a', { profileId: 'image-v3', operation: 'generate', localAssetIds: [],
      creativeBrief: 'poster', protocolVersion: 3, parameters: spec, requestedSpec: spec,
      parameterSources: { width: 'user', height: 'user', count: 'model', quality: 'model' }, specRevision: 1 })
    await f.service.waitForRun('task-a', view.runId)
    assert.equal(gateway.calls.submit.length, 1)
    assert.deepEqual(gateway.calls.submit[0].request.requestedSpec, spec)
    const saved = await f.store.getJob(owner, 'task-a', view.jobId)
    assert.deepEqual(saved?.quote.effectiveSpec, { ...spec, size: '1600x2400' })
    assert.deepEqual(saved?.input.requestedSpec, spec)
  })

  for (const [tool, forbiddenOperation] of [['image_generate', 'edit'], ['image_edit', 'generate']] as const) {
    it(`rejects ${forbiddenOperation} before reference upload or quote when only ${tool} is authorized`, async () => {
      const f = await fixture()
      f.employee.media = { protocolVersion: 3, executionAvailable: true, defaultProfileId: 'image-v3', tools: [tool], profiles: [{
        profileId: 'image-v3', kind: 'image', displayName: 'V3', configVersion: 'cfg', operations: ['generate', 'edit'], executionMode: 'sync-response',
        capabilities: { supportsReferenceImage: true },
      }] }
      const spec = { count: 1 }
      await assert.rejects(f.service.generateTaskMedia('task-a', { profileId: 'image-v3', operation: forbiddenOperation,
        localAssetIds: forbiddenOperation === 'edit' ? ['reference-a'] : [], creativeBrief: 'poster', protocolVersion: 3,
        parameters: spec, requestedSpec: spec, parameterSources: { count: 'user' }, specRevision: 1 }), code('INVALID_ARGUMENT'))
      assert.equal(f.gateway.calls.uploadReference.length, 0)
      assert.equal(f.gateway.calls.quote.length, 0)
      assert.equal(f.gateway.calls.submit.length, 0)
      assert.equal(f.approvalRequests.length, 0)
    })
  }

  it('quotes free specifications without host defaults and rejects a changed quote before submitting', async () => {
    const gateway = new MockMediaGateway()
    gateway.quote = async (_subscriptionId, request) => {
      gateway.calls.quote.push({ subscriptionId: _subscriptionId, request: structuredClone(request) })
      return { quoteId: 'quote-v3', requestHash: request.requestHash, expiresAt: Date.now() + 60000, status: 'quoted',
        amount: '0', currency: 'MOCK', authorized: true, budgetAuthorized: true, allowUnknownCost: false,
        effectiveSpec: { ...request.requestedSpec, quality: 'medium' } }
    }
    const f = await fixture({}, gateway)
    f.employee.media = { protocolVersion: 3, executionAvailable: true, defaultProfileId: 'image-v3', tools: ['image_generate'], profiles: [{
      profileId: 'image-v3', kind: 'image', displayName: 'V3', configVersion: 'cfg', operations: ['generate'], executionMode: 'sync-response',
      capabilities: { supportsReferenceImage: false },
    }] }
    const spec = { width: 1600, height: 2400, quality: 'ultra' }
    await assert.rejects(f.service.generateTaskMedia('task-a', { profileId: 'image-v3', operation: 'generate', localAssetIds: [],
      creativeBrief: 'poster', protocolVersion: 3, parameters: spec, requestedSpec: spec,
      parameterSources: { width: 'user', height: 'model', quality: 'model' }, specRevision: 1 }), code('SPEC_CONFLICT'))
    assert.equal(gateway.calls.submit.length, 0)
    assert.deepEqual(gateway.calls.quote[0].request.requestedSpec, spec)
    assert.deepEqual(gateway.calls.quote[0].request.parameters, spec)
    assert.equal('count' in gateway.calls.quote[0].request.requestedSpec!, false)
    assert.equal(f.approvalRequests.length, 0)
  })
})

function png(width: number, height: number): Buffer {
  const chunk = (kind: string, bytes: Buffer): Buffer => {
    const data = Buffer.concat([Buffer.from(kind), bytes]); let crc = 0xffffffff
    for (const byte of data) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0) }
    const length = Buffer.alloc(4), checksum = Buffer.alloc(4)
    length.writeUInt32BE(bytes.length); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
    return Buffer.concat([length, data, checksum])
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(height * (1 + width * 3)))), chunk('IEND', Buffer.alloc(0))])
}

describe('V3 image output verification', () => {
  async function outputFixture(spec: MediaGenerationInput['parameters'], options: { count?: number; localSecondWide?: boolean; unknownDimensions?: boolean } = {}) {
    const gateway = new MockMediaGateway({ initialStatus: 'SUCCEEDED' })
    const quote = gateway.quote.bind(gateway)
    gateway.quote = async (...args) => ({ ...await quote(...args), effectiveSpec: args[1].requestedSpec })
    const submit = gateway.submit.bind(gateway)
    gateway.submit = async (subscriptionId, request, signal) => {
      const receipt = await submit(subscriptionId, { ...request, parameters: { ...request.parameters, count: options.count ?? spec.count ?? 1 } }, signal)
      return { ...receipt, billingStatus: 'SETTLED', recovery: { canQuery: false, canCancel: false, canDownload: true }, outputs: receipt.outputs.map(output =>
        options.unknownDimensions ? { outputId: output.outputId, mime: output.mime, width: null, height: null, size: null, expiresAt: output.expiresAt } : output) }
    }
    if (options.localSecondWide) {
      gateway.content = async (_subscriptionId, _receiptId, outputId) => (async function* () { yield png(outputId.endsWith('-2') ? 2 : 1, 1) })()
    }
    const f = await fixture({ policy: async () => policy() }, gateway)
    f.employee.media = { protocolVersion: 3, executionAvailable: true, defaultProfileId: 'image-v3', tools: ['image_generate'], profiles: [{
      profileId: 'image-v3', kind: 'image', displayName: 'V3', configVersion: 'cfg', operations: ['generate'], executionMode: 'sync-response',
      capabilities: { supportsReferenceImage: false },
    }] }
    const view = await f.service.generateTaskMedia('task-a', { profileId: 'image-v3', operation: 'generate', localAssetIds: [], creativeBrief: 'poster',
      protocolVersion: 3, parameters: spec, requestedSpec: spec, parameterSources: Object.fromEntries(Object.entries(spec).filter(([, value]) => value !== undefined).map(([key]) => [key, 'user' as const])), specRevision: 1 })
    await f.service.waitForRun('task-a', view.runId)
    return { ...f, job: (await f.store.getJob(owner, 'task-a', view.jobId))! }
  }

  for (const [name, spec] of [
    ['width', { width: 2, count: 1 }], ['height', { height: 2, count: 1 }],
    ['size', { size: '2x1', count: 1 }], ['aspect ratio', { aspectRatio: '2:1', count: 1 }],
    ['MIME', { outputFormat: 'image/webp', count: 1 }],
  ] as const) it(`detects ${name} mismatch from receipt outputs without actualSpec while retaining originals and settled billing`, async () => {
    const f = await outputFixture(spec)
    assert.equal(f.job.errorCode, 'OUTPUT_SPEC_MISMATCH')
    assert.equal(f.job.actualSpec, undefined)
    assert.equal(f.job.generationStatus, 'SUCCEEDED')
    assert.equal(f.job.billingStatus, 'SETTLED')
    assert.equal(f.job.saveStatus, 'SAVED')
    assert.equal((await f.store.listAssets(owner, 'task-a')).length, 1)
    assert.equal(f.gateway.calls.submit.length, 1)
  })

  for (const count of [1, 3]) it(`detects returned count ${count} differing from requested two without rejecting deliverable originals`, async () => {
    const f = await outputFixture({ count: 2 }, { count })
    assert.equal(f.job.errorCode, 'OUTPUT_SPEC_MISMATCH')
    assert.equal(f.job.saveStatus, 'SAVED')
    assert.equal((await f.store.listAssets(owner, 'task-a')).length, count)
  })

  it('checks every locally inspected file when receipt dimensions are unknown and the first image matches', async () => {
    const f = await outputFixture({ width: 1, height: 1, aspectRatio: '1:1', count: 2 }, { unknownDimensions: true, localSecondWide: true })
    assert.equal(f.job.errorCode, 'OUTPUT_SPEC_MISMATCH')
    assert.equal(f.job.actualSpec, undefined)
    assert.equal(f.job.billingStatus, 'SETTLED')
    assert.equal(f.job.saveStatus, 'SAVED')
    const assets = await f.store.listAssets(owner, 'task-a')
    assert.deepEqual(assets.map(asset => asset.width).sort(), [1, 2])
    assert.equal((await f.service.getTaskMedia('task-a')).jobs[0].error, 'OUTPUT_SPEC_MISMATCH')
    assert.equal(f.gateway.calls.submit.length, 1)
  })

  it('does not invent measured quality or mismatch equivalent ratios when all known dimensions agree', async () => {
    const f = await outputFixture({ width: 1, height: 1, aspectRatio: '2:2', quality: 'ultra', count: 1 })
    assert.notEqual(f.job.errorCode, 'OUTPUT_SPEC_MISMATCH')
    assert.equal(f.job.actualSpec, undefined)
    assert.equal(f.job.saveStatus, 'SAVED')
  })

  it('delivers and restores seventeen outputs without an arbitrary per-receipt or persistence count cap', async () => {
    const f = await outputFixture({ count: 17 })
    assert.equal(f.job.outputs.length, 17)
    assert.equal((await f.store.listAssets(owner, 'task-a')).length, 17)
    assert.equal(f.job.saveStatus, 'SAVED')
    assert.notEqual(f.job.errorCode, 'OUTPUT_SPEC_MISMATCH')
    const restored = await new MediaStore(f.root).getJob(owner, 'task-a', f.job.jobId)
    assert.equal(restored?.outputs.length, 17)
    assert.equal(f.gateway.calls.submit.length, 1)
  })

  it('saves and restores a new request after an optional field was filled and cleared', async () => {
    const f = await outputFixture({ count: 1, quality: undefined })
    assert.deepEqual(f.job.input.parameters, { count: 1 })
    assert.deepEqual(f.job.request.requestedSpec, { count: 1 })
    assert.deepEqual(f.job.quote.effectiveSpec, { count: 1 })
    assert.equal(f.job.saveStatus, 'SAVED')
    const restored = await new MediaStore(f.root).getJob(owner, 'task-a', f.job.jobId)
    assert.deepEqual(restored?.input.requestedSpec, { count: 1 })
    assert.equal(f.gateway.calls.submit.length, 1)
  })
})
