import { afterEach, test } from 'node:test'
import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as videoFixture from '../../src/shared/fixtures/media-video-v1.json'
import { videoRuntimeSchema } from '../../src/shared/video-media'
import { sepVideoToVideoRuntimeFixture } from '../../src/shared/fixtures/sep-media-runtime-v3'
import type { VideoReferenceSource } from '../../src/shared/video-host'
import type { MediaAssetView } from '../../src/shared/media'
import { SEP_MEDIA_MOCK_PNG_BASE64 } from '../common/platform/sep-media-gateway-contract'
import { AttachmentStore } from '../data/attachment-store'
import { ArrangementMediaAssets } from '../data/arrangement-media-assets'
import { MediaStore } from '../data/media-store'
import { MockMediaGateway, MOCK_MEDIA_CAPABILITIES, MOCK_MEDIA_PNG } from '../data/mock-media-gateway'
import { MOCK_VIDEO_BYTES, MockVideoMediaGateway } from '../data/mock-video-media-gateway'
import { ConversationArtifactStore } from '../data/conversation-artifact-store'
import { LocalMediaRuntime } from '../runtime/local-media-runtime'
import { bindConversationMediaPath } from '../runtime/conversation-media-path'
import { runtimeFileToolPolicy } from '../runtime/file-tool-policy'
import { localMediaTarget } from '../domain/local-media-platform'
import { videoOutputAssetId } from '../domain/video-media'
import { VideoStore } from '../data/video-store'
import { VideoReferenceStore } from '../data/video-reference-store'
import { createVideoScopeAdapter } from '../data/video-scope-adapter'
import { TaskManager } from '../runtime/task-manager'
import { TaskRuntime } from '../runtime/task-runtime'
import { extractAttachment } from '../runtime/attachment-extractor'
import { TaskRunStore } from '../data/task-run-store'
import { WorkPlanStore } from '../data/work-plan-store'
import { effectivePermissionPolicy } from '../domain/arrangement-plan'
import type { ConversationMediaPort } from '../domain/conversation-media'
import { AttachmentService } from './attachment-service'
import { ConversationMediaService } from './conversation-media-service'
import { MediaService } from './media-service'
import { VideoRunService } from './video-run-service'
import { ConversationVideoRunService } from './conversation-video-run-service'
import type { MockVideoHostOptions } from './mock-video-host-service'

const owner = { memberId: 'member-a', enterpriseId: 'enterprise-a' }
const other = { memberId: 'member-b', enterpriseId: 'enterprise-a' }
const png = Buffer.from(SEP_MEDIA_MOCK_PNG_BASE64, 'base64')
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sep-chat-media-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const manager = new TaskManager(root)
  await manager.initialize()
  await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
  const task = await manager.createTask('Product video', 'Animate the uploaded product', join(root, 'workspace'), 'subscription-a')
  const scope = { currentScope: () => manager.getCurrentUserScope() }
  const attachments = new AttachmentService(new AttachmentStore(root, undefined, extractAttachment), () => scope.currentScope())
  const images = new MediaStore(root), videos = new VideoStore(root)
  const assets = new ArrangementMediaAssets(root, images, videos, attachments)
  const videoRuntime = videoRuntimeSchema.parse(videoFixture.runtime)
  const employee = { subscriptionId: 'subscription-a', modelId: 'model-a', gatewayUrl: 'http://unused', media: MOCK_MEDIA_CAPABILITIES, video: videoRuntime }
  const gateway = new MockVideoMediaGateway()
  const uploaded: Uint8Array[] = []
  const videoOptions: MockVideoHostOptions = {
    mock: true, scope, store: videos, authorizationRevision: () => 1,
    getTask: id => manager.getTask(id), authorize: async () => videoRuntime, authorizeRecovery: async () => {},
    gateway: () => ({
      quote: gateway.quote.bind(gateway), submit: gateway.submit.bind(gateway), findReceipt: gateway.findReceipt.bind(gateway),
      getReceipt: gateway.getReceipt.bind(gateway), content: gateway.content.bind(gateway),
      uploadReference: async bytes => {
        uploaded.push(bytes)
        return { mock: true, referenceId: `ref-${uploaded.length}`, mimeType: 'image/png', byteLength: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'), width: 1, height: 1, expiresAt: new Date(Date.now() + 60_000).toISOString() }
      },
    }),
    ...createVideoScopeAdapter(root, images, videos),
    tracker: { floorMs: 1, maxAttempts: 4, budgetMs: 5000 },
  }
  const video = new VideoRunService(videoOptions)
  const mediaGateway = new MockMediaGateway()
  const media = new MediaService({ scope, store: images, gateway: mediaGateway, getTask: id => manager.getTask(id),
    authorize: async () => employee, requestApproval: async () => true, pollFloorMs: 1, maxAttempts: 4 })
  cleanup.push(() => media.stopAll(), () => video.stopAll())
  const options = { scope, images, videos, assets, media, getTask: (id: string) => manager.getTask(id) }
  const service = new ConversationMediaService(options)
  const runInput = { taskId: task.id, runId: 'run-a', subscriptionId: employee.subscriptionId, employee, requestApproval: async () => true }
  async function attach(bytes = png, displayName = 'product.png') {
    const file = join(root, displayName)
    await writeFile(file, bytes)
    const session = await attachments.beginSession({ kind: 'conversation', taskId: task.id })
    const item = (await attachments.importFiles(session.sessionId, 'import', [file]))[0]!.item!
    const snapshot = await attachments.claimTask(session.sessionId, task.id, [{ attachmentId: item.attachmentId, sha256: item.sha256 }])
    const resolved = await attachments.resolveTaskInputs(owner, task.id, snapshot.attachments)
    return { item: { ...item, ...snapshot.attachments[0] }, snapshot, resolved }
  }
  async function tools(input: Partial<Parameters<ConversationMediaPort['prepareRun']>[0]> = {}) {
    const host = await video.prepareRun(runInput)
    assert.ok(host)
    return (await service.prepareRun({ taskId: task.id, runId: runInput.runId, attachments: [], signal: new AbortController().signal, video: host, ...input })).video!
  }
  async function generateImage(taskId = task.id) {
    const host = await media.prepareRun({ ...runInput, taskId })
    assert.ok(host)
    await host.execute('media_generate_image', { creativeBrief: 'A product photograph', parameters: { aspectRatio: '1:1', count: 1, size: 'small', quality: 'standard' } })
    await media.waitForRun(taskId, runInput.runId)
    return (await images.listAssets(owner, taskId)).find(asset => asset.source === 'output')!
  }
  return { root, manager, task, scope, attachments, images, videos, assets, employee, video, videoOptions, media, mediaGateway, service, options, gateway, uploaded, runInput, attach, tools, generateImage }
}

type ReferenceView = { referenceAssets: MediaAssetView[]; referenceSources: VideoReferenceSource[] }

test('pasted video is listed without uploading and only the selected scoped attachment is bound', async () => {
  const f = await fixture()
  const bytes = Buffer.from('000000186674797069736f6d0000020069736f6d6d703431', 'hex')
  const path = join(f.root, 'clip.mp4')
  await writeFile(path, bytes)
  const session = await f.attachments.beginSession({ kind: 'conversation', taskId: f.task.id })
  const { item } = await f.attachments.importFile(owner, session.sessionId, 'paste', path, 'paste-file')
  const snapshot = await f.attachments.claimTask(session.sessionId, f.task.id, [item])
  await f.attachments.storage({ action: 'pin', file: { taskId: f.task.id, ...snapshot.attachments[0]! } })
  const { attachments } = await f.attachments.resolveTaskInputs(owner, f.task.id, snapshot.attachments)
  const store = new VideoReferenceStore(f.root)
  const scope = { ...owner, subscriptionId: f.employee.subscriptionId }
  let submissions = 0
  const video = {
    names: ['video_get_job', 'video_from_video'] as const,
    execute: async (name: string, raw: unknown) => {
      if (name === 'video_get_job') return { referenceAssets: [], referenceVideos: [] }
      submissions++
      const { localVideoAssetIds } = raw as { localVideoAssetIds: string[] }
      const selected = await store.open(scope, f.task.id, localVideoAssetIds[0]!)
      assert.deepEqual(Buffer.from(await selected.file.arrayBuffer()), bytes)
      return { id: selected.asset.localAssetId }
    },
  }
  const service = new ConversationMediaService({ ...f.options, videoReferences: store })
  const tools = (await service.prepareRun({ taskId: f.task.id, runId: 'run-video', attachments,
    signal: new AbortController().signal, video })).video!
  const view = await tools.execute('video_get_job', {}) as { referenceVideos: Array<{ localAssetId: string; name: string }> }
  assert.deepEqual(view.referenceVideos.map(ref => ref.name), ['clip.mp4'])
  assert.equal((await store.list(scope, f.task.id)).length, 0)
  assert.equal(submissions, 0)
  const input = { creativeBrief: 'Use the source video', localVideoAssetIds: [view.referenceVideos[0]!.localAssetId],
    protocolVersion: 3, requestedSpec: { durationSeconds: 4 }, specRevision: 1, parameterSources: { durationSeconds: 'model' } }
  const attachment = attachments[0]!
  const foreign = await f.manager.createTask('Other task', 'Other task', join(f.root, 'other'), scope.subscriptionId)
  await assert.rejects(store.bindAttachment(scope, foreign.id, attachment, new AbortController().signal, () => {}))
  const altered = Buffer.from(bytes)
  altered[altered.length - 1] ^= 1
  // The pinned snapshot must still provide the original bytes checked by execute().
  await writeFile(path, altered)
  await tools.execute('video_from_video', input)
  await tools.execute('video_from_video', input)
  assert.equal((await store.list(scope, f.task.id)).length, 1)
  assert.equal(submissions, 2)
})

test('a changed video cannot be bound after its unpinned snapshot has been cleaned', async () => {
  const f = await fixture()
  const bytes = Buffer.from('000000186674797069736f6d0000020069736f6d6d703431', 'hex')
  const { resolved } = await f.attach(bytes, 'clip.mp4')
  const attachment = resolved.attachments[0]!
  const store = new VideoReferenceStore(f.root)
  const scope = { ...owner, subscriptionId: f.employee.subscriptionId }
  assert.equal((await f.attachments.storage({ action: 'clean' })).usedBytes, 0)
  bytes[bytes.length - 1] ^= 1
  await writeFile(join(f.root, 'clip.mp4'), bytes)
  await assert.rejects(store.bindAttachment(scope, f.task.id, attachment, new AbortController().signal, () => {}), /ATTACHMENT_ORIGINAL_MISSING/)
  assert.equal((await store.list(scope, f.task.id)).length, 0)
})
const videoInput = (id: string) => ({ creativeBrief: 'Animate this product', localAssetIds: [id],
  parameters: { ...videoFixture.quoteRequest.parameters, resolution: '720p', outputFormat: 'video/mp4' } })

const imageInput = { creativeBrief: 'Keep the product and replace its background', operation: 'edit',
  parameters: { aspectRatio: '1:1', count: 1, size: 'small', quality: 'standard' } }

test('image conversations keep capability discovery and new images available after an unknown submission', async context => {
  const f = await fixture()
  const submit = f.mediaGateway.submit.bind(f.mediaGateway)
  context.mock.method(f.mediaGateway, 'submit', async (...args: Parameters<typeof submit>) => {
    if (args[1].creativeBrief === 'Cover') throw new Error('No response to the original submission')
    return submit(...args)
  })
  const host = await f.media.prepareRun({ ...f.runInput, allowImageReplacement: true })
  const tools = (await f.service.prepareRun({ ...f.runInput, attachments: [], media: host, signal: new AbortController().signal })).media!
  const cover = await tools.execute('media_generate_image', { ...imageInput, operation: 'generate', creativeBrief: 'Cover' }) as { jobId: string; generationStatus: string }
  assert.equal(cover.generationStatus, 'SUBMISSION_UNKNOWN')
  const view = await tools.execute('media_get_capabilities', {}) as { unconfirmedJobs: { jobId: string; replacementAvailable: boolean }[] }
  assert.deepEqual(view.unconfirmedJobs.map(job => [job.jobId, job.replacementAvailable]), [[cover.jobId, false]])
  await tools.execute('media_generate_image', { ...imageInput, operation: 'generate', creativeBrief: 'Body illustration' })
  await f.media.waitForRun(f.task.id, f.runInput.runId, { allowIncomplete: true })
  assert.equal((await f.images.listJobs(owner, f.task.id)).find(job => job.input.creativeBrief === 'Body illustration')?.saveStatus, 'SAVED')
  assert.equal(f.mediaGateway.calls.submit.length, 1)
})

test('image-only conversations discover named attachments and preserve selected reference order', async () => {
  const f = await fixture(), first = await f.attach(png, 'first.png'), second = await f.attach(MOCK_MEDIA_PNG, 'second.png')
  const host = await f.media.prepareRun(f.runInput)
  const tools = (await f.service.prepareRun({ taskId: f.task.id, runId: 'run-a',
    attachments: [...first.resolved.attachments, ...second.resolved.attachments], signal: new AbortController().signal, media: host })).media!
  const view = await tools.execute('media_get_capabilities', {}) as ReferenceView
  assert.deepEqual(view.referenceSources.map(source => source.source === 'attachment' && source.displayName), ['first.png', 'second.png'])
  assert.equal((await f.images.listJobs(owner, f.task.id)).length, 0)
  const selected = view.referenceSources[1]!.localAssetId
  await assert.rejects(tools.execute('media_generate_image', imageInput), { code: 'INVALID_ARGUMENT' })
  await tools.execute('media_generate_image', { ...imageInput, localAssetIds: [selected, view.referenceSources[0]!.localAssetId] })
  await f.media.waitForRun(f.task.id, 'run-a')
  const jobs = await f.images.listJobs(owner, f.task.id)
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0]!.input.operation, 'edit')
  assert.deepEqual(jobs[0]!.input.localAssetIds, [selected, view.referenceSources[0]!.localAssetId])
})

test('image reference discovery converts saved outputs but never makes them implicit next-turn inputs', async () => {
  const f = await fixture(), attached = await f.attach(), output = await f.generateImage()
  const prepare = async (runId: string, attachments = attached.resolved.attachments) => {
    const host = await f.media.prepareRun({ ...f.runInput, runId })
    return (await f.service.prepareRun({ taskId: f.task.id, runId, attachments, signal: new AbortController().signal, media: host })).media!
  }
  const tools = await prepare('run-edit')
  const view = await tools.execute('media_get_capabilities', {}) as ReferenceView
  assert.ok(view.referenceSources.some(source => source.source === 'generated' && source.sourceArtifactId === output.localAssetId))
  await tools.execute('media_generate_image', { ...imageInput, localAssetIds: [output.localAssetId] })
  await f.media.waitForRun(f.task.id, 'run-edit')
  const next = await prepare('run-b', [])
  const nextView = await next.execute('media_get_capabilities', {}) as ReferenceView
  assert.ok(nextView.referenceSources.every(source => source.source !== 'attachment'))
  await next.execute('media_generate_image', { ...imageInput, operation: 'generate' })
  await f.media.waitForRun(f.task.id, 'run-b')
  const jobs = await f.images.listJobs(owner, f.task.id)
  assert.equal(jobs.length, 3)
  assert.equal(jobs.at(-1)!.input.operation, 'generate')
  assert.deepEqual(jobs.at(-1)!.input.localAssetIds, [])
})

test('image reference bridge preserves edit permissions, cancellation and task ownership', async () => {
  const f = await fixture(), attached = await f.attach(), controller = new AbortController()
  const employee = { ...f.employee, media: { ...MOCK_MEDIA_CAPABILITIES,
    profiles: MOCK_MEDIA_CAPABILITIES.profiles.map(profile => ({ ...profile, operations: ['generate'] as Array<'generate' | 'edit'> })) } }
  const host = await f.media.prepareRun({ ...f.runInput, employee })
  const tools = (await f.service.prepareRun({ taskId: f.task.id, runId: 'run-a', attachments: attached.resolved.attachments,
    signal: controller.signal, media: host })).media!
  const view = await tools.execute('media_get_capabilities', {}) as ReferenceView
  await assert.rejects(tools.execute('media_generate_image', { ...imageInput, localAssetIds: [view.referenceAssets[0]!.localAssetId] }))
  const foreign = await f.manager.createTask('Other', 'Other', join(f.root, 'other'), 'subscription-a')
  const output = await f.generateImage(foreign.id)
  await assert.rejects(tools.execute('media_generate_image', { ...imageInput, localAssetIds: [output.localAssetId] }), { code: 'NOT_FOUND' })
  assert.equal((await f.images.listJobs(owner, f.task.id)).length, 0)
  controller.abort(new Error('Conversation cancelled'))
  await assert.rejects(tools.execute('media_get_capabilities', {}), /Conversation cancelled/)
})

test('conversation uploads its actual image attachment and saves the generated video through the existing host', async () => {
  const f = await fixture(), attached = await f.attach()
  const tools = await f.tools({ attachments: attached.resolved.attachments })
  const view = await tools.execute('video_get_job', {}) as ReferenceView
  assert.equal(view.referenceAssets.length, 1)
  assert.deepEqual(view.referenceSources, [{ localAssetId: view.referenceAssets[0]!.localAssetId,
    source: 'attachment', attachmentId: attached.item.attachmentId, displayName: 'product.png' }])
  assert.equal(f.uploaded.length, 0, 'Registering and querying references must not upload or submit anything')
  assert.equal(f.gateway.calls.quote, 0)
  const result = await tools.execute('video_from_image', videoInput(view.referenceAssets[0]!.localAssetId)) as { generationStatus: string; saveStatus: string }
  assert.equal(result.generationStatus, 'SUCCEEDED')
  assert.equal(result.saveStatus, 'SAVED')
  assert.deepEqual(Buffer.from(f.uploaded[0]!), png)
  assert.equal(f.gateway.calls.submit, 1)
})

const ffmpegBin = process.env.SEP_LOCAL_MEDIA_DEV_DIR
test('native conversation can push in locally or trim, extract a frame, generate and assemble verified vertical video',
  { skip: !ffmpegBin || !localMediaTarget(process.platform, process.arch) }, async () => {
    const f = await fixture()
    const photo = await f.attach(png, 'photo.png')
    const clip = await f.attach(MOCK_VIDEO_BYTES, 'product.mp4')
    const workspace = join(f.root, 'workspace')
    await mkdir(workspace, { recursive: true })
    const artifacts = new ConversationArtifactStore()
    const directory = await artifacts.prepare(workspace, f.task.id)
    assert.equal(directory.status, 'ready')
    const signal = new AbortController().signal
    const makeBinding = (attachments = [...clip.resolved.attachments, ...photo.resolved.attachments]) => new LocalMediaRuntime(ffmpegBin!, async () => f.root).bind({
      attachments, resolveAttachment: async ({ attachmentId, sha256 }) => (await f.attachments.resolveTaskInputs(owner, f.task.id, [{ attachmentId, sha256 }])).attachments[0],
      assertActive: bounded => bounded?.throwIfAborted(), runSignal: signal,
      artifactPath: join(workspace, directory.relativePath), artifactRelativePath: directory.relativePath,
      checkArtifact: async () => (await artifacts.prepare(workspace, f.task.id)).status === 'ready', authorize: async () => true,
    })
    const local = makeBinding(), otherRun = makeBinding()
    cleanup.push(() => local.dispose(), () => otherRun.dispose())
    const pushIn = await local.execute({ operation: 'compose', clips: [{ kind: 'image', attachmentId: photo.item.attachmentId, duration: 5, motion: 'zoom-in' }],
      aspect: '9:16' }) as { file: string; durationSeconds: number }
    assert.ok(pushIn.file.endsWith('.mp4'))
    assert.equal(pushIn.durationSeconds, 5)
    assert.equal(f.uploaded.length, 0)
    assert.equal(f.gateway.calls.submit, 0)
    const trim = await local.execute({ operation: 'trim', attachmentId: clip.item.attachmentId, start: 0, end: 1, intermediate: true }) as { assetId: string; file?: string }
    assert.equal(trim.file, undefined)
    assert.equal(await otherRun.resolveInput(trim.assetId, signal), undefined)
    const frame = await local.execute({ operation: 'frame', attachmentId: trim.assetId, at: 0.6, intermediate: true }) as { assetId: string; file?: string }
    assert.equal(frame.file, undefined)
    assert.deepEqual(await artifacts.scan(workspace, f.task.id), [pushIn.file])
    const frameInput = (await local.resolveInput(frame.assetId, signal))!
    const frameBytes = await readFile(frameInput.readPath!)
    const tools = await f.tools({ subscriptionId: f.employee.subscriptionId, attachments: clip.resolved.attachments, localMedia: local, signal })
    await assert.rejects(tools.execute('video_from_image', videoInput('local_' + 'b'.repeat(32))), { code: 'NOT_FOUND' })
    const corrupt = Buffer.from(frameBytes)
    corrupt[corrupt.length - 1] ^= 1
    await writeFile(frameInput.readPath!, corrupt)
    await assert.rejects(tools.execute('video_from_image', videoInput(frame.assetId)), { code: 'NOT_FOUND' })
    assert.equal(f.uploaded.length, 0)
    await writeFile(frameInput.readPath!, frameBytes)
    const job = await tools.execute('video_from_image', videoInput(frame.assetId)) as { saveStatus: string; chainAssetIds: string[] }
    assert.equal(job.saveStatus, 'SAVED')
    assert.equal(job.chainAssetIds.length, 1)
    assert.deepEqual(f.uploaded.map(bytes => Buffer.from(bytes)), [frameBytes])
    assert.equal(f.gateway.calls.submit, 1)
    const generatedId = job.chainAssetIds[0]!
    assert.equal(await otherRun.resolveInput(generatedId, signal), undefined)
    const final = await local.execute({ operation: 'compose', clips: [{ kind: 'video', attachmentId: trim.assetId },
      { kind: 'video', attachmentId: generatedId, start: 0, end: 1 }], aspect: '9:16' }) as { file: string; durationSeconds: number }
    assert.ok(final.file.endsWith('.mp4'))
    assert.equal(final.durationSeconds, 2)
    assert.deepEqual((await artifacts.scan(workspace, f.task.id)).sort(), [pushIn.file, final.file].sort())
    await local.dispose()
    await assert.rejects(local.resolveInput(frame.assetId, signal), /运行已结束/)
    await assert.rejects(readFile(frameInput.readPath!), { code: 'ENOENT' })
  })

test('a later turn can select an earlier cut instead of the newest cut after task reload',
  { skip: !ffmpegBin || !localMediaTarget(process.platform, process.arch) }, async () => {
    const f = await fixture(), clip = await f.attach(MOCK_VIDEO_BYTES, 'original.mp4')
    const signal = new AbortController().signal, workspace = join(f.root, 'workspace')
    await mkdir(workspace, { recursive: true })
    const store = new ConversationArtifactStore(), dir = await store.prepare(workspace, f.task.id)
    assert.equal(dir.status, 'ready')
    await f.manager.admitTask(f.task.id, 'run-cuts')
    const options = { assertActive: () => signal.throwIfAborted(), runSignal: signal, artifactPath: join(workspace, dir.relativePath),
      artifactRelativePath: dir.relativePath, checkArtifact: async () => (await store.prepare(workspace, f.task.id)).status === 'ready', authorize: async () => true }
    const runtime = new LocalMediaRuntime(ffmpegBin!, async () => f.root)
    const first = runtime.bind({ ...options, runId: 'run-cuts', attachments: clip.resolved.attachments, resolveAttachment: async () => clip.resolved.attachments[0],
      registerOutput: (file, localMedia) => f.manager.addTaskFile(f.task.id, file, undefined, { runId: 'run-cuts', signal, localMedia }) })
    const cut = async (end: number, intermediate = false) => first.execute({ operation: 'trim', attachmentId: clip.item.attachmentId, start: 0, end, intermediate }) as Promise<{ assetId: string; file: string }>
    const current = await f.service.prepareRun({ taskId: f.task.id, runId: 'run-cuts', signal,
      attachments: clip.resolved.attachments, localMedia: first })
    const ordinals = async () => {
      const result = await current.localMedia!.execute({ operation: 'list' }) as { files: Array<{ attachmentId: string; ordinal?: number }> }
      return result.files.map(file => [file.attachmentId, file.ordinal])
    }
    assert.deepEqual(await ordinals(), [[clip.item.attachmentId, 1]])
    const older = await cut(1), newer = await cut(0.6), scratch = await cut(0.5, true)
    assert.deepEqual(await ordinals(), [[clip.item.attachmentId, 1], [older.assetId, 2], [newer.assetId, 3], [scratch.assetId, undefined]])
    await first.dispose()
    await f.manager.clearTaskRun(f.task.id, 'run-cuts')
    const manager = new TaskManager(f.root)
    await manager.initialize()
    await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
    const history = (await manager.getTask(f.task.id))!.localMediaReceipts
    const next = runtime.bind({ ...options, attachments: [], resolveAttachment: async () => undefined, history })
    cleanup.push(() => next.dispose())
    const { localMedia } = await f.service.prepareRun({ taskId: f.task.id, runId: 'follow-up', signal, attachments: [], localMedia: next,
      userMessages: new Map([['run-cuts', { id: 'cut-message', content: '剪两个版本' }]]) })
    const { files } = await localMedia!.execute({ operation: 'list' }) as { files: Array<{ attachmentId: string; sourceIds: string[];
      messageId: string; operation: string; trimRange: number[]; durationSeconds: number }> }
    assert.equal(files[0]!.messageId, 'cut-message')
    assert.equal(files[0]!.operation, 'trim')
    assert.deepEqual(files.map(file => file.trimRange), [[0, 1], [0, 0.6]])
    assert.ok(files[0]!.durationSeconds > files[1]!.durationSeconds)
    assert.deepEqual(files.map(item => item.attachmentId), [older.assetId, newer.assetId])
    assert.deepEqual(files[0]!.sourceIds, [clip.item.attachmentId])
    assert.equal(await next.resolveInput(scratch.assetId, signal), undefined)
    const result = await next.execute({ operation: 'trim', attachmentId: older.assetId, start: 0, end: 0.9 }) as { durationSeconds: number }
    assert.ok(result.durationSeconds > 0.8)
    const path = join(workspace, older.file)
    await writeFile(path, Buffer.alloc((await readFile(path)).length))
    assert.equal(await next.resolveInput(older.assetId, signal), undefined)
    assert.ok(await next.resolveInput(newer.assetId, signal))
  })

test('video-to-video binds verified extensionless attachment snapshots by content and rejects foreign IDs', async () => {
  const f = await fixture()
  const { item, resolved } = await f.attach(MOCK_VIDEO_BYTES, 'product.mp4')
  const runtime = videoRuntimeSchema.parse(sepVideoToVideoRuntimeFixture())
  const videoReferences = new VideoReferenceStore(f.root)
  const dispatched: unknown[] = []
  const subscriptionId = f.employee.subscriptionId
  const { video } = await new ConversationMediaService({ ...f.options, videoReferences }).prepareRun({
    taskId: f.task.id, runId: f.runInput.runId, subscriptionId, attachments: resolved.attachments,
    resolveAttachment: async ({ attachmentId, sha256 }) => (await f.attachments.resolveTaskInputs(owner, f.task.id, [{ attachmentId, sha256 }])).attachments[0],
    signal: new AbortController().signal,
    video: { names: ['video_from_video', 'video_get_job'], async execute(name, input) {
      if (name === 'video_get_job') return { runtime }
      dispatched.push(input)
      return { ok: true }
    } },
  })
  const request = { creativeBrief: 'Change only the backdrop', protocolVersion: 3, specRevision: 1,
    requestedSpec: { durationSeconds: 5, audio: false }, parameterSources: { durationSeconds: 'user', audio: 'user' } }
  await assert.rejects(video!.execute('video_from_video', { ...request, localVideoAssetIds: ['foreign-attachment'] }), { code: 'INVALID_ARGUMENT' })
  assert.deepEqual(dispatched, [])
  await video!.execute('video_from_video', { ...request, localVideoAssetIds: [item.attachmentId] })
  await video!.execute('video_from_video', { ...request, localVideoAssetIds: [item.attachmentId] })
  const assets = await videoReferences.list({ ...owner, subscriptionId }, f.task.id)
  assert.equal(assets.length, 1)
  assert.equal(assets[0]!.sha256, item.sha256)
  assert.equal(assets[0]!.name, 'product.mp4')
  assert.deepEqual(dispatched, Array(2).fill({ ...request, profileId: runtime.defaultProfileId, localAssetIds: [], localVideoAssetIds: [assets[0]!.localAssetId] }))
})

test('explicit path images and videos reuse the same conversation reference pipeline without an extra approval', async () => {
  const f = await fixture()
  const clip = join(f.root, '第一段 原片.mp4'), image = join(f.root, '商品 图.png'), unrelated = join(f.root, 'other.mp4')
  await Promise.all([writeFile(clip, MOCK_VIDEO_BYTES), writeFile(image, png), writeFile(unrelated, MOCK_VIDEO_BYTES)])
  const videoReferences = new VideoReferenceStore(f.root)
  const runtime = videoRuntimeSchema.parse(sepVideoToVideoRuntimeFixture())
  const signal = new AbortController().signal
  const policy = runtimeFileToolPolicy(effectivePermissionPolicy({ preset: 'full-local' }), f.root, { fullFileAccess: true })
  const opts = { attachments: [], resolveAttachment: async () => undefined, assertActive: (bounded?: AbortSignal) => bounded?.throwIfAborted(),
    checkArtifact: async () => true, runSignal: signal, artifactPath: f.root, artifactRelativePath: '.',
    authorize: async () => assert.fail('reference registration must not request approval'),
    readPathSource: bindConversationMediaPath(`参考“${clip}”续拍；也可以参考“${image}”。`, policy) }
  const localRuntime = new LocalMediaRuntime(join(f.root, 'no-ffmpeg'), async () => f.root)
  const local = localRuntime.bind({ ...opts, allowPathReferences: true })
  cleanup.push(() => local.dispose())
  const registered = async (path: string) => (await local.execute({ operation: 'import_path', path }) as { attachmentId: string }).attachmentId
  await assert.rejects(registered(unrelated), /本轮消息中明确给出/)
  const clipId = await registered(clip), imageId = await registered(image)
  const calls: Array<{ name: string; ids: string[] }> = []
  const service = new ConversationMediaService({ ...f.options, videoReferences })
  const args: Parameters<ConversationMediaPort['prepareRun']>[0] = { ...f.runInput, attachments: [], signal, localMedia: local,
    video: { names: ['video_from_video', 'video_from_image', 'video_get_job'], async execute(name, input) {
      if (name === 'video_get_job') return { runtime }
      const value = input as { localVideoAssetIds?: string[]; localAssetIds: string[] }
      calls.push({ name, ids: value.localVideoAssetIds ?? value.localAssetIds })
      return { ok: true }
    } } }
  const input = { creativeBrief: 'Continue the clip', protocolVersion: 3, specRevision: 1,
    requestedSpec: { durationSeconds: 5 }, parameterSources: { durationSeconds: 'user' } }
  const { video } = await service.prepareRun(args)
  await assert.rejects(video!.execute('video_from_video', { ...input, localVideoAssetIds: [clip] }))
  await assert.rejects(video!.execute('video_from_video', { ...input, localVideoAssetIds: [imageId] }), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(video!.execute('video_from_image', { ...input, localAssetIds: [clipId] }), { code: 'INVALID_ARGUMENT' })
  const localOnly = localRuntime.bind(opts)
  cleanup.push(() => localOnly.dispose())
  const { attachmentId: localOnlyId } = await localOnly.execute({ operation: 'import_path', path: clip }) as { attachmentId: string }
  const blocked = (await service.prepareRun({ ...args, localMedia: localOnly })).video!
  await assert.rejects(blocked.execute('video_from_video', { ...input, localVideoAssetIds: [localOnlyId] }), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(blocked.execute('video_from_video', { ...input, localVideoAssetIds: [clipId] }), { code: 'INVALID_ARGUMENT' })
  assert.deepEqual(calls, [])
  await video!.execute('video_from_video', { ...input, localVideoAssetIds: [clipId] })
  await video!.execute('video_from_image', { ...input, localAssetIds: [imageId] })
  const scope = { ...owner, subscriptionId: f.employee.subscriptionId }
  const [videoRef] = await videoReferences.list(scope, f.task.id)
  const [imageRef] = await f.images.listAssets(owner, f.task.id)
  assert.deepEqual(calls, [{ name: 'video_from_video', ids: [videoRef!.localAssetId] }, { name: 'video_from_image', ids: [imageRef!.localAssetId] }])
  assert.deepEqual(Buffer.from(await (await videoReferences.open(scope, f.task.id, videoRef!.localAssetId)).file.arrayBuffer()), MOCK_VIDEO_BYTES)
  assert.deepEqual(await f.images.readAsset(owner, f.task.id, imageRef!.localAssetId), png)
})

test('conversation history exposes verified prior outputs and attachments and rechecks selected bytes', async () => {
  const f = await fixture()
  const original = await f.attach(MOCK_VIDEO_BYTES, 'history.mp4')
  const still = await f.attach()
  const firstTurn = await f.tools({ attachments: still.resolved.attachments })
  const { referenceSources } = await firstTurn.execute('video_get_job', {}) as ReferenceView
  const old = await firstTurn.execute('video_from_image', videoInput(referenceSources[0]!.localAssetId)) as { jobId: string; savedOutputIds: string[] }
  await f.video.finishRun(f.task.id, f.runInput.runId)
  const nextRun = { ...f.runInput, runId: 'run-history' }
  const host = (await f.video.prepareRun(nextRun))!
  const scope = { ...owner, subscriptionId: f.employee.subscriptionId }
  const [outputId] = old.savedOutputIds
  const output = (await f.videos.getAsset(scope, f.task.id, old.jobId, outputId!))!
  const runtime = videoRuntimeSchema.parse(sepVideoToVideoRuntimeFixture())
  const snapshot = await host.execute('video_get_job', {}) as { jobs: Array<Record<string, unknown>> }
  const videoReferences = new VideoReferenceStore(f.root)
  const calls: string[][] = []
  const { video } = await new ConversationMediaService({ ...f.options, videoReferences }).prepareRun({ ...nextRun,
    attachments: [], historicalAttachments: original.resolved.attachments, signal: new AbortController().signal,
    video: { names: ['video_get_job', 'video_from_video'], async execute(name, input) {
      if (name === 'video_get_job') return { runtime, jobs: [...snapshot.jobs, { ...snapshot.jobs[0], jobId: 'other-job', taskId: 'other-task' }] }
      calls.push((input as { localVideoAssetIds: string[] }).localVideoAssetIds)
      return { ok: true }
    } } })
  const view = await video!.execute('video_get_job', {}) as { referenceVideos: Array<{ localAssetId: string; name: string; sourceJobId?: string; sourceOutputId?: string }> }
  assert.deepEqual(view.referenceVideos.map(ref => [ref.sourceJobId, ref.sourceOutputId]), [[undefined, undefined], [old.jobId, outputId]])
  assert.equal(view.referenceVideos[0]!.name, 'history.mp4')
  assert.equal(view.referenceVideos[1]!.localAssetId, output.localAssetId)
  const request = { creativeBrief: 'Continue previous clip', protocolVersion: 3, specRevision: 1,
    requestedSpec: { durationSeconds: 5 }, parameterSources: { durationSeconds: 'user' } }
  await assert.rejects(video!.execute('video_from_video', { ...request, localVideoAssetIds: ['vout_' + 'a'.repeat(64)] }), { code: 'INVALID_ARGUMENT' })
  await video!.execute('video_from_video', { ...request, localVideoAssetIds: [output.localAssetId] })
  await video!.execute('video_from_video', { ...request, localVideoAssetIds: [view.referenceVideos[0]!.localAssetId] })
  assert.equal(calls.length, 2)
  const previous = await videoReferences.open(scope, f.task.id, calls[0]![0]!)
  assert.equal(previous.asset.sha256, output.output.sha256)
  await rm(await f.videos.verifiedAssetPath(scope, f.task.id, old.jobId, outputId!))
  await assert.rejects(video!.execute('video_from_video', { ...request, localVideoAssetIds: [output.localAssetId] }))
  assert.equal(calls.length, 2)
})

test('a description retrieves a saved output beyond the latest sixteen without exposing raw message secrets', async () => {
  const f = await fixture(), image = await f.generateImage()
  const images = { getAsset: f.images.getAsset.bind(f.images), verifiedAssetPath: f.images.verifiedAssetPath.bind(f.images),
    listJobs: f.images.listJobs.bind(f.images), async listAssets() {
      return [image, ...Array.from({ length: 20 }, (_, i) => ({ ...image, localAssetId: `newer_${i}`, jobId: `job_${i}`, createdAt: image.createdAt + i + 1 }))]
    } }
  const service = new ConversationMediaService({ ...f.options, images })
  const signal = new AbortController().signal
  const binding = new LocalMediaRuntime(f.root, async () => f.root).bind({ attachments: [], resolveAttachment: async () => undefined,
    assertActive: bounded => bounded?.throwIfAborted(), runSignal: signal, artifactPath: f.root, artifactRelativePath: 'results',
    checkArtifact: async () => true, authorize: async () => assert.fail('no approval needed') })
  cleanup.push(() => binding.dispose())
  const { localMedia } = await service.prepareRun({ taskId: f.task.id, runId: 'later', signal, attachments: [], localMedia: binding,
    prompt: '调整之前穿红色衣服的人物图片', userMessages: new Map([[f.runInput.runId, {
      id: 'old-message', content: '生成穿红色衣服的人物 token=private-value C:\\private\\x.png' }]]) })
  const result = await localMedia!.execute({ operation: 'list' }) as { truncated: boolean; files: Array<{ attachmentId: string; messageId: string; creativeBrief: string }> }
  assert.equal(result.truncated, true)
  assert.equal(result.files[0]!.attachmentId, image.localAssetId)
  assert.equal(result.files[0]!.messageId, 'old-message')
  assert.equal(result.files[0]!.creativeBrief, 'A product photograph')
  assert.doesNotMatch(JSON.stringify(result), /private/)
  assert.ok((await localMedia!.resolveInput(image.localAssetId, signal))?.readPath)
})

test('conversation ordinals interleave sent attachments, generated images and published edits without counting repeated uploads', async () => {
  const f = await fixture(), image = await f.generateImage(), signal = new AbortController().signal
  const upload = (attachmentId: string, video = false) => ({ attachmentId, displayName: attachmentId + (video ? '.mp4' : '.png'),
    sha256: 'a'.repeat(64), byteLength: 1, readPath: f.root, mediaType: video ? 'video/mp4' : 'image/png', extractionStatus: 'not-required' })
  const first = upload('z'), second = upload('a', true), last = upload('later')
  const edit = `local_${'b'.repeat(32)}`
  const binding = new LocalMediaRuntime(f.root, async () => f.root).bind({ attachments: [last, second, first],
    history: { 'results/trim-12345678-abc.mp4': { assetId: edit, size: 1, sha256: 'b'.repeat(64), sourceIds: ['a'], createdAt: image.createdAt + 1 } },
    resolveAttachment: async () => undefined, assertActive: bounded => bounded?.throwIfAborted(), runSignal: signal,
    artifactPath: f.root, artifactRelativePath: 'results', checkArtifact: async () => true, authorize: async () => false })
  cleanup.push(() => binding.dispose())
  const { localMedia } = await f.service.prepareRun({ taskId: f.task.id, runId: 'later', signal, localMedia: binding,
    attachments: [last, first], historicalAttachments: [first, second], userMessages: new Map([
      ['initial', { id: 'before', content: '', createdAt: image.createdAt - 1, attachmentRefs: [first, second] }],
      ['later', { id: 'after', content: '', createdAt: image.createdAt + 2, attachmentRefs: [last, first] }],
    ]) })
  const { files } = await localMedia!.execute({ operation: 'list' }) as { files: Array<{ attachmentId: string; ordinal: number;
    origin: string; kindOrdinal: number; originOrdinal: number; originKindOrdinal: number }> }
  assert.deepEqual(files.sort((a, b) => a.ordinal - b.ordinal).map(item => [item.attachmentId, item.ordinal, item.origin,
    item.kindOrdinal, item.originOrdinal, item.originKindOrdinal]), [
    ['z', 1, 'uploaded', 1, 1, 1], ['a', 2, 'uploaded', 1, 2, 1], [image.localAssetId, 3, 'generated', 2, 1, 1],
    [edit, 4, 'processed', 2, 1, 1], ['later', 5, 'uploaded', 3, 3, 2],
  ])
})

test('local media lists the two videos sent this turn separately from three historical videos', async () => {
  const f = await fixture(), signal = new AbortController().signal
  const attachment = (name: string) => ({ attachmentId: name, displayName: `${name}.mp4`, mediaType: 'video/mp4',
    readPath: join(f.root, `${name}.mp4`), sha256: 'a'.repeat(64), byteLength: 1, extractionStatus: 'not-required' })
  const current = [attachment('compose-z'), attachment('compose-a')]
  const history = [attachment('video-4'), attachment('video-5'), attachment('video-6')]
  const binding = new LocalMediaRuntime(f.root, async () => f.root).bind({ attachments: [...history, ...current],
    resolveAttachment: async item => item, assertActive: bounded => bounded?.throwIfAborted(), runSignal: signal,
    artifactPath: f.root, artifactRelativePath: 'results', checkArtifact: async () => true,
    authorize: async () => assert.fail('listing the attachments does not need approval') })
  cleanup.push(() => binding.dispose())
  const { localMedia } = await f.service.prepareRun({ taskId: f.task.id, runId: 'follow-up', signal,
    prompt: '分析这两个视频，先不导出', attachments: current, historicalAttachments: history, localMedia: binding })
  const { files } = await localMedia!.execute({ operation: 'list' }) as {
    files: Array<{ attachmentId: string; kind: string; currentAttachmentNumber?: number }>
  }
  assert.deepEqual(files.map(file => [file.attachmentId, file.kind, file.currentAttachmentNumber]), [
    ['video-4', 'video', undefined], ['video-5', 'video', undefined], ['video-6', 'video', undefined],
    ['compose-z', 'video', 1], ['compose-a', 'video', 2],
  ])
})

test('an explicit global ordinal includes its item even beyond the latest sixteen', async () => {
  const f = await fixture(), image = await f.generateImage()
  const images = { getAsset: f.images.getAsset.bind(f.images), verifiedAssetPath: f.images.verifiedAssetPath.bind(f.images),
    listJobs: f.images.listJobs.bind(f.images), async listAssets() {
      return [image, { ...image, localAssetId: 'missing', status: 'MISSING' as const, createdAt: image.createdAt - 1 },
        ...Array.from({ length: 18 }, (_, i) => ({ ...image, localAssetId: `newer_${i}`, jobId: `job_${i}`, createdAt: image.createdAt + i + 1 }))]
    } }
  const service = new ConversationMediaService({ ...f.options, images }), signal = new AbortController().signal
  const binding = new LocalMediaRuntime(f.root, async () => f.root).bind({ attachments: [], resolveAttachment: async () => undefined,
    assertActive: bounded => bounded?.throwIfAborted(), runSignal: signal, artifactPath: f.root, artifactRelativePath: 'results',
    checkArtifact: async () => true, authorize: async () => assert.fail('no approval needed') })
  cleanup.push(() => binding.dispose())
  const { localMedia } = await service.prepareRun({ taskId: f.task.id, runId: 'later', signal, attachments: [], localMedia: binding,
    prompt: '修改第二个素材' })
  const result = await localMedia!.execute({ operation: 'list' }) as { truncated: boolean; files: Array<{ attachmentId: string; generatedOrdinal: number; ordinal: number }> }
  assert.equal(result.files.find(file => file.ordinal === 2)?.attachmentId, image.localAssetId)
  assert.equal(result.truncated, true)
  assert.equal(result.files.find(file => file.generatedOrdinal === 2)?.attachmentId, image.localAssetId)
  assert.ok(!result.files.some(file => file.generatedOrdinal === 1))
  assert.ok((await localMedia!.resolveInput(image.localAssetId, signal))?.readPath)
})

test('local media can discover and verify prior generated images and videos without resending them', async () => {
  const f = await fixture(), image = await f.generateImage()
  const scope = { ...owner, subscriptionId: f.employee.subscriptionId }
  const foreignTask = await f.manager.createTask('Other', 'Other output', join(f.root, 'other'), f.employee.subscriptionId)
  const foreign = await f.generateImage(foreignTask.id)
  const path = join(f.root, 'saved-clip.mp4')
  await writeFile(path, MOCK_VIDEO_BYTES)
  const outputId = 'output-1', jobId = 'prior-video'
  const output = { outputId, kind: 'video' as const, mimeType: 'video/mp4', byteLength: MOCK_VIDEO_BYTES.length,
    sha256: createHash('sha256').update(MOCK_VIDEO_BYTES).digest('hex'), durationSeconds: 1, width: 320, height: 240,
    frameRate: 30, thumbnailOutputId: null, expiresAt: null }
  const clip = { scope, taskId: f.task.id, jobId, localAssetId: videoOutputAssetId(jobId, outputId),
    output, status: 'SAVED' as const, version: 1 as const, receiptId: 'receipt-1', relativePath: 'saved-clip.mp4', createdAt: 1 }
  const service = new ConversationMediaService({ ...f.options, videos: {
    async listAssets(owner, taskId) { assert.deepEqual([owner, taskId], [scope, f.task.id]); return [clip] },
    async getAsset(owner, taskId, job, id) {
      assert.deepEqual([owner, taskId, job, id], [scope, f.task.id, jobId, outputId])
      return { ...clip, status: await readFile(path).then(() => 'SAVED' as const, () => 'MISSING' as const) }
    },
    async verifiedAssetPath() { assert.deepEqual(await readFile(path), Buffer.from(MOCK_VIDEO_BYTES)); return path },
  } })
  const signal = new AbortController().signal
  const binding = new LocalMediaRuntime(f.root, async () => f.root).bind({ attachments: [], resolveAttachment: async () => undefined,
    assertActive: bounded => bounded?.throwIfAborted(), runSignal: signal, artifactPath: f.root, artifactRelativePath: 'results',
    checkArtifact: async () => true, authorize: async () => assert.fail('discovery does not need approval') })
  cleanup.push(() => binding.dispose())
  const { localMedia } = await service.prepareRun({ taskId: f.task.id, runId: 'run-followup', attachments: [], localMedia: binding, signal })
  const { files } = await localMedia!.execute({ operation: 'list' }) as { files: Array<{ attachmentId: string; kind: string }> }
  assert.deepEqual(files.map(({ attachmentId, kind }) => [attachmentId, kind]), [[image.localAssetId, 'image'], [clip.localAssetId, 'video']])
  assert.equal(Reflect.get(files[1]!, 'durationSeconds'), 1)
  assert.ok((await localMedia!.resolveInput(image.localAssetId, signal))?.readPath)
  assert.ok((await localMedia!.resolveInput(clip.localAssetId, signal))?.readPath)
  assert.equal(await localMedia!.resolveInput(foreign.localAssetId, signal), undefined)
  await rm(path)
  assert.equal(await localMedia!.resolveInput(clip.localAssetId, signal), undefined)
})

test('each queued turn identifies its own named attachments and retry reuses the same saved reference', async () => {
  const f = await fixture()
  const first = await f.attach(png, 'first.png'), second = await f.attach(MOCK_MEDIA_PNG, 'second.png')
  const firstTools = await f.tools({ attachments: first.resolved.attachments })
  const before = await firstTools.execute('video_get_job', {}) as ReferenceView
  const secondTools = (await f.service.prepareRun({ taskId: f.task.id, runId: 'run-b', attachments: second.resolved.attachments,
    signal: new AbortController().signal, video: firstTools })).video!
  const after = await secondTools.execute('video_get_job', {}) as ReferenceView
  assert.equal(after.referenceAssets.length, 2)
  assert.deepEqual(after.referenceSources.map(source => source.source === 'attachment' ? source.displayName : undefined), ['second.png'])
  assert.notEqual(after.referenceSources[0]!.localAssetId, before.referenceSources[0]!.localAssetId)
  const retry = (await new ConversationMediaService(f.options).prepareRun({ taskId: f.task.id, runId: 'run-retry', attachments: first.resolved.attachments,
    signal: new AbortController().signal, video: firstTools })).video!
  const retried = await retry.execute('video_get_job', {}) as ReferenceView
  assert.equal(retried.referenceSources[0]!.localAssetId, before.referenceSources[0]!.localAssetId)
  assert.equal((await f.images.listAssets(owner, f.task.id)).length, 2)
})

test('images generated after a conversation starts become traceable video references without regenerating them', async () => {
  const f = await fixture(), tools = await f.tools()
  assert.equal((await tools.execute('video_get_job', {}) as ReferenceView).referenceAssets.length, 0)
  const output = await f.generateImage()
  const view = await tools.execute('video_get_job', {}) as ReferenceView
  assert.equal(view.referenceAssets.length, 1)
  assert.deepEqual(view.referenceSources, [{ localAssetId: view.referenceAssets[0]!.localAssetId, source: 'generated',
    sourceArtifactId: output.localAssetId, jobId: output.jobId, outputId: output.outputId }])
  await tools.execute('video_from_image', videoInput(output.localAssetId))
  assert.deepEqual(Buffer.from(f.uploaded[0]!), MOCK_MEDIA_PNG)
  await tools.execute('video_get_job', {})
  assert.equal((await f.images.listAssets(owner, f.task.id)).filter(asset => asset.source === 'reference').length, 1)
  assert.equal((await f.images.listJobs(owner, f.task.id)).length, 1)
})

test('video reference discovery waits for the current asynchronous image to be saved without polling or resubmitting', async context => {
  const f = await fixture(), tools = await f.tools()
  let entered!: () => void, release!: () => void
  const downloading = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const content = f.mediaGateway.content.bind(f.mediaGateway)
  context.mock.method(f.mediaGateway, 'content', async (...args: Parameters<MockMediaGateway['content']>) => { entered(); await gate; return content(...args) })
  const host = await f.media.prepareRun(f.runInput)
  assert.ok(host)
  await host.execute('media_generate_image', { creativeBrief: 'A product photograph', parameters: { aspectRatio: '1:1', count: 1, size: 'small', quality: 'standard' } })
  await downloading
  const query = tools.execute('video_get_job', {}) as Promise<ReferenceView>
  try {
    const result = await Promise.race([query.then(() => 'finished'), new Promise(resolve => setTimeout(() => resolve('waiting'), 30))])
    assert.equal(result, 'waiting', 'Do not tell the model that a pending image has no usable reference')
  } finally { release() }
  const view = await query
  assert.equal(view.referenceSources[0]!.source, 'generated')
  assert.equal(view.referenceAssets.length, 1)
  assert.equal((await f.images.listJobs(owner, f.task.id)).length, 1)
  assert.equal(f.gateway.calls.submit, 0)
})

test('foreign task images and attachments cannot be converted or uploaded by a conversation', async () => {
  const f = await fixture(), attached = await f.attach()
  const foreign = await f.manager.createTask('Other', 'Other', join(f.root, 'other'), 'subscription-a')
  await assert.rejects(f.service.prepareRun({ taskId: foreign.id, runId: 'run-b', attachments: attached.resolved.attachments,
    signal: new AbortController().signal, video: { names: [], execute: async () => assert.fail('must not execute') } }))
  const output = await f.generateImage(foreign.id), tools = await f.tools()
  await assert.rejects(tools.execute('video_from_image', videoInput(output.localAssetId)), { code: 'NOT_FOUND' })
  assert.equal(f.uploaded.length, 0)
  assert.equal(f.gateway.calls.quote, 0)
})

test('cancelled or superseded account runs cannot expose references or start video generation', async () => {
  const f = await fixture(), attached = await f.attach(), controller = new AbortController()
  const tools = await f.tools({ attachments: attached.resolved.attachments, signal: controller.signal })
  const liveTools = (await f.service.prepareRun({ taskId: f.task.id, runId: 'run-b', attachments: [], signal: new AbortController().signal, video: tools })).video!
  controller.abort(new Error('Conversation cancelled'))
  await assert.rejects(tools.execute('video_get_job', {}), /Conversation cancelled/)
  await f.manager.setCurrentUser(other.memberId, other.enterpriseId)
  await assert.rejects(liveTools.execute('video_get_job', {}), { code: 'AUTH_REQUIRED' })
  await assert.rejects(f.service.prepareRun({ taskId: f.task.id, runId: 'run-b', attachments: attached.resolved.attachments,
    signal: new AbortController().signal, video: tools }))
  assert.equal(f.uploaded.length, 0)
})

test('cancelling while attachment conversion is pending prevents publication and tool dispatch', async () => {
  const f = await fixture(), attached = await f.attach(), controller = new AbortController()
  let entered!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const service = new ConversationMediaService({ ...f.options, assets: { ...f.assets,
    reference: f.assets.reference.bind(f.assets),
    attachmentReference: async (...args) => { entered(); await gate; return f.assets.attachmentReference(...args) },
  } })
  const pending = service.prepareRun({ taskId: f.task.id, runId: 'run-b', attachments: attached.resolved.attachments,
    signal: controller.signal, video: { names: ['video_get_job'], execute: async () => assert.fail('must not execute') } })
  const rejected = assert.rejects(pending, /Conversation cancelled/)
  await started
  controller.abort(new Error('Conversation cancelled'))
  release()
  await rejected
  assert.equal((await f.images.listAssets(owner, f.task.id)).length, 0)
})

for (const mediaKind of ['image', 'video'] as const) for (const kind of ['general', 'employee'] as const)
test(`${kind} conversation runtime connects current and previous attachments to the ${mediaKind} host`, async () => {
  const f = await fixture(), attached = await f.attach(), runs = new TaskRunStore(f.root)
  f.videoOptions.tracker = { ...f.videoOptions.tracker, maxAttempts: 1 }
  const conversationVideo = new ConversationVideoRunService(f.video, f.videoOptions)
  const employee = { ...f.employee, ...(mediaKind === 'image' ? { video: undefined } : {}) }
  const plans = new WorkPlanStore(f.root)
  await plans.save(owner, { id: f.task.id, schemaVersion: 1, sourceDraftId: 'draft-a', sourceDraftRevision: 1, owner,
    mode: 'conversation', title: f.task.title, goal: f.task.prompt, nodes: [], confirmedInputs: [],
    conversation: { kind, modelId: f.employee.modelId, participants: [{ subscriptionId: f.employee.subscriptionId, modelId: f.employee.modelId }], activeSubscriptionId: f.employee.subscriptionId },
    workspace: { mode: 'shared', path: f.task.workDir }, permissions: effectivePermissionPolicy({ preset: 'full-local', approvalMode: 'auto-approve' }),
    inputSnapshot: attached.snapshot, planHash: 'conversation-a', createdAt: Date.now() })
  let failure: unknown, executed = 0
  const approvals: string[] = []
  const runtime = new TaskRuntime({ taskManager: f.manager, taskRunStore: runs, workPlanStore: plans, getTaskWorkspaceRoot: () => f.root,
    resolveEmployee: () => employee, getRefreshToken: () => 'fixture', onAuthenticationRequired() {},
    authorizeModel: async () => employee,
    onEvent() {}, onApprovalRequest(request) { approvals.push(request.toolName); runtime.respondToApproval({ requestId: request.requestId, approved: true }) },
    attachmentInputs: f.attachments, conversationMedia: f.service, video: f.video, conversationVideo, media: f.media,
    createWorker: options => ({ async run(prompt) {
      try {
        assert.match(prompt, /【会话附件】.*conversation_attachment/)
        if (executed === 1) {
          const catalog = prompt.split('【本轮附件编号】')[1]?.split('\n')[1]
          assert.ok(catalog, 'current attachments must be shown even without an explicit number in the message')
          assert.deepEqual(JSON.parse(catalog).map(({ number, name }: { number: number; name: string }) => [number, name]),
            [[1, 'follow-up.png'], [2, 'product-notes.txt']])
          assert.match(prompt, /历史目录中有更多候选不是追问理由/)
        } else if (executed > 1) assert.doesNotMatch(prompt, /【本轮附件编号】/)
        let generatedJobId: string | undefined
        if (executed === 2) {
          const result = await options.context.mediaTools!.execute('media_generate_image', { creativeBrief: 'A new product photograph',
            parameters: { aspectRatio: '1:1', count: 1, size: 'small', quality: 'standard' } }) as { jobId: string }
          generatedJobId = result.jobId
        } else if (executed < 2) assert.equal(options.context.inputImages?.length, 1)
        else assert.equal(options.context.inputImages, undefined, 'history must not re-inject original images into each model prompt')
        const view = await (mediaKind === 'image' ? options.context.mediaTools!.execute('media_get_capabilities', {}) :
          options.context.videoTools!.execute('video_get_job', {})) as ReferenceView
        const target = executed === 0 ? 'product.png' : 'follow-up.png'
        const source = view.referenceSources.find(source => executed === 2
          ? source.source === 'generated' && source.jobId === generatedJobId : source.source === 'attachment' && source.displayName === target)
        assert.ok(source)
        if (executed === 3) {
          assert.equal(source.source, 'attachment')
          const reader = options.context.conversationAttachments!
          const { files } = reader.list(0)
          assert.deepEqual(files.map(file => [file.name, file.messageNumber, file.imageNumber]), [
            ['product.png', 1, 1], ['follow-up.png', 2, 2], ['product-notes.txt', 2, undefined],
          ])
          assert.equal(files[1]!.attachmentId, source.attachmentId)
          const note = await reader.read(files[2]!.attachmentId, 0)
          assert.equal(JSON.parse(note.text).text, 'Care instructions: cold wash.')
          const selected = await reader.read(files[1]!.attachmentId, 0)
          assert.deepEqual(Buffer.from(selected.image!.data, 'base64'), MOCK_MEDIA_PNG)
          await assert.rejects(reader.read(unsentAttachmentId, 0), /not available/)
          assert.ok(!view.referenceSources.some(entry => entry.source === 'attachment' && entry.attachmentId === unsentAttachmentId))
          assert.doesNotMatch(prompt, /Care instructions: cold wash/)
        }
        if (mediaKind === 'image') {
          assert.equal(options.context.videoTools, undefined, 'Image editing must work without video authorization')
          assert.match(prompt, /图片参考素材/)
          await options.context.mediaTools!.execute('media_generate_image', { ...imageInput, localAssetIds: [source.localAssetId] })
        } else await options.context.videoTools!.execute('video_from_image', videoInput(source.localAssetId))
        assert.ok(options.onResponseSettled)
        await options.onResponseSettled({ text: 'Video delivered.', stopReason: 'stop' })
        await mkdir(options.context.sessionDir, { recursive: true })
        const file = join(options.context.sessionDir, 'session.jsonl')
        await writeFile(file, '{}\n')
        await options.onSessionCreated?.({ sessionId: 'shared-session', sessionFile: file })
        executed++
      } catch (error) { failure = error; throw error }
    }, async abort() {}, async dispose() {} }),
  })
  cleanup.push(() => runtime.stopAll())
  const settle = async () => {
    const deadline = Date.now() + 10_000
    while (runtime.hasConversationRun(f.task.id)) {
      assert.ok(Date.now() < deadline, 'conversation must finish')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    if (failure) throw failure
  }
  const unsentAttachmentId = (await f.attach(png, 'unsent.png')).item.attachmentId
  await runtime.executeTask(f.task.id, { conversation: true })
  await settle()
  const followup = await f.attach(MOCK_MEDIA_PNG, 'follow-up.png')
  const notes = await f.attach(Buffer.from('Care instructions: cold wash.'), 'product-notes.txt')
  await runtime.continueConversation(f.task.id, 'Animate the new photo', { attachmentRefs: [...followup.snapshot.attachments, ...notes.snapshot.attachments] })
  await settle()
  await runtime.continueConversation(f.task.id, 'Generate a new image and animate it')
  await settle()
  await runtime.continueConversation(f.task.id, 'Use only the second originally uploaded photo and check the notes')
  await settle()
  assert.equal(executed, 4)
  assert.deepEqual(approvals, [], 'selected references are uploaded and generation is submitted without approval requests')
  assert.equal(f.gateway.calls.submit, mediaKind === 'video' ? 4 : 0)
  assert.equal(f.gateway.calls.quote, mediaKind === 'video' ? 4 : 0)
  assert.equal((await f.manager.getTask(f.task.id))?.status, 'completed')
  if (mediaKind === 'video') {
    assert.deepEqual(Buffer.from(f.uploaded[0]!), png)
    assert.deepEqual(Buffer.from(f.uploaded[1]!), MOCK_MEDIA_PNG)
    assert.deepEqual(Buffer.from(f.uploaded[2]!), MOCK_MEDIA_PNG)
    assert.deepEqual(Buffer.from(f.uploaded[3]!), MOCK_MEDIA_PNG)
  } else {
    const jobs = await f.images.listJobs(owner, f.task.id)
    assert.equal(jobs.length, 5)
    assert.deepEqual(jobs.map(job => job.input.operation), ['edit', 'edit', 'generate', 'edit', 'edit'])
    assert.ok(jobs.every(job => job.saveStatus === 'SAVED'))
  }
})
