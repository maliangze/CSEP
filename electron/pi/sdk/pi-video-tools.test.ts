import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExtensionFactory, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { VideoHostTools, VideoToolName } from '../../domain/video-tools'
import type { VideoJobView, VideoTaskView } from '../../../src/shared/video-host'
import type { PiAgentSessionConfig } from './pi-agent-runtime'
import { buildExtensions, PiCodingAgentAdapter, sessionToolOptions } from './pi-coding-agent-adapter'
import { setLogSink } from '../../common/logger'
import { createPiVideoModelMock, PI_VIDEO_MODEL_MOCK_PROMPT } from '../../../scripts/pi-video-model-mock'
import * as videoFixture from '../../../src/shared/fixtures/media-video-v1.json'
import { videoRuntimeSchema } from '../../../src/shared/video-media'
import { AppError } from '../../errors/app-error'
import { AuthApiError } from '../../common/platform/platform-api'
import { SepVideoGatewayError } from '../../data/sep-video-media-gateway'
import { sepVideoToVideoRuntimeFixture } from '../../../src/shared/fixtures/sep-media-runtime-v3'

const names: VideoToolName[] = ['video_from_image', 'video_generate', 'video_get_job']
const parameters = { durationSeconds: 5, aspectRatio: '16:9', resolution: '720p' as const, frameRate: 24, audio: false, outputFormat: 'video/mp4' as const }
const generation = { profileId: 'profile-a', operation: 'text-to-video' as const, localAssetIds: [], creativeBrief: 'A product video', parameters }
const job: VideoJobView = {
  jobId: 'job-a', taskId: 'task-a', profileId: 'profile-a', operation: 'text-to-video', parameters,
  generationStatus: 'QUEUED', trackingStatus: 'ACTIVE', saveStatus: 'PENDING', billingStatus: 'MOCK_NOT_CHARGED',
  createdAt: 1, updatedAt: 2, error: null, outputs: [],
}
const output: VideoJobView['outputs'][number] = {
  outputId: 'output-a', kind: 'video', mimeType: 'video/mp4', byteLength: 50, sha256: 'a'.repeat(64),
  durationSeconds: 5, width: 1280, height: 720, frameRate: 24, thumbnailOutputId: null, expiresAt: null,
}
const policy: NonNullable<PiAgentSessionConfig['toolPolicy']> = {
  preset: 'workspace-edit', allowedTools: ['read'], allowedPaths: [], deniedPaths: [],
  commandPolicy: 'disabled', approvalMode: 'confirm-each', workspaceDir: '/workspace',
}
const secrets = {
  apiKey: 'private-key', url: 'https://private.example/video', path: '/private/video.mp4',
  windowsPath: 'C:\\private\\video.mp4', request: { creativeBrief: 'secret Pi prompt' },
  receipt: { receiptId: 'remote-receipt' }, referenceIds: ['remote-reference'],
}
const sensitiveText = Object.values(secrets).map(value => JSON.stringify(value)).join(' ')

type Handler = (event: Record<string, unknown>) => unknown | Promise<unknown>

/** Mock only the SDK extension API; exercise the factories used by createSession. */
async function sdk(overrides: Partial<PiAgentSessionConfig> = {}, result: unknown = job) {
  const definitions = new Map<string, ToolDefinition>()
  const handlers = new Map<string, Handler[]>()
  const calls: Array<{ name: VideoToolName; input: unknown; signal?: AbortSignal }> = []
  const approvals: unknown[] = []
  const events: unknown[] = []
  const host: VideoHostTools = {
    names,
    async execute(name, input, signal) {
      calls.push({ name, input, signal })
      if (result instanceof Error) throw result
      return result
    },
  }
  const config: PiAgentSessionConfig = {
    runId: 'run-a', modelId: 'model-a', gatewayUrl: 'http://localhost/v1', workspaceDir: '/workspace',
    agentDir: '/workspace/agent', sessionDir: '/workspace/sessions', systemPrompt: 'secret Pi prompt',
    getAccessToken: async () => 'test-token', videoTools: host,
    authorizeTool: async request => { approvals.push(request); return false },
    reportPolicyEvent: (type, data) => { events.push({ type, data }) }, ...overrides,
  }
  let active: string[] = []
  const api = {
    registerTool(tool: ToolDefinition) { definitions.set(tool.name, tool) },
    on(event: string, handler: Handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]) },
    getActiveTools() { return active },
  } as unknown as Parameters<ExtensionFactory>[0]
  const restore = setLogSink(() => {})
  try {
    for (const factory of buildExtensions(config, { tools: [], permissions: new Map(), dispose: async () => {} })) await factory(api)
  } finally { restore() }
  const videoNames = [...definitions.keys()].filter(name => name.startsWith('video_')) as VideoToolName[]
  const mediaNames = [...definitions.keys()].filter(name => name.startsWith('media_')) as Array<'media_get_job'>
  const options = sessionToolOptions(config.toolPolicy, config.disableTools, [], mediaNames, videoNames)
  active = options.tools ?? []
  async function emit(type: string, event: Record<string, unknown>) {
    const results = []
    for (const handler of handlers.get(type) ?? []) results.push(await handler(event))
    return results
  }
  async function execute(name: string, input: unknown, signal = new AbortController().signal) {
    const definition = definitions.get(name)
    assert.ok(definition, `Missing registered definition: ${name}`)
    return definition.execute('call-a', input, signal, undefined, {} as never)
  }
  return { config, definitions, options, calls, approvals, events, execute, emit, deactivate: () => { active = [] } }
}

function value(result: Awaited<ReturnType<Awaited<ReturnType<typeof sdk>>['execute']>>) {
  assert.equal(result.content[0].type, 'text')
  return result.content[0].type === 'text' ? result.content[0].text : ''
}

describe('video tools through the mocked Pi SDK extension API', () => {
  it('uses per-output failures and saved IDs when deciding which videos can still be saved', async () => {
    const partial = await sdk({}, { ...job, generationStatus: 'PARTIAL_SUCCEEDED', trackingStatus: 'STOPPED',
      saveStatus: 'SAVED', outputs: [output], outputErrors: [{ index: 1, code: 'RATE_LIMITED', message: 'private' }] })
    const result = value(await partial.execute('video_get_job', { jobId: job.jobId }))
    assert.match(result, /第 2 项：请求过于频繁/)
    assert.doesNotMatch(result, /private|尚无可展示/)
    for (const saved of [true, false]) {
      const tools = await sdk({}, { ...job, generationStatus: 'SUCCEEDED', trackingStatus: 'STOPPED', saveStatus: 'SAVE_FAILED',
        outputs: [output, { ...output, outputId: 'b', expiresAt: '2020-01-01T00:00:00Z' }], savedOutputIds: saved ? [output.outputId] : [], canDownload: true })
      const issue = JSON.parse(value(await tools.execute('video_get_job', { jobId: job.jobId }))).issue
      assert.match(issue, /原结果已过期/)
      assert.equal(issue.includes('其余未过期成果可重新保存'), !saved)
    }
  })

  it('keeps unknown billing readable alone and alongside settled jobs', async () => {
    const unknown = { ...job, jobId: 'job-b', generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'INTERRUPTED',
      billingStatus: 'UNKNOWN', error: 'NETWORK_TIMEOUT', amountCny: '0.900000' }
    const single = await sdk({}, unknown)
    const result = JSON.parse(value(await single.execute('video_get_job', { jobId: 'job-b' })))
    assert.equal(result.billingStatus, 'UNKNOWN')
    assert.match(result.issue, /提交结果尚未确认.*超时.*勿重复提交/)
    const list = await sdk({}, { mock: false, runtime: { ...videoFixture.runtime, executionMode: 'real' },
      jobs: [{ ...job, billingStatus: 'SETTLED' }, unknown] })
    const all = JSON.parse(value(await list.execute('video_get_job', {})))
    assert.equal(all.jobs.length, 2)
    assert.equal(all.jobs[1].issue, result.issue)
  })

  it('uses receipt permissions for model advice without disclosing private execution data', async () => {
    for (const trackingStatus of ['AUTH_REQUIRED', 'INTERRUPTED', 'STOPPED']) {
      const completed = trackingStatus === 'STOPPED'
      const tools = await sdk({}, { ...job, trackingStatus, canResumeTracking: false, canDownload: false,
        receiptVersion: 2, fileStatus: completed ? 'unavailable' : 'pending', saveStatus: completed ? 'SAVE_FAILED' : 'PENDING',
        generationStatus: completed ? 'SUCCEEDED' : 'QUEUED', execution: { requestId: 'private-request', taskId: 'private-task',
          submissionStatus: 'accepted', generationStatus: completed ? 'completed' : 'queued', isFinal: completed,
          observedAt: null, statusSource: null, billing: { status: 'unknown' } } })
      const text = value(await tools.execute('video_get_job', { jobId: job.jobId }))
      assert.match(JSON.parse(text).issue, completed ? /原结果当前不可下载/ : /当前无法继续查询原任务/)
      assert.doesNotMatch(text, /private-|请重新保存|恢复原任务|恢复授权后查询/)
    }
  })

  it('reports excessive video prompts before dispatch and keeps unavailable queries out of recovery advice', async () => {
    const runtime = await sdk({}, { ...job, generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'STOPPED', canResumeTracking: false })
    const rejected = JSON.parse(value(await runtime.execute('video_generate', { ...generation, creativeBrief: 'x'.repeat(4001) })))
    assert.match(rejected.error.message, /视频创作提示过长.*缩短正文/)
    assert.equal(rejected.error.submissionState, 'not_submitted')
    assert.equal(runtime.calls.length, 0)
    const result = JSON.parse(value(await runtime.execute('video_get_job', { jobId: job.jobId })))
    assert.equal(result.canResumeTracking, false)
    assert.match(result.issue, /无法查询原任务.*勿重复提交/)
  })
  it('rejects resolution URLs locally for legacy parameters and requestedSpec', async () => {
    for (const field of ['parameters', 'requestedSpec']) {
      const runtime = await sdk()
      const result = await runtime.execute('video_generate', { creativeBrief: 'demo', localAssetIds: [],
        [field]: { durationSeconds: 5, resolution: 'https://example.com/video' } })
      assert.match(value(result), /resolution/)
      assert.equal(runtime.calls.length, 0)
    }
  })

  it('advertises video-to-video only when authorized and forwards ordered video IDs without exposing upload credentials', async () => {
    const sent: unknown[] = []
    const runtime = videoRuntimeSchema.parse(sepVideoToVideoRuntimeFixture())
    const host: VideoHostTools = { names: ['video_get_job', 'video_from_video'], execute: async (name, input) => {
      if (name === 'video_get_job') return { mock: false, runtime, jobs: [], referenceVideos: [{ localAssetId: 'vref_1', taskId: 'task-a', name: 'product.mp4',
        mime: 'video/mp4', size: 1024, status: 'SAVED', uploaded: { referenceId: 'private-sep-id' }, path: secrets.path },
      { localAssetId: `vout_${'a'.repeat(64)}`, taskId: 'task-a', name: 'previous.mp4', mime: 'video/mp4', size: 1024,
        status: 'SAVED', sourceJobId: 'previous-job', sourceOutputId: 'previous-output', path: secrets.path }] }
      sent.push(input)
      return { ...job, operation: 'video-to-video', billingStatus: 'RESERVED', amountCny: '0.100000' }
    } }
    const tools = await sdk({ videoTools: host })
    assert.ok(tools.definitions.has('video_from_video'))
    const discovery = JSON.parse(value(await tools.execute('video_get_job', {})))
    assert.equal(discovery.referenceVideos[0].name, 'product.mp4')
    assert.deepEqual(discovery.referenceVideos[1], { localAssetId: `vout_${'a'.repeat(64)}`, taskId: 'task-a', name: 'previous.mp4', mime: 'video/mp4',
      size: 1024, status: 'SAVED', sourceJobId: 'previous-job', sourceOutputId: 'previous-output' })
    assert.doesNotMatch(JSON.stringify(discovery), /private-sep-id|private\/video/)
    const input = { creativeBrief: 'Edit the scene', localVideoAssetIds: ['vref_2', 'vref_1'], protocolVersion: 3,
      specRevision: 1, requestedSpec: { durationSeconds: 5, audio: false }, parameterSources: { durationSeconds: 'user', audio: 'user' } }
    assert.deepEqual((await tools.execute('video_from_video', input)).details, { isError: false })
    assert.deepEqual((sent[0] as { localVideoAssetIds: string[] }).localVideoAssetIds, ['vref_2', 'vref_1'])
    assert.deepEqual((await tools.execute('video_from_video', { ...input, localAssetIds: ['image-1'] })).details, { isError: true })
    assert.equal(sent.length, 1)
    const disabled = await sdk({ videoTools: host, toolPolicy: policy })
    assert.equal(disabled.definitions.has('video_from_video'), false)
  })
  it('preserves new video failure codes and supplies Chinese reasons in job and task queries', async () => {
    const failed = { ...job, generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'STOPPED', error: 'NEW_PROVIDER_FAILURE',
      failure: { code: 'SERVICE_UNAVAILABLE', stage: 'video-submit', source: 'upstream', message: 'Supplier account disabled',
        businessCode: 'NEW_PROVIDER_FAILURE', requestId: 'private-request-id', httpStatus: 503 } }
    for (const payload of [failed, { mock: true, runtime: videoFixture.runtime, jobs: [failed] }]) {
      const runtime = await sdk({}, payload)
      const text = value(await runtime.execute('video_get_job', 'jobs' in payload ? {} : { jobId: 'job-a' }))
      const parsed = JSON.parse(text)
      const projected = parsed.jobs?.[0] ?? parsed
      assert.equal(projected.error, 'NEW_PROVIDER_FAILURE')
      assert.equal(projected.failure.stage, 'video-submit')
      assert.match(projected.issue, /提交结果尚未确认.*视频提交.*供应商.*停用/)
      assert.doesNotMatch(text, /Supplier account disabled|private-request-id|httpStatus/)
    }
  })

  it('preserves safe conversation reference identities and strips internal paths from source metadata', async () => {
    const source = { localAssetId: 'reference-a', source: 'attachment', attachmentId: 'attachment-a', displayName: 'product.png' }
    const generated = { localAssetId: 'reference-b', source: 'generated', sourceArtifactId: 'output-b', jobId: 'image-job', outputId: 'image-output' }
    const runtime = await sdk({}, { mock: true, runtime: videoFixture.runtime, jobs: [], referenceAssets: [],
      referenceSources: [{ ...source, path: secrets.path }, { ...generated, apiKey: secrets.apiKey }] })
    const result = await runtime.execute('video_get_job', {})
    assert.deepEqual(JSON.parse(value(result)).referenceSources, [source, generated])
    assert.doesNotMatch(value(result), /private-key|private\/video/)
  })

  it('preserves saved real video results with fractional measured duration across generation and queries', async () => {
    const completed: VideoJobView = {
      ...job, protocolVersion: 3, specRevision: 1,
      parameters: { durationSeconds: 4 }, requestedSpec: { durationSeconds: 4 },
      actualSpec: { durationSeconds: 4.458333, width: 1344, height: 768, aspectRatio: '1344:768', frameRate: 24, audio: true, outputFormat: 'video/mp4' },
      acceptance: 'mismatched', error: 'OUTPUT_SPEC_MISMATCH',
      generationStatus: 'SUCCEEDED', trackingStatus: 'STOPPED', saveStatus: 'SAVED',
      billingStatus: 'SETTLED', amountCny: '28.800000', actualCostCny: '28.800000',
      outputs: [{ ...output, durationSeconds: 4.458333, width: 1344, height: 768 }],
    }
    for (const [name, input, payload] of [
      ['video_generate', { creativeBrief: 'A product video' }, completed],
      ['video_from_image', { creativeBrief: 'A product video', localAssetIds: ['asset-a'] }, { ...completed, operation: 'image-to-video', chainAssetIds: [`vout_${'a'.repeat(64)}`] }],
      ['video_get_job', { jobId: completed.jobId }, completed],
      ['video_get_job', {}, { mock: false, runtime: { ...videoFixture.runtime, executionMode: 'real' }, jobs: [completed] }],
    ] as const) {
      const runtime = await sdk({}, payload)
      const result = await runtime.execute(name, input)
      assert.deepEqual(result.details, { isError: false })
      const parsed = JSON.parse(value(result))
      const returned = 'jobs' in parsed ? parsed.jobs[0] : parsed
      assert.equal(returned.generationStatus, 'SUCCEEDED')
      assert.equal(returned.saveStatus, 'SAVED')
      assert.deepEqual(returned.actualSpec, completed.actualSpec)
      assert.deepEqual(returned.outputs, completed.outputs)
      assert.equal(returned.acceptance, 'mismatched')
      assert.equal(returned.error, 'OUTPUT_SPEC_MISMATCH')
      assert.equal(returned.actualCostCny, '28.800000')
      if (name === 'video_from_image') assert.deepEqual(returned.chainAssetIds, [`vout_${'a'.repeat(64)}`])
    }
  })

  it('accepts a versioned model proposal beyond legacy specifications without changing user audio intent', async () => {
    const runtime = await sdk()
    const input = { creativeBrief: 'A portrait product video', requirementId: 'video-b', protocolVersion: 3, specRevision: 2,
      requestedSpec: { durationSeconds: 12, aspectRatio: '9:16', resolution: '8k', frameRate: 29.97, audio: false, outputFormat: 'video/quicktime' },
      parameterSources: { durationSeconds: 'model', aspectRatio: 'user', resolution: 'model', frameRate: 'model', audio: 'user', outputFormat: 'user' } }
    const result = await runtime.execute('video_generate', input)
    assert.deepEqual(result.details, { isError: false })
    assert.deepEqual(runtime.calls[0].input, { ...input, localAssetIds: [] })
    assert.doesNotMatch(runtime.definitions.get('video_generate')!.description, /host.*defaults|backend defaults|Only specify parameters explicitly/)
    const schema = JSON.stringify(runtime.definitions.get('video_generate')!.parameters)
    assert.match(schema, /requestedSpec/)
    assert.match(schema, /requirementId/)
    assert.match(schema, /parameterSources/)
    const fields = (runtime.definitions.get('video_generate')!.parameters as { properties: Record<string, { pattern?: string; properties: Record<string, { pattern?: string }> }> }).properties
    assert.equal(fields.profileId.pattern, '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$')
    assert.equal(fields.requestedSpec.properties.outputFormat.pattern, undefined)
    const containerInput = { ...input, profileId: 'video.profile', requestedSpec: { ...input.requestedSpec, outputFormat: 'mp4' } }
    assert.deepEqual((await runtime.execute('video_generate', containerInput)).details, { isError: false })
    assert.deepEqual(runtime.calls[1].input, { ...containerInput, localAssetIds: [] })
  })

  it('returns structured missing-spec context without diagnosing missing authorization', async () => {
    const runtime = await sdk({}, new AppError('MISSING_SPEC', { details: { field: 'requestedSpec.durationSeconds', source: 'pricing', stage: 'video-quote', submissionState: 'not_submitted' } }))
    const result = await runtime.execute('video_generate', { creativeBrief: 'A product video' })
    const error = JSON.parse(value(result)).error
    assert.equal(error.code, 'MISSING_SPEC')
    assert.equal(error.field, 'requestedSpec.durationSeconds')
    assert.equal(error.source, 'pricing')
    assert.equal(error.submissionState, 'not_submitted')
  })

  it('accepts a brief without a profile or technical specifications', async () => {
    const runtime = await sdk()
    const result = await runtime.execute('video_generate', { creativeBrief: 'A product video' })
    assert.deepEqual(result.details, { isError: false })
    assert.deepEqual(runtime.calls[0].input, { creativeBrief: 'A product video', localAssetIds: [] })
  })

  it('allows video discovery without guessing a job id and strips arbitrary reference fields', async () => {
    const asset = { localAssetId: 'asset-a', taskId: 'task-a', jobId: null, outputId: null, source: 'reference', mime: 'image/png', size: 30, width: 1, height: 1, status: 'SAVED' }
    const runtime = await sdk({}, { mock: true, runtime: videoFixture.runtime, jobs: [], referenceAssets: [{ ...asset, ...secrets }] })
    const result = await runtime.execute('video_get_job', {})
    assert.deepEqual(result.details, { isError: false })
    assert.deepEqual(JSON.parse(value(result)).referenceAssets, [asset])
    assert.ok(!value(result).includes('private-key'))
  })

  it('reports fixed business codes without echoing exception messages or inventing missing models', async () => {
    for (const code of ['INVALID_ARGUMENT', 'PERMISSION_DENIED', 'AUTH_REQUIRED', 'NETWORK_ERROR', 'CONFLICT', 'SERVICE_UNAVAILABLE'] as const) {
      const runtime = await sdk({}, new AppError(code, { message: sensitiveText }))
      const result = await runtime.execute('video_generate', { creativeBrief: 'A product video' })
      assert.deepEqual(result.details, { isError: true })
      const error = JSON.parse(value(result)).error
      assert.equal(error.code, code)
      assert.ok(error.message.length > 20)
      assert.ok(!value(result).includes('private-key'))
      assert.ok(!value(result).includes('private.example'))
    }
  })

  it('maps Skill download rate limits and keeps structured diagnostics sanitized', async () => {
    const records: Array<Record<string, unknown>> = []
    const restore = setLogSink(record => { records.push(record.fields) })
    try {
      const runtime = await sdk({}, new AuthApiError({ statusCode: 429, message: 'secret token body' }, 'skills'))
      const result = await runtime.execute('video_generate', { creativeBrief: 'A product video' })
      const error = JSON.parse(value(result)).error
      assert.equal(error.code, 'RATE_LIMITED')
      assert.match(error.message, /能力包.*请求过于频繁/)
      assert.ok(!value(result).includes('secret token body'))
      assert.deepEqual(records.at(-1), {
        runId: 'run-a', tool: 'video_generate', toolCallId: 'call-a', exceptionType: 'AuthApiError', code: 'RATE_LIMITED',
        httpStatus: 429, resource: 'skills', stage: 'skill-preparation',
      })
    } finally { restore() }
  })

  it('preserves safe business errors in generated jobs and later job queries', async () => {
    for (const error of ['INSUFFICIENT_FUNDS', 'VIDEO_BUDGET_EXCEEDED', 'MEDIA_FORBIDDEN', 'QUOTE_EXPIRED', 'VIDEO_CONCURRENCY_LIMIT']) {
      const failedJob = { ...job, generationStatus: 'FAILED', trackingStatus: 'STOPPED', error }
      for (const [name, input, payload] of [
        ['video_generate', generation, failedJob],
        ['video_get_job', { jobId: job.jobId }, { mock: true, runtime: videoFixture.runtime, jobs: [failedJob] }],
      ] as const) {
        const runtime = await sdk({}, payload)
        const result = await runtime.execute(name, input)
        assert.deepEqual(result.details, { isError: false })
        const parsed = JSON.parse(value(result))
        assert.equal(('jobs' in parsed ? parsed.jobs[0] : parsed).error, error)
      }
    }
  })

  it('reports a platform business rejection with a safe request ID and fixed message', async () => {
    const records: Array<Record<string, unknown>> = []
    const restore = setLogSink(record => { records.push(record.fields) })
    try {
      const error = new SepVideoGatewayError('VIDEO_HTTP_ERROR', 402, 'video-submit', {
        businessCode: 'VIDEO_BUDGET_EXCEEDED', source: 'platform', requestId: 'req-safe-1',
      })
      const runtime = await sdk({}, error)
      const result = await runtime.execute('video_generate', generation)
      assert.deepEqual(result.details, { isError: true })
      assert.deepEqual(JSON.parse(value(result)).error, { code: 'VIDEO_BUDGET_EXCEEDED', message: '已超过企业视频预算。',
        businessCode: 'VIDEO_BUDGET_EXCEEDED', gatewayCode: 'VIDEO_HTTP_ERROR', httpStatus: 402,
        requestId: 'req-safe-1', source: 'platform', stage: 'video-submit', submissionState: 'not_submitted', billingState: 'not_reserved' })
      assert.deepEqual(records.at(-1), { runId: 'run-a', tool: 'video_generate', toolCallId: 'call-a',
        exceptionType: 'SepVideoGatewayError', code: 'VIDEO_BUDGET_EXCEEDED', httpStatus: 402,
        resource: 'video', stage: 'video-submit', requestId: 'req-safe-1' })
    } finally { restore() }
  })

  it('maps unknown errors to a fixed business code without exposing secrets', async () => {
    const records: Array<Record<string, unknown>> = []
    const restore = setLogSink(record => { records.push(record.fields) })
    try {
      const runtime = await sdk({}, Object.assign(new Error(sensitiveText), { name: sensitiveText, statusCode: 700 }))
      const result = await runtime.execute('video_generate', { creativeBrief: 'A product video' })
      const error = JSON.parse(value(result)).error
      assert.equal(error.code, 'INTERNAL_ERROR')
      assert.ok(!value(result).includes('private-key'))
      assert.equal(records.at(-1)?.code, 'INTERNAL_ERROR')
      assert.equal(records.at(-1)?.exceptionType, 'Error')
      assert.equal(records.at(-1)?.httpStatus, undefined)
      assert.ok(!JSON.stringify(records).includes('private-key'))
    } finally { restore() }
  })

  it('does not forward free-form AppError diagnostic metadata', async () => {
    const records: Array<Record<string, unknown>> = []
    const restore = setLogSink(record => { records.push(record.fields) })
    try {
      const runtime = await sdk({}, new AppError('INTERNAL_ERROR', { details: { stage: sensitiveText, resource: sensitiveText, statusCode: 503 } }))
      await runtime.execute('video_generate', { creativeBrief: 'A product video' })
      assert.deepEqual(records.at(-1), {
        runId: 'run-a', tool: 'video_generate', toolCallId: 'call-a', exceptionType: 'AppError', code: 'INTERNAL_ERROR', httpStatus: 503,
      })
      assert.ok(!JSON.stringify(records).includes('private-key'))
    } finally { restore() }
  })

  it('retains safe HTTP status from real video gateway errors', async () => {
    for (const [statusCode, code] of [[429, 'RATE_LIMITED'], [503, 'SERVICE_UNAVAILABLE']] as const) {
      const records: Array<Record<string, unknown>> = []
      const restore = setLogSink(record => { records.push(record.fields) })
      try {
        const runtime = await sdk({}, new SepVideoGatewayError('VIDEO_UPSTREAM_ERROR', statusCode))
        const result = await runtime.execute('video_generate', { creativeBrief: 'A product video' })
        assert.equal(JSON.parse(value(result)).error.code, code)
        assert.equal(records.at(-1)?.httpStatus, statusCode)
        assert.equal(records.at(-1)?.exceptionType, 'SepVideoGatewayError')
      } finally { restore() }
    }
  })

  it('distinguishes SEP quote denial from local approval denial without leaking response details', async () => {
    const records: Array<Record<string, unknown>> = []
    const restore = setLogSink(record => { records.push(record.fields) })
    try {
      const gatewayError = new SepVideoGatewayError('VIDEO_HTTP_ERROR', 403, 'video-quote')
      const runtime = await sdk({}, gatewayError)
      const result = await runtime.execute('video_generate', { creativeBrief: 'A product video' })
      const error = JSON.parse(value(result)).error
      assert.equal(error.code, 'PERMISSION_DENIED')
      assert.match(error.message, /平台拒绝了视频报价请求.*尚未进入本地审批/)
      assert.deepEqual(records.at(-1), { runId: 'run-a', tool: 'video_generate', toolCallId: 'call-a',
        exceptionType: 'SepVideoGatewayError', code: 'PERMISSION_DENIED', httpStatus: 403, resource: 'video', stage: 'video-quote' })
      assert.equal(error.gatewayCode, 'VIDEO_HTTP_ERROR')
      assert.doesNotMatch(error.message, /VIDEO_HTTP_ERROR|Bearer|private/)
      assert.doesNotMatch(value(result), /Bearer|private/)
      const local = await sdk({}, new AppError('PERMISSION_DENIED'))
      assert.doesNotMatch(JSON.parse(value(await local.execute('video_generate', { creativeBrief: 'A product video' }))).error.message, /quote request/)
    } finally { restore() }
  })
  it('accepts real job and task queries with every billing state and preserves measured output metadata', async () => {
    for (const billingStatus of ['NOT_RESERVED', 'RESERVED', 'RECONCILING', 'SETTLED', 'RELEASED'] as const) {
      const measured = { ...output, width: 1344, height: 768, durationSeconds: 4.458333, frameRate: 24 }
      const realJob = { ...job, generationStatus: 'SUCCEEDED', billingStatus, amountCny: '0.900000',
        actualCostCny: '0.800000', amountUsd: '0.12', outputs: [measured] }
      const realTask = { mock: false, runtime: videoRuntimeSchema.parse({ ...videoFixture.runtime, executionMode: 'real' }), jobs: [realJob] }
      for (const payload of [realJob, realTask]) {
        const runtime = await sdk({}, { ...payload, ...secrets })
        const result = await runtime.execute('video_get_job', { jobId: 'job-a' })
        assert.deepEqual(result.details, { isError: false })
        const parsed = JSON.parse(value(result))
        const projected = 'jobs' in parsed ? parsed.jobs[0] : parsed
        assert.deepEqual(projected, realJob)
        if ('runtime' in parsed) { assert.equal(parsed.mock, false); assert.equal(parsed.runtime.executionMode, 'real') }
        for (const secret of ['private-key', 'private.example', '/private/video.mp4', 'secret Pi prompt', 'remote-receipt', 'remote-reference']) assert.ok(!value(result).includes(secret))
      }
    }
  })

  it('preserves arrangement artifact receipts and strips host-only data from direct jobs and task queries', async () => {
    const artifacts = [
      { artifactId: `vout_${'a'.repeat(64)}`, sha256: 'b'.repeat(64), status: 'saved' },
      { artifactId: `vout_${'c'.repeat(64)}`, status: 'saving' },
    ]
    const augmentedJob = { ...job, artifacts: artifacts.map(artifact => ({ ...artifact, ...secrets })), ...secrets }
    for (const [name, input, payload] of [
      ['video_generate', generation, augmentedJob],
      ['video_get_job', { jobId: job.jobId }, { mock: true, runtime: videoFixture.runtime, jobs: [augmentedJob], ...secrets }],
    ] as const) {
      const runtime = await sdk({}, payload)
      const result = await runtime.execute(name, input)
      assert.deepEqual(result.details, { isError: false })
      const parsed = JSON.parse(value(result))
      const projected = 'jobs' in parsed ? parsed.jobs[0] : parsed
      assert.deepEqual(projected, { ...job, artifacts })
      for (const secret of ['private-key', 'private.example', '/private/video.mp4', 'secret Pi prompt', 'remote-receipt', 'remote-reference']) {
        assert.ok(!value(result).includes(secret))
      }
    }
  })

  it('rejects malformed arrangement artifact receipts without forwarding host data', async () => {
    const artifact = { artifactId: `vout_${'a'.repeat(64)}`, sha256: 'b'.repeat(64), status: 'saved' }
    for (const artifacts of [
      [{ ...artifact, artifactId: secrets.path }],
      [{ ...artifact, artifactId: `vout_${'a'.repeat(63)}` }],
      [{ ...artifact, artifactId: `iout_${'a'.repeat(64)}` }],
      [{ ...artifact, sha256: secrets.apiKey }],
      [{ ...artifact, status: 'SAVED' }],
      [{ artifactId: artifact.artifactId }],
      Array.from({ length: 5 }, () => artifact),
    ]) {
      for (const payload of [
        { ...job, artifacts, ...secrets },
        { mock: true, runtime: videoFixture.runtime, jobs: [{ ...job, artifacts, ...secrets }] },
      ]) {
        const runtime = await sdk({}, payload)
        const result = await runtime.execute('video_get_job', { jobId: job.jobId })
        assert.deepEqual(result.details, { isError: true })
        assert.equal(JSON.parse(value(result)).error.code, 'INTERNAL_ERROR')
        assert.doesNotMatch(value(result), /private-key|private\.example|\/private\/video\.mp4|remote-receipt/)
        assert.ok(!value(result).includes(artifact.artifactId))
      }
    }
  })

  it('rejects mixed mock/real task modes, invented billing and malformed costs without forwarding host data', async () => {
    const realJob = { ...job, billingStatus: 'RECONCILING', amountCny: '0.900000' }
    const realRuntime = videoRuntimeSchema.parse({ ...videoFixture.runtime, executionMode: 'real' })
    for (const payload of [
      { ...realJob, billingStatus: 'UNKNOWN' }, { ...realJob, amountCny: '-0.900000' },
      { ...realJob, generationStatus: 'SUBMISSION_UNKNOWN', billingStatus: 'UNKNOWN', actualCostCny: '0.900000' },
      { ...realJob, generationStatus: 'SUBMISSION_UNKNOWN', billingStatus: 'INVENTED' },
      { ...realJob, actualCostCny: sensitiveText }, { ...realJob, amountUsd: 'NaN' }, { ...job, amountCny: '0.000000' },
      { mock: false, runtime: realRuntime, jobs: [job] }, { mock: true, runtime: realRuntime, jobs: [realJob] },
      { mock: false, runtime: videoFixture.runtime, jobs: [realJob] },
      { mock: true, runtime: videoFixture.runtime, jobs: [realJob] },
    ]) {
      const runtime = await sdk({}, payload)
      const result = await runtime.execute('video_get_job', { jobId: 'job-a' })
      assert.deepEqual(result.details, { isError: true })
      assert.equal(JSON.parse(value(result)).error.code, 'INTERNAL_ERROR')
    }
  })
  it('registers strict definitions independently of image tools and never advertises cancel', async () => {
    const runtime = await sdk({ mediaTools: { names: ['media_get_job'], execute: async () => null } })
    assert.deepEqual([...runtime.definitions.keys()], ['bash', 'read', 'get_current_time', 'media_get_job', ...names])
    assert.deepEqual(runtime.options.tools, ['read', 'bash', 'edit', 'write', 'get_current_time', 'media_get_job', ...names])
    for (const name of names) {
      const definition = runtime.definitions.get(name)!
      assert.equal(definition.executionMode, 'sequential')
      assert.equal((definition.parameters as Record<string, unknown>).additionalProperties, false)
    }
    const schema = runtime.definitions.get('video_from_image')!.parameters as Record<string, unknown>
    assert.deepEqual(schema.required, ['localAssetIds', 'creativeBrief'])
    assert.deepEqual((runtime.definitions.get('video_generate')!.parameters as Record<string, unknown>).required, ['creativeBrief'])
    const fields = schema.properties as Record<string, Record<string, unknown>>
    assert.equal(fields.operation.const, 'image-to-video')
    assert.equal(fields.localAssetIds.maxItems, 32)
    assert.equal(fields.parameters.additionalProperties, false)
    assert.equal((runtime.definitions.get('video_get_job')!.parameters as Record<string, unknown>).required, undefined)
    assert.equal(runtime.definitions.has('video_cancel_job'), false)
    assert.ok(!JSON.stringify([...runtime.definitions.values()]).includes('secret Pi prompt'))
  })

  it('only advertises injected known names, even when policy lists unavailable or cancellation tools', async () => {
    for (const videoTools of [undefined, { names: [] as const, execute: async () => job }]) {
      const runtime = await sdk({ videoTools, toolPolicy: { ...policy, allowedTools: [...names, 'video_cancel_job', 'video_unknown'] } })
      assert.deepEqual([...runtime.definitions.keys()], ['get_current_time'])
      assert.deepEqual(runtime.options.tools, ['get_current_time'])
    }
    const runtime = await sdk({ videoTools: { names: ['video_get_job', 'video_cancel_job'] as unknown as VideoToolName[], execute: async () => job } })
    assert.deepEqual([...runtime.definitions.keys()], ['bash', 'read', 'get_current_time', 'video_get_job'])
  })

  it('forwards ordered V3 image references through the actual SDK tool dispatcher', async () => {
    const runtime = await sdk()
    const input = { creativeBrief: 'Use all three product views', protocolVersion: 3, specRevision: 1,
      requestedSpec: { durationSeconds: 4 }, parameterSources: { durationSeconds: 'model' },
      localAssetIds: ['third', 'first', 'second'] }
    const result = await runtime.execute('video_from_image', input)
    assert.deepEqual(result.details, { isError: false })
    assert.deepEqual(runtime.calls[0]?.input, input)
    const tooMany = await runtime.execute('video_from_image', { ...input, localAssetIds: Array.from({ length: 33 }, (_, i) => `image-${i}`) })
    assert.deepEqual(tooMany.details, { isError: true })
    assert.equal(runtime.calls.length, 1)
  })

  it('forwards validated generation, query and AbortSignal without a duplicate Pi approval', async () => {
    const runtime = await sdk()
    for (const [name, input] of [
      ['video_generate', { ...generation, creativeBrief: '  A product video  ' }],
      ['video_from_image', { ...generation, operation: 'image-to-video', localAssetIds: ['asset-a'] }],
      ['video_get_job', { jobId: 'job-a' }],
    ] as const) {
      assert.deepEqual(await runtime.emit('tool_call', { toolName: name, input }), [{ block: false }])
      const signal = new AbortController().signal
      const result = await runtime.execute(name, input, signal)
      assert.deepEqual(result.details, { isError: false })
      assert.deepEqual(JSON.parse(value(result)), job)
      assert.equal(runtime.calls.at(-1)?.signal, signal)
    }
    assert.deepEqual(runtime.calls[0].input, generation)
    assert.equal(runtime.calls.length, 3)
    assert.deepEqual(runtime.approvals, [])
  })

  it('validates strict generation inputs inside execute before calling the facade', async () => {
    const runtime = await sdk()
    const invalid = [null, {}, { ...generation, ...secrets }, { ...generation, profileId: '../profile' },
      { ...generation, creativeBrief: ' ' }, { ...generation, creativeBrief: 'a'.repeat(4001) },
      { ...generation, localAssetIds: ['remote-reference'] }, { ...generation, operation: 'image-to-video', localAssetIds: ['asset-a'] },
      { ...generation, parameters: { ...parameters, path: '/private/video.mp4' } },
      { ...generation, parameters: { ...parameters, durationSeconds: 0 } },
      { ...generation, parameters: { ...parameters, audio: 'false' } },
      { ...generation, parameters: { ...parameters, frameRate: -1 } },
      { ...generation, parameters: { ...parameters, resolution: 'https://private.example' } },
      { ...generation, parameters: { ...parameters, outputFormat: 'image/png' } },
    ]
    for (const input of invalid) {
      const result = await runtime.execute('video_generate', input)
      assert.deepEqual(result.details, { isError: true })
      assert.equal(JSON.parse(value(result)).error.code, 'INVALID_ARGUMENT')
    }
    for (const localAssetIds of [[], ['asset-a', 'asset-a'], ['asset-a', 'asset-b'], ['/private/file']]) {
      const result = await runtime.execute('video_from_image', { ...generation, operation: 'image-to-video', localAssetIds })
      assert.deepEqual(result.details, { isError: true })
    }
    assert.deepEqual((await runtime.execute('video_from_image', generation)).details, { isError: true })
    assert.deepEqual(runtime.calls, [])
  })

  it('requires a strict local jobId object and ignores an already aborted call', async () => {
    const runtime = await sdk()
    for (const input of [{ jobId: '../job' }, { jobId: 'job-a', receiptId: 'remote-receipt' }, { jobId: 'a'.repeat(129) }]) {
      assert.deepEqual((await runtime.execute('video_get_job', input)).details, { isError: true })
    }
    const signal = AbortSignal.abort(new Error(sensitiveText))
    const result = await runtime.execute('video_get_job', { jobId: 'job-a' }, signal)
    assert.equal(value(result), 'Video tool request cancelled.')
    assert.deepEqual(runtime.calls, [])
  })

  it('discards a result when cancellation arrives while the host executes', async () => {
    const controller = new AbortController()
    const runtime = await sdk({ videoTools: {
      names: ['video_get_job'], async execute(_name, _input, signal) {
        assert.equal(signal, controller.signal)
        controller.abort(new Error(sensitiveText))
        return job
      },
    } })
    assert.equal(value(await runtime.execute('video_get_job', { jobId: 'job-a' }, controller.signal)), 'Video tool request cancelled.')
  })

  it('honors read-only, workspace allowlists, disableTools and full-local host delegation', async () => {
    for (const toolPolicy of [
      { ...policy, preset: 'read-only' as const, allowedTools: names }, policy,
      { ...policy, allowedTools: ['video_from_image'] },
      { ...policy, preset: 'full-local' as const, approvalMode: 'auto-approve' as const },
      { ...policy, preset: 'full-local' as const },
    ]) {
      const runtime = await sdk({ toolPolicy })
      const expected = toolPolicy.preset === 'full-local' ? names
        : toolPolicy.preset === 'read-only' ? ['video_get_job'] : [...names].filter(name => name === 'video_get_job' || toolPolicy.allowedTools.includes(name))
      const encodingTools = ['bash', 'read', 'grep', 'get_current_time'].filter(name => runtime.options.tools?.includes(name))
      assert.deepEqual([...runtime.definitions.keys()], [...encodingTools, ...expected])
      for (const name of [...names, 'video_cancel_job', 'video_unknown']) {
        const [decision] = await runtime.emit('tool_call', { toolName: name, input: generation })
        assert.equal((decision as { block: boolean }).block, !expected.includes(name))
      }
      if (runtime.definitions.has('video_generate')) await runtime.execute('video_generate', generation)
      assert.equal(runtime.approvals.length, 0)
    }
    const disabled = await sdk({ disableTools: true, toolPolicy: { ...policy, preset: 'full-local', approvalMode: 'auto-approve' } })
    assert.deepEqual(disabled.options, { noTools: 'all' })
    assert.equal(disabled.definitions.size, 0)
    assert.equal(((await disabled.emit('tool_call', { toolName: 'video_generate' }))[0] as { block: boolean }).block, true)
  })

  it('blocks inactive tools and rechecks revoked facade names and policy before execute', async () => {
    const runtime = await sdk()
    runtime.deactivate()
    assert.equal(((await runtime.emit('tool_call', { toolName: 'video_generate' }))[0] as { block: boolean }).block, true)
    runtime.config.toolPolicy = { ...policy, preset: 'read-only' }
    assert.deepEqual((await runtime.execute('video_generate', generation)).details, { isError: true })
    runtime.config.videoTools = { names: [], execute: async () => job }
    assert.deepEqual((await runtime.execute('video_get_job', { jobId: 'job-a' })).details, { isError: true })
    assert.equal(runtime.calls.length, 0)
    assert.ok(runtime.events.length > 0)
  })

  it('projects job/output views and removes arbitrary host data and echoed sensitive errors', async () => {
    const runtime = await sdk({}, { ...job, ...secrets, error: sensitiveText, outputs: [{ ...output, ...secrets }] })
    const result = await runtime.execute('video_get_job', { jobId: 'job-a' })
    assert.deepEqual(result.details, { isError: false })
    const projected = JSON.parse(value(result))
    assert.deepEqual(projected, { ...job, error: 'MEDIA_FAILED', issue: projected.issue, outputs: [output] })
    assert.match(projected.issue, /尚未取得具体原因/)
    assert.doesNotMatch(value(result), /private-key|private\.example|private\/video|secret Pi prompt/)
    assert.equal(await runtime.emit('tool_result', { toolName: 'video_get_job', details: result.details }).then(values => values[0]), undefined)
  })

  it('projects task views, limits runtime tool names and suppresses free-form profile text', async () => {
    const task: VideoTaskView = {
      mock: true, jobs: [job], runtime: {
        protocolVersion: 1, executionAvailable: true, defaultProfileId: 'profile-a', tools: [...names, 'video_cancel_job'],
        profiles: [{
          profileId: 'profile-a', kind: 'video', displayName: 'secret Pi prompt', configVersion: 'v1',
          operations: ['image-to-video', 'text-to-video'], executionMode: 'async-query',
          capabilities: {
            supportsTextToVideo: true, supportsImageToVideo: true, supportsAudio: false, durationsSeconds: [5], aspectRatios: ['16:9'],
            resolutions: ['720p'], frameRates: [24], maxInputBytes: 1024, maxReferenceCount: 1,
            outputFormats: ['video/mp4'], supportsTaskQuery: true, supportsCancel: true, resultRetentionSeconds: 60,
          },
        }],
      },
    }
    const runtime = await sdk({ videoTools: { names: ['video_get_job'], execute: async () => ({ ...task, ...secrets, jobs: [{ ...job, ...secrets }] }) } })
    const result = await runtime.execute('video_get_job', { jobId: 'job-a' })
    const expected = structuredClone(task)
    expected.runtime.tools = ['video_get_job']
    expected.runtime.profiles[0].displayName = 'Video profile'
    assert.deepEqual(JSON.parse(value(result)), expected)
  })

  it('fails closed on raw errors, transport records, malformed or unbounded business fields', async () => {
    const cycle: Record<string, unknown> = {}; cycle.self = cycle
    for (const result of [new Error(sensitiveText), { ok: false, error: { message: sensitiveText } }, secrets, cycle,
      { ...job, generationStatus: sensitiveText }, { ...job, taskId: secrets.path },
      { ...job, error: sensitiveText.repeat(100) }, { ...job, createdAt: Infinity },
      { ...job, parameters: { ...parameters, aspectRatio: '1'.repeat(100) + ':1' } },
      { ...job, outputs: Array(5).fill(output) }, { ...job, outputs: [{ ...output, outputId: secrets.url }] },
      { mock: true, runtime: { protocolVersion: 1, executionAvailable: false, defaultProfileId: null, tools: [], profiles: [] }, jobs: Array(51).fill(job) },
    ]) {
      const runtime = await sdk({}, result)
      const failure = await runtime.execute('video_get_job', { jobId: 'job-a' })
      assert.equal(JSON.parse(value(failure)).error.code, 'INTERNAL_ERROR')
      assert.deepEqual(failure.details, { isError: true })
      const known = await runtime.emit('tool_result', { toolName: 'video_get_job', details: failure.details })
      assert.deepEqual(known.filter(result => result !== undefined), [{ isError: true }])
      const unknown = await runtime.emit('tool_result', { toolName: 'video_unknown', details: failure.details })
      assert.ok(unknown.every(result => result === undefined))
    }
  })

  it('bounds the total serialized result while keeping every individual business field valid', async () => {
    const runtime = await sdk({}, {
      mock: true, runtime: { protocolVersion: 1, executionAvailable: false, defaultProfileId: null, tools: [], profiles: [] },
      jobs: Array(50).fill({ ...job, outputs: Array(4).fill(output) }),
    })
    const result = await runtime.execute('video_get_job', { jobId: 'job-a' })
    assert.deepEqual(result.details, { isError: true })
    assert.equal(value(result), 'Video tool result exceeds the safe limit.')
  })
})

describe('isolated streaming video model fixture with the actual Pi SDK', () => {
  for (const { denied, real } of [{ denied: false, real: false }, { denied: true, real: false }, { denied: false, real: true }]) {
    it(`runs deterministic ${real ? 'real-contract' : 'mock'} generation and ${denied ? 'stops on host denial' : 'queries the returned job'} without external I/O`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'sep-pi-video-'))
      const input = { ...generation, operation: 'image-to-video' as const, localAssetIds: ['asset-a'] }
      const model = createPiVideoModelMock({ generationInput: input })
      const originalFetch = globalThis.fetch
      const restoreLog = setLogSink(() => {})
      const executions: Array<{ name: VideoToolName; input: unknown }> = []
      const requests: unknown[] = []
      let session: Awaited<ReturnType<PiCodingAgentAdapter['createSession']>> | undefined
      globalThis.fetch = async (url, options) => {
        assert.equal(String(url), 'http://127.0.0.1:1/pi-video-model-mock/chat/completions')
        assert.equal(typeof options?.body, 'string')
        const body: unknown = JSON.parse(options!.body as string)
        requests.push(body)
        return model.respond(body)
      }
      try {
        session = await new PiCodingAgentAdapter().createSession({
          runId: 'run-video', modelId: 'model-video', gatewayUrl: 'http://127.0.0.1:1/pi-video-model-mock',
          workspaceDir: root, agentDir: join(root, 'agent'), sessionDir: join(root, 'sessions'), mcpServers: [],
          getAccessToken: async () => 'test-token', authorizeTool: async () => { assert.fail('Host owns video approvals') },
          videoTools: { names: ['video_from_image', 'video_get_job'], async execute(name, input, signal) {
            assert.ok(signal instanceof AbortSignal)
            executions.push({ name, input })
            if (denied) throw new Error(sensitiveText)
            return { ...job, ...secrets, operation: 'image-to-video', error: null,
              ...(real ? { billingStatus: 'RECONCILING', amountCny: '0.900000', amountUsd: '0.12', generationStatus: 'SUCCEEDED',
                outputs: [{ ...output, width: 1344, height: 768, durationSeconds: 4.458333 }] } : {}) }
          } },
        })
        await session.prompt(PI_VIDEO_MODEL_MOCK_PROMPT)
        assert.deepEqual(executions, denied ? [{ name: 'video_from_image', input }] : [
          { name: 'video_from_image', input }, { name: 'video_get_job', input: { jobId: job.jobId } },
        ])
        assert.deepEqual(model.audit, {
          requests: denied ? 2 : 3,
          steps: { video_from_image: 1, video_get_job: denied ? 0 : 1, final: 1, businessError: denied ? 1 : 0 },
          generationCount: 1,
        })
        for (const secret of ['private-key', 'private.example', '/private/video.mp4', 'secret Pi prompt', 'remote-receipt', 'remote-reference']) {
          assert.ok(!JSON.stringify(requests).includes(secret))
        }
      } finally {
        try { await session?.dispose() } finally {
          globalThis.fetch = originalFetch
          restoreLog()
          await rm(root, { recursive: true, force: true })
        }
      }
    })
  }

  it('validates fixture input and rejects missing tools, wrong prompts or forged history without echoing data', async () => {
    assert.throws(() => createPiVideoModelMock({ generationInput: generation }), /INVALID_GENERATION_INPUT/)
    const model = createPiVideoModelMock({ generationInput: { ...generation, operation: 'image-to-video', localAssetIds: ['asset-a'] } })
    const tools = ['video_from_image', 'video_get_job'].map(name => ({ type: 'function', function: { name } }))
    const body = { model: 'model-video', stream: true, tools, messages: [{ role: 'user', content: PI_VIDEO_MODEL_MOCK_PROMPT }] }
    assert.throws(() => model.respond({ ...body, tools: [] }), /TOOL_NOT_ADVERTISED/)
    assert.throws(() => model.respond({ ...body, messages: [{ role: 'user', content: sensitiveText }] }), { message: 'Pi video model mock: UNKNOWN_PROMPT' })
    assert.throws(() => model.respond({ ...body, messages: [...body.messages, { role: 'assistant', content: null,
      tool_calls: [{ id: 'bad', type: 'function', function: { name: 'video_from_image', arguments: JSON.stringify(secrets) } }],
    }, { role: 'tool', content: '{}', tool_call_id: 'bad' }] }), { message: 'Pi video model mock: INVALID_TOOL_HISTORY' })
  })
})

it('projects persisted submit specification diagnostics safely alongside unresolved job state', async () => {
  const specFailure = { code: 'UPSTREAM_SPEC_UNSUPPORTED' as const, source: 'provider' as const, field: 'resolution', requestedValue: '8k',
    alternatives: [{ resolution: '1080p' }], submissionState: 'not_submitted' as const, billingState: 'not_reserved' as const }
  const pending = { ...job, generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'INTERRUPTED', billingStatus: 'RECONCILING', error: specFailure.code, specFailure }
  const runtime = await sdk({}, { ...pending, specFailure: { ...specFailure, message: 'Bearer private-secret', reason: 'https://private.invalid', rawBody: 'private-secret' } })
  const result = await runtime.execute('video_get_job', { jobId: job.jobId })
  assert.deepEqual(JSON.parse(value(result)).specFailure, specFailure)
  assert.equal(JSON.parse(value(result)).generationStatus, 'SUBMISSION_UNKNOWN')
  assert.doesNotMatch(value(result), /private-secret|private\.invalid|rawBody|Bearer/)
})
