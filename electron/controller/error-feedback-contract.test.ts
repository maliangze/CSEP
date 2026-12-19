import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { it } from 'node:test'
import { compileFunction } from 'node:vm'
import * as ts from 'typescript'
import { responseError } from '../../src/shared/arrangement-feedback'
import { appError } from '../errors/app-error'
import { VideoReferenceStore } from '../data/video-reference-store'
import { toEnvelope, type IpcFailure } from '../errors/error-mapper'
import type { FeedbackOperation } from '../../src/shared/arrangement-feedback'
import { MediaQuoteDeclined } from '../service/media-quote-approval'
import { INVOKE_CHANNELS } from './channels'
import type { RequestContext } from './request-context'
import type { Route } from './router'

function load<T>(path: string, stubs: Record<string, unknown>): T {
  const url = new URL(path, import.meta.url)
  const source = readFileSync(url, 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const localRequire = createRequire(url)
  const module = { exports: {} }
  compileFunction(outputText, ['require', 'exports', 'module'])(
    (name: string) => Object.hasOwn(stubs, name) ? stubs[name] : localRequire(name), module.exports, module,
  )
  return module.exports as T
}

function fixture(videoSelection?: { paths: () => string[]; importVideos: (paths: string[]) => Promise<unknown> }) {
  const handlers = new Map<string, (event: unknown, raw: unknown) => Promise<unknown>>()
  const router = load<typeof import('./router')>('./router.ts', {
    electron: { ipcMain: { handle: (channel: string, handler: (event: unknown, raw: unknown) => Promise<unknown>) => handlers.set(channel, handler) } },
    '../common/logger': { logger: { child: () => ({ info() {}, warn() {} }) } },
    '../errors/app-error': { appError },
    '../errors/error-reporter': { reportFailure: (_channel: string, error: unknown, context: { authenticated?: boolean; feedbackOperation?: FeedbackOperation }): IpcFailure =>
      ({ success: false, error: toEnvelope(error, context) }) },
  })
  let pickedCount = 0
  let cancelled = false
  const { videoRoutes } = load<{ videoRoutes: Route[] }>('./routes/video.ts', {
    electron: { dialog: { showOpenDialog: () => ({ canceled: cancelled, filePaths: videoSelection?.paths() ?? [] }) } }, '../router': router,
    '../../service/media-quote-approval': { MediaQuoteDeclined },
  })
  const { mediaRoutes } = load<{ mediaRoutes: Route[] }>('./routes/media.ts', {
    electron: { dialog: { showOpenDialog: () => ({ canceled: cancelled, filePaths: Array.from({ length: pickedCount }, (_, i) => `/private/${i}.png`) }) } },
    '../../errors/app-error': { appError },
    '../../service/media-quote-approval': { MediaQuoteDeclined },
    '../router': router,
  })
  let importCalls = 0
  let selectionCalls = 0
  let generationError: unknown
  let tracks = 0
  const fail = async () => { throw generationError }
  const ctx = { window: () => ({}), video: { generate: fail, preview: fail, retryVideoReferenceUpload: fail,
    cancelVideoReferenceUpload: fail, removeVideoReference: fail, nativeSelection: async () => ({ importVideos: videoSelection?.importVideos, import: fail }),
    track: async () => { tracks++ } }, media: {
    nativeSelection: async () => ({ import: async () => { importCalls++; return [] } }),
    setReferenceSelection: async () => { selectionCalls++ },
    generateTaskMedia: async () => { throw generationError },
  } } as unknown as RequestContext
  router.registerRoutes(ctx, { routes: [...mediaRoutes, ...videoRoutes], listeners: [] })
  return {
    invoke: (channel: string, input: unknown) => handlers.get(channel)!({}, input),
    pick(count: number, cancel = false) { pickedCount = count; cancelled = cancel },
    failGeneration(error: unknown) { generationError = error },
    get importCalls() { return importCalls }, get selectionCalls() { return selectionCalls },
    get tracks() { return tracks },
  }
}

it('carries actual media route limits through IPC and the renderer feedback adapter', async () => {
  const test = fixture()
  const set = INVOKE_CHANNELS.MEDIA_SET_REFERENCE_SELECTION
  const select = (count: number) => test.invoke(set, { taskId: 'task-a', assetIds: Array.from({ length: count }, (_, i) => `asset-${i}`) })
  assert.deepEqual(await select(32), { success: true })
  const overSelection = await select(33) as IpcFailure
  assert.equal(overSelection.error.code, 'INVALID_ARGUMENT')
  assert.match(responseError(overSelection, 'imageSelection').message, /最多选择 32 张/)
  const malformed = await test.invoke(set, { taskId: 'task-a', assetIds: 'private-token' }) as IpcFailure
  assert.doesNotMatch(responseError(malformed, 'imageSelection').message, /32|private-token/)
  assert.equal(test.selectionCalls, 1)

  const importReferences = () => test.invoke(INVOKE_CHANNELS.MEDIA_IMPORT_REFERENCES, 'task-a')
  test.pick(10)
  assert.deepEqual(await importReferences(), { success: true, data: [] })
  test.pick(11)
  const overImport = await importReferences() as IpcFailure
  assert.match(responseError(overImport, 'imageImport').message, /最多导入 10 张/)
  assert.doesNotMatch(JSON.stringify(overImport), /\/private/)
  test.pick(11, true)
  assert.deepEqual(await importReferences(), { success: true, data: [] })
  assert.equal(test.importCalls, 1)
})

it('reports actual local reference-video validation through IPC without leaking filenames', async t => {
  const parent = resolve(tmpdir())
  const root = await mkdtemp(join(parent, 'csep-reference-feedback-'))
  t.after(async () => { if (dirname(root) === parent) await rm(root, { recursive: true, force: true }) })
  const store = new VideoReferenceStore(root)
  const scope = { enterpriseId: 'enterprise-a', memberId: 'member-a', subscriptionId: 'subscription-a' }
  const input = { taskId: 'task-a', profileId: 'profile-a' }
  const good = join(root, 'private-good.mp4'), invalid = join(root, 'private-invalid.mov'), empty = join(root, 'private-empty.mp4')
  const bytes = Buffer.alloc(32); bytes.writeUInt32BE(24, 0); bytes.write('ftypisom', 4)
  await Promise.all([writeFile(good, bytes), writeFile(invalid, bytes), writeFile(empty, '')])
  let maxInputBytes = 32
  let paths = [good]
  const f = fixture({ paths: () => paths, importVideos: files => store.import(scope, input.taskId, files,
    { maxCount: 1, maxInputBytes, mimeTypes: ['video/mp4'] }, new AbortController().signal, () => {}) })
  const invoke = () => f.invoke(INVOKE_CHANNELS.VIDEO_IMPORT_VIDEO_REFERENCES, input)
  assert.equal((await invoke() as { success: boolean }).success, true)
  for (const [picked, limit, expected] of [
    [[good, good], 32, /最多 1 个参考视频/], [[good], 31, /不能超过 31 字节/], [[good], 0, /不支持导入参考视频/],
    [[invalid], 32, /MP4 或 MOV.*扩展名/], [[empty], 32, /空文件/], [[root], 32, /不是可导入的普通文件/],
    [[join(root, 'private-missing.mp4')], 32, /找不到所选参考视频/],
  ] as const) {
    paths = [...picked]; maxInputBytes = limit
    const failure = await invoke() as IpcFailure
    assert.equal(failure.success, false)
    assert.match(responseError(failure, 'videoReferenceImport').message, expected)
    assert.doesNotMatch(JSON.stringify(failure), /private-|参考图/)
  }
  assert.equal((await store.list(scope, input.taskId)).length, 1)
  f.pick(0, true)
  assert.deepEqual(await invoke(), { success: true, data: [] })
})

it('keeps separate fallbacks for reference video operations and the existing reference image route', async () => {
  const f = fixture()
  const input = { taskId: 'task-a', localAssetId: 'vref_' + 'a'.repeat(32) }
  f.failGeneration(new Error('private diagnostic'))
  for (const [channel, payload, expected] of [
    [INVOKE_CHANNELS.VIDEO_UPLOAD_VIDEO_REFERENCE, { ...input, profileId: 'profile-a' }, /参考视频上传失败/],
    [INVOKE_CHANNELS.VIDEO_CANCEL_REFERENCE_UPLOAD, input, /取消参考视频上传失败/],
    [INVOKE_CHANNELS.VIDEO_REMOVE_VIDEO_REFERENCE, input, /移除参考视频失败/],
    [INVOKE_CHANNELS.VIDEO_IMPORT_REFERENCES, input.taskId, /参考图导入失败/],
  ] as const) {
    const failure = await f.invoke(channel, payload) as IpcFailure
    assert.match(failure.error.message, expected)
    assert.doesNotMatch(JSON.stringify(failure), /private diagnostic/)
  }
})

it('distinguishes declining a video quote from errors and preserves specific video reasons through IPC', async () => {
  const test = fixture()
  const generate = (creativeBrief = 'sample') => test.invoke(INVOKE_CHANNELS.VIDEO_GENERATE, { taskId: 'task-a', input: {
    profileId: 'profile-a', operation: 'text-to-video', localAssetIds: [], creativeBrief,
    parameters: { durationSeconds: 5, aspectRatio: '16:9', resolution: '720p', frameRate: 24, audio: false, outputFormat: 'video/mp4' },
  } })
  test.failGeneration(new MediaQuoteDeclined())
  const tooLong = await generate('x'.repeat(4001)) as IpcFailure
  assert.match(responseError(tooLong, 'videoGenerate').message, /视频创作提示过长.*缩短正文/)
  assert.doesNotMatch(responseError(await generate('') as IpcFailure, 'videoGenerate').message, /过长/)
  assert.deepEqual(await generate(), { success: true, cancelled: true })
  test.failGeneration(appError('MEDIA_QUOTE_APPROVAL_TIMEOUT'))
  assert.match(responseError(await generate() as IpcFailure, 'videoGenerate').message, /报价确认已超时，未提交/)
  test.failGeneration(appError('INVALID_ARGUMENT', { feedback: { reason: 'video-reference-count', min: 2, max: 4 } }))
  assert.match(responseError(await generate() as IpcFailure, 'videoGenerate').message, /2 至 4 个参考视频/)
  test.failGeneration(appError('CONFLICT', { feedback: { reason: 'video-reference-upload-busy' } }))
  const upload = await test.invoke(INVOKE_CHANNELS.VIDEO_UPLOAD_VIDEO_REFERENCE, {
    taskId: 'task-a', localAssetId: 'vref_' + 'a'.repeat(32), profileId: 'profile-a',
  }) as IpcFailure
  assert.match(responseError(upload, 'videoReferenceUpload').message, /正在上传，请等待上传完成/)
  test.failGeneration(appError('INVALID_STATE', { feedback: { reason: 'video-preview-format' } }))
  const preview = await test.invoke(INVOKE_CHANNELS.VIDEO_PREVIEW, { taskId: 'task-a', jobId: 'job-a', outputId: 'out-a' }) as IpcFailure
  assert.match(responseError(preview, 'videoPreview').message, /格式暂不支持本地预览.*导出原件/)
  assert.equal(test.tracks, 0)
})

it('reports image generation input limits separately from duplicate and malformed references', async () => {
  const f = fixture()
  f.failGeneration(new MediaQuoteDeclined())
  const generate = (patch: object) => f.invoke(INVOKE_CHANNELS.MEDIA_GENERATE, { taskId: 'task-a', input: {
    profileId: 'profile-a', operation: 'edit', localAssetIds: ['a'], creativeBrief: 'sample', parameters: { aspectRatio: '1:1', count: 1 }, ...patch,
  } })
  for (const [patch, expected] of [
    [{ creativeBrief: 'x'.repeat(20001) }, /图片创作提示过长.*20000/],
    [{ localAssetIds: ['private-id', 'private-id'] }, /参考图不能重复选择/],
    [{ localAssetIds: Array.from({ length: 17 }, (_, i) => `asset-${i}`) }, /最多支持 16 张参考图/],
  ] as const) {
    const result = await generate(patch) as IpcFailure
    assert.match(responseError(result, 'imageGenerate').message, expected)
    assert.doesNotMatch(JSON.stringify(result), /xxxx|private-id/)
  }
  assert.doesNotMatch((await generate({ localAssetIds: 'private' }) as IpcFailure).error.message, /重复|最多|过长|private/)
  assert.deepEqual(await generate({ creativeBrief: 'x'.repeat(20000) }), { success: true, cancelled: true })
})

it('does not turn a declined quote into failure or an unknown submission into a safe retry', async () => {
  const test = fixture()
  const generate = () => test.invoke(INVOKE_CHANNELS.MEDIA_GENERATE, { taskId: 'task-a', input: {
    profileId: 'profile-a', operation: 'generate', localAssetIds: [], creativeBrief: 'sample', parameters: { aspectRatio: '1:1', count: 1 },
  } })
  test.failGeneration(new MediaQuoteDeclined())
  assert.deepEqual(await generate(), { success: true, cancelled: true })
  const timeout = Object.assign(new Error('/private/token'), { code: 'ETIMEDOUT' })
  test.failGeneration(appError('MEDIA_QUOTE_APPROVAL_TIMEOUT', { cause: timeout }))
  assert.match(responseError(await generate() as IpcFailure, 'imageGenerate').message, /报价确认已超时，未提交/)
  test.failGeneration(timeout)
  const unknown = await generate() as IpcFailure
  assert.match(responseError(unknown, 'imageGenerate').message, /未能确认.*勿重复提交/)
  assert.doesNotMatch(JSON.stringify(unknown), /private|未提交|稍后重试/)
})
