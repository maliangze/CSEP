import { endResponse, fixtureTranscript, writeResponseDelta } from '../../scripts/responses-test-fixture'
import { browserWorkspaceFixture } from '../pi/sdk/browser-workspace-fixture'
import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ArrangementWorkPlan, EmployeeWorkPlan, ScheduleInput, ScheduledOccurrence } from '../../src/shared/scheduled-tasks'
import { defaultScheduledPermissions } from '../../src/shared/scheduled-tasks'
import { RUNTIME_FAILURE_EVENT } from '../../src/shared/runtime-feedback'
import { ScheduledTaskStore } from '../data/scheduled-task-store'
import { inspectScheduledOutputDirectory } from '../data/scheduled-output-directory'
import { captureWechatWorkspace } from '../data/wechat-workspace'
import { ConnectorInputError, ScheduledConnectorError, type ConnectorBinding } from '../domain/connectors'
import { SCHEDULED_TEXT_DELIVERY_TOOL } from '../domain/arrangement-delivery'
import { WorkPlanStore } from '../data/work-plan-store'
import { DocumentPreviewStore } from '../data/document-preview-store'
import { TaskMetadataStore } from '../data/task-metadata-store'
import { TaskRunStore } from '../data/task-run-store'
import { ArrangementCheckpointStore } from '../data/arrangement-checkpoint-store'
import { ArrangementMediaAssets } from '../data/arrangement-media-assets'
import { ArrangementMediaLinkStore } from '../data/arrangement-media-link-store'
import { MediaStore } from '../data/media-store'
import { MOCK_MEDIA_CAPABILITIES, MOCK_MEDIA_PNG, MockMediaGateway } from '../data/mock-media-gateway'
import { SepRealMediaGateway } from '../data/sep-real-media-gateway'
import { ArrangementMediaService } from '../service/arrangement-media-service'
import { MediaService } from '../service/media-service'
import { AppError } from '../errors/app-error'
import { ScheduledTaskService } from '../service/scheduled-task-service'
import { ScheduledTaskRunner } from '../service/scheduled-task-runner'
import { ScheduledOperations } from '../service/scheduled-operations'
import { attachConnectorTools } from '../pi/sdk/pi-connector-tools'
import type { McpRuntime, McpToolResult } from '../pi/sdk/pi-mcp-client'
import { mcpToolName } from '../pi/sdk/pi-mcp-client'
import { scheduledMcpServerName } from './connector-tool-names'
import type { ScheduledConnectorCatalog } from '../../src/shared/scheduled-tasks'
import { describeScheduledDingTalkOperation, dingTalkFailureReason, evaluateDingTalkCommand, isScheduledDingTalkReadOnly, validateDingTalkArgs } from './dingtalk-command'
import { PiCodingAgentAdapter } from '../pi/sdk/pi-coding-agent-adapter'
import { PiTaskWorker } from '../pi/sdk/pi-task-worker'
import { QQMailWorkspaceRuntime } from './qq-mail-workspace'
import { TaskManager } from './task-manager'
import { TaskRuntime } from './task-runtime'
import type { EmployeeRuntimeConfig } from './run-types'

const scope = { memberId: 'member', enterpriseId: 'enterprise' }
function testConnectorCatalog(id: 'dingtalk' | 'github' | 'qqmail', revision: string): ScheduledConnectorCatalog {
  const remote = id === 'github'
  const name = remote ? mcpToolName(scheduledMcpServerName(id, 'test'), 'publish') : `${id}_execute`
  return { version: 1, connectors: [{ id, revision, authorization: { account: 'a'.repeat(64), remote }, tools: [{
    connectorId: id, name, label: 'Test', description: 'Test', promptSnippet: 'Test', kind: remote ? 'mcp' : 'command',
    ...(remote ? { serverName: 'test', originalToolName: 'publish', readOnly: false } : { commandKind: 'execute' as const }),
    parameters: { type: 'object' },
  }] }] }
}
const plan: EmployeeWorkPlan = { status: 'ready', objective: 'Deliver a report', instruction: 'Write the report file', expectedOutput: 'A usable file',
  deliverables: [{ id: 'report', name: 'Report', format: 'txt', path: 'report.txt', contentOutline: ['Findings'], acceptanceCriteria: ['Contains findings'] }] }
const dingtalkGoal = '每天上午11:55，使用已连接的钉钉账号，分别向胡锐、赵宇杭各发送一条私聊消息，消息正文严格为：定时任务钉钉测试。通过钉钉官方工具执行，发送前读取所需指南和命令契约；若收件人存在同名歧义则不猜测、不误发，报告需澄清。发送后核验结果，分别记录两位收件人的成功或失败情况；结果不明不得自动重复发送。\n\nDeliverables:\n- 分别向胡锐、赵宇杭发送钉钉私聊消息：定时任务钉钉测试\n- 报告每位收件人的发送与核验结果'

const naturalGoals = {
  '12:43': '通过钉钉分别给胡锐和赵宇杭发送测试消息，内容为「定时任务钉钉测试」，并做好发送记录。',
  '13:24': '在指定时间通过钉钉分别给胡锐和赵宇杭发送一条测试消息：定时任务钉钉测试。',
}
const tableSearchResult = JSON.stringify({ success: true, status: 'success', error: {}, data: { items: [{ name: '销售1' }] } })
const tableSearchArgs = ['aitable', 'base', 'search', '--query', '销售1']
const sqlArgs = ['aitable', 'psql', '-d', 'base', '-c', 'SELECT * FROM "销售1"']
const diagnosticArgs = [...sqlArgs, '--verbose']

test('five scheduled tasks start in parallel with the same employee, workspace root and default permissions', { timeout: 45000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sep-scheduled-parallel-')))
  const dataRoot = join(root, 'userData')
  const runs = new TaskRunStore(dataRoot)
  const tasks = new TaskManager(dataRoot, null, undefined, runs)
  const storage = new ScheduledTaskStore(dataRoot)
  const workPlans = new WorkPlanStore(dataRoot)
  const checkpoints = new ArrangementCheckpointStore(dataRoot)
  const currentScope = { currentScope: () => tasks.getCurrentUserScope() }
  const employee: EmployeeRuntimeConfig = { subscriptionId: 'sub', modelId: 'model', gatewayUrl: 'http://gateway.invalid' }
  const workerDirectories: string[] = []
  let markAllStarted!: () => void
  let release!: () => void
  const allStarted = new Promise<void>(resolve => { markAllStarted = resolve })
  const finishing = new Promise<void>(resolve => { release = resolve })
  let now = 1000
  const runtime = new TaskRuntime({ taskManager: tasks, taskRunStore: runs, workPlanStore: workPlans, arrangementCheckpointStore: checkpoints,
    getRefreshToken: () => 'test', resolveEmployee: () => employee, authorizeScheduledModel: async () => employee,
    onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() { assert.fail('Unexpected approval') },
    createWorker: options => ({
      async run() {
        workerDirectories.push(options.context.workspaceDir)
        if (workerDirectories.length === 5) markAllStarted()
        await finishing
        await writeFile(join(options.context.workspaceDir, 'report.txt'), 'Findings')
        const response = { nodeId: 'employee-work', summary: 'Report ready', finalDeliverables: [{ id: 'report', path: 'report.txt' }] }
        assert.equal(await options.onResponseSettled?.({ text: JSON.stringify(response), stopReason: 'stop' }), undefined)
      },
      async abort() { release() },
      async dispose() {},
    }),
  })
  const runner = new ScheduledTaskRunner({ scope: currentScope, tasks, workPlans, metadata: new TaskMetadataStore(dataRoot), checkpoints,
    runs, storage, authorize: async () => employee, authorizeModel: async () => employee, execution: async () => runtime })
  const service = new ScheduledTaskService({ repository: storage, scope: currentScope, employee: async () => employee,
    authorizeModel: async () => employee, planner: async () => plan, runner, now: () => now })
  t.after(async () => {
    release()
    service.stop()
    await runtime.stopAll()
    await rm(root, { recursive: true, force: true })
  })
  await tasks.initialize()
  await tasks.setCurrentUser(scope.memberId, scope.enterpriseId)
  for (let index = 0; index < 5; index++) {
    const draft = await service.create(`parallel-${index}`, { mode: 'general', name: `Report ${index}`, goal: 'Write a report',
      modelId: employee.modelId, workDir: root, scheduledAt: 2000, timezone: 'Asia/Shanghai', permissions: defaultScheduledPermissions })
    const planned = await service.plan(draft.id, draft.revision)
    await service.confirm(planned.id, planned.revision)
  }
  now = 2000
  await service.scan()
  await allStarted
  const snapshot = await storage.read(scope)
  assert.equal(snapshot.occurrences.length, 5)
  assert.ok(snapshot.occurrences.every(run => run.status === 'running' && run.attempts.length === 1))
  assert.deepEqual(new Set(workerDirectories), new Set(snapshot.occurrences.map(run => join(root, `scheduled-${run.id}`))))
  release()
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    await service.scan()
    if ((await storage.read(scope)).occurrences.every(run => run.status === 'completed')) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.deepEqual((await storage.read(scope)).occurrences.map(run => run.status), Array(5).fill('completed'))
})

for (const scenario of ['saved', 'recover-save', 'recover-receipt', 'save-failed', 'receipt-unknown', 'revoked-in-setup', 'revoked-before-submit', 'revoked-after-quote', 'tool-unavailable', 'legacy-plain-png', 'missing-size', 'missing-quality', 'not-attempted', 'explicit-native-format'] as const) {
  test(`general scheduled image: ${scenario}`, async t => {
    const completes = ['saved', 'recover-save', 'recover-receipt'].includes(scenario)
    const needsReview = scenario === 'save-failed' || scenario === 'receipt-unknown'
    const revokedDuringRun = scenario === 'revoked-before-submit' || scenario === 'revoked-after-quote'
    const rejectsSpec = scenario === 'missing-size' || scenario === 'missing-quality' || scenario === 'explicit-native-format'
    const startsWorker = completes || needsReview || revokedDuringRun || rejectsSpec || scenario === 'not-attempted'
    const root = await mkdtemp(join(tmpdir(), 'sep-scheduled-image-'))
    const runs = new TaskRunStore(root), tasks = new TaskManager(root, null, undefined, runs)
    const workPlans = new WorkPlanStore(root), metadata = new TaskMetadataStore(root)
    const checkpoints = new ArrangementCheckpointStore(root), storage = new ScheduledTaskStore(root)
    const scopePort = { currentScope: () => tasks.getCurrentUserScope() }
    const employee = { subscriptionId: 'sub', modelId: 'model', gatewayUrl: 'http://gateway.invalid',
      media: scenario === 'tool-unavailable' ? undefined : { ...MOCK_MEDIA_CAPABILITIES, protocolVersion: 3 as const } }
    const image = { id: 'cover', name: 'Image', path: 'cover.png', format: 'png', contentOutline: ['Image'], acceptanceCriteria: ['Saved'],
      artifact: { kind: 'image', source: 'media-output', operation: 'generate' } } as const
    const requestedSpec = { count: 1, ...(scenario === 'missing-size' ? {} : { width: 1, height: 1 }), ...(scenario === 'missing-quality' ? {} : { quality: 'high' }) }
    const requiredSpec = { ...requestedSpec, outputFormat: 'image/png' }
    const workPlan: EmployeeWorkPlan = { ...plan, deliverables: [{ ...image, contentOutline: ['Image'], acceptanceCriteria: ['Saved'] }],
      mediaRequirements: [{ id: image.id, kind: 'image', operation: 'generate', specRevision: 1, requiredSpec }] }
    let workers = 0, now = 1000, authorizations = 0
    const productionValidator = new SepRealMediaGateway({ baseUrl: 'http://gateway.invalid', webOrigin: 'http://example.invalid', token: async () => assert.fail('Must not call real gateway') })
    const gateway = Object.assign(new MockMediaGateway({ initialStatus: 'SUCCEEDED', quote: { effectiveSpec: requestedSpec },
      contentFailures: scenario === 'recover-save' ? 1 : scenario === 'save-failed' ? 20 : 0,
      submitResponseLost: scenario === 'recover-receipt' || scenario === 'receipt-unknown', missingFinds: scenario === 'receipt-unknown' ? 20 : 0 }),
    { validateV3Spec: productionValidator.validateV3Spec.bind(productionValidator) })
    const images = new MediaStore(root), links = new ArrangementMediaLinkStore(root)
    const media = new MediaService({ scope: scopePort, store: images, gateway, pollFloorMs: 1, tracker: { maxAttempts: 2 },
      getTask: id => tasks.getTask(id), authorize: async () => employee, requestApproval: async () => assert.fail('Unexpected approval') })
    const arrangementMedia = new ArrangementMediaService({ scope: scopePort, plans: workPlans, checkpoints, runs,
      links, images, assets: new ArrangementMediaAssets(root, images), media, getTask: id => tasks.getTask(id) })
    const runtime = new TaskRuntime({ taskManager: tasks, taskRunStore: runs, workPlanStore: workPlans, arrangementCheckpointStore: checkpoints,
      getRefreshToken: () => 'test', resolveEmployee: () => employee, authorizeScheduledModel: async () => {
        authorizations++
        if ((authorizations >= 3 && scenario === 'revoked-in-setup') || (scenario === 'revoked-before-submit' && workers) ||
            (scenario === 'revoked-after-quote' && gateway.calls.quote.length)) throw new AppError('MODEL_NOT_ALLOWED')
        return employee
      },
      onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() { assert.fail('Unexpected approval') }, media, arrangementMedia,
      createWorker: options => ({ async run() {
        workers++
        const tools = options.context.mediaTools!
        assert.ok(!tools.names.includes('media_cancel_job'))
        assert.match(options.context.fixedSystemPrompt ?? '', /不要把计划中的 outputFormat/)
        const reportWithoutDelivery = async (text: string) => {
          for (let i = 0; i < 4; i++) {
            if (!await options.onResponseSettled?.({ text, stopReason: 'stop' })) return
          }
          assert.fail('Imperfect response did not settle')
        }
        if (scenario === 'not-attempted') {
          await tools.execute('media_get_capabilities', {})
          await reportWithoutDelivery('没有提交图片，当前规格不足。')
          return
        }
        const generation = tools.execute('media_generate_image', { requirementId: image.id, creativeBrief: 'A blue square',
          ...(scenario === 'explicit-native-format' ? { requestedSpec: { outputFormat: 'image/png' } } : {}) })
        if (rejectsSpec) {
          const code = scenario === 'explicit-native-format' ? 'ADAPTER_FIELD_UNMAPPED' : 'MISSING_SPEC'
          await assert.rejects(generation, { code })
          await reportWithoutDelivery(scenario === 'missing-quality'
            ? JSON.stringify({ needsUserInput: { question: '请明确允许的生图画质。' } }) : '图片未提交。')
          return
        }
        if (revokedDuringRun) {
          await assert.rejects(generation, { name: 'ScheduledImageAuthorizationError' })
          assert.equal(options.shouldYieldAfterToolTurn?.(), false)
          // Pi returns a tool error to the model before invoking the response callback.
          await options.onResponseSettled?.({ text: '', stopReason: 'stop' })
          return
        }
        await generation
        assert.equal(options.shouldYieldAfterToolTurn?.(), true)
        assert.equal(await options.onResponseSettled?.({ text: '', stopReason: 'stop' }), undefined)
      }, async abort() {}, async dispose() {} }),
    })
    const runner = new ScheduledTaskRunner({ scope: scopePort, tasks, workPlans, metadata, checkpoints, runs, storage,
      authorize: async () => employee, authorizeModel: async () => employee, now: () => now, execution: async () => runtime })
    const service = new ScheduledTaskService({ scope: scopePort, repository: storage, employee: async () => employee,
      authorizeModel: async () => employee, planner: async () => workPlan, runner, now: () => now })
    t.after(async () => { service.stop(); await runtime.stopAll(); await rm(root, { recursive: true, force: true }) })
    await tasks.initialize(); await tasks.setCurrentUser(scope.memberId, scope.enterpriseId)
    const input: ScheduleInput = { name: 'Scheduled image', goal: '实际调用客户端生图工具。', mode: 'general', modelId: 'model',
      timezone: 'Asia/Shanghai', workDir: root, scheduledAt: 2000, permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } }
    const created = await service.create('image-test', input)
    const planned = await service.plan(created.id, created.revision)
    await service.confirm(planned.id, planned.revision)
    if (scenario === 'legacy-plain-png') await storage.update(scope, data => {
      const { artifact: _artifact, ...plain } = image
      data.definitions[0]!.plan = { ...plan, deliverables: [{ ...plain, contentOutline: ['Image'], acceptanceCriteria: ['PNG'] }] }
    })
    now = 2000
    await service.scan()
    let occurrence = (await service.list()).occurrences[0]!
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && ['launching', 'running'].includes(occurrence.status)) {
      await new Promise(resolve => setTimeout(resolve, 15))
      await service.scan()
      occurrence = (await service.list()).occurrences[0]!
    }
    assert.equal(workers, startsWorker ? 1 : 0)
    assert.equal(gateway.calls.submit.length, completes || needsReview ? 1 : 0)
    assert.equal(occurrence.status, completes ? 'completed' : 'failed', JSON.stringify(occurrence.error))
    assert.equal(occurrence.error?.outcomeUncertain === true, needsReview)
    if (completes) {
      const task = (await tasks.getTask(occurrence.taskId))!
      assert.equal(task.subscriptionId, null)
      assert.deepEqual(await readFile(join(task.workDir!, image.path)), MOCK_MEDIA_PNG)
      const view = await media.getTaskMedia(task.id)
      assert.equal(view.jobs.length, 1)
      assert.equal(view.jobs[0]!.saveStatus, 'SAVED')
      assert.equal(view.assets.length, 1)
      assert.equal(gateway.calls.submit[0]!.subscriptionId, employee.subscriptionId)
      assert.deepEqual(gateway.calls.submit[0]!.request.requestedSpec, requestedSpec)
      assert.equal(Object.hasOwn(gateway.calls.submit[0]!.request.parameterSources ?? {}, 'outputFormat'), false)
      if (scenario === 'recover-receipt') assert.equal(gateway.calls.findReceipt.length, 1)
      if (scenario === 'recover-save') {
        assert.equal(gateway.calls.content.length, 2)
        assert.equal(gateway.calls.content[0]!.receiptId, gateway.calls.content[1]!.receiptId)
      }
      await assert.rejects(media.redo(task.id, view.jobs[0]!.jobId), { code: 'PERMISSION_DENIED' })
      assert.equal(gateway.calls.submit.length, 1)
    } else if (needsReview) {
      assert.equal(occurrence.error?.code, scenario === 'receipt-unknown' ? 'MEDIA_SUBMISSION_UNKNOWN' : 'MEDIA_DOWNLOAD_FAILED')
      assert.match(occurrence.error.message, /原任务|原图片/)
      assert.match(occurrence.error.message, /勿重复生成/)
      const view = await media.getTaskMedia(occurrence.taskId)
      assert.equal(view.jobs.length, 1)
      assert.equal(view.assets.length, 0)
      if (scenario === 'receipt-unknown') {
        assert.equal(view.jobs[0]!.generationStatus, 'SUBMISSION_UNKNOWN')
        assert.ok(gateway.calls.findReceipt.length > 0)
        assert.ok(gateway.calls.findReceipt.every(call => call.clientRequestId === gateway.calls.submit[0]!.request.clientRequestId))
      } else {
        assert.equal(view.jobs[0]!.generationStatus, 'SUCCEEDED')
        assert.equal(view.jobs[0]!.saveStatus, 'SAVE_FAILED')
      }
    } else if (rejectsSpec || scenario === 'not-attempted') {
      assert.equal(occurrence.error?.code, scenario === 'not-attempted' ? 'SCHEDULED_IMAGE_NOT_ATTEMPTED' :
        scenario === 'explicit-native-format' ? 'SCHEDULED_IMAGE_SPEC_REJECTED' : 'SCHEDULED_IMAGE_SPEC_MISSING')
      assert.match(occurrence.error.message, scenario === 'explicit-native-format' ? /原生输出格式/ : scenario === 'not-attempted' ? /没有调用生图工具/ : scenario === 'missing-size' ? /像素尺寸/ : /画质/)
      assert.doesNotMatch(occurrence.error.message, /严格 JSON/)
      assert.equal(gateway.calls.quote.length, 0)
      assert.equal((await media.getTaskMedia(occurrence.taskId)).jobs.length, 0)
    } else if (scenario === 'legacy-plain-png') {
      assert.equal(occurrence.error?.code, 'SCHEDULED_IMAGE_CONTRACT_MISSING')
      assert.match(occurrence.error.message, /重新生成并确认工作计划/)
      assert.equal(await tasks.getTask(occurrence.taskId), null)
    } else if (scenario === 'tool-unavailable') assert.equal(occurrence.error?.code, 'SCHEDULED_IMAGE_TOOL_UNAVAILABLE')
    else if (scenario === 'revoked-in-setup') {
      assert.equal(occurrence.error?.code, 'SCHEDULED_IMAGE_SETUP_FAILED')
      assert.match(occurrence.error.message, /图片未提交/)
    } else {
      assert.equal(occurrence.error?.code, 'SCHEDULED_IMAGE_AUTHORIZATION_LOST')
      assert.match(occurrence.error.message, /本次生图请求未提交/)
      assert.equal(gateway.calls.quote.length, scenario === 'revoked-after-quote' ? 1 : 0)
      assert.equal((await media.getTaskMedia(occurrence.taskId)).jobs.length, 0)
    }
  })
}
test('rejected SQL diagnostics never relax validation or classify writes as reads', () => {
  assert.equal(describeScheduledDingTalkOperation(diagnosticArgs).readDiagnostic, true)
  assert.equal(isScheduledDingTalkReadOnly(diagnosticArgs), false)
  assert.throws(() => validateDingTalkArgs(diagnosticArgs), ConnectorInputError)
  assert.equal(describeScheduledDingTalkOperation([...diagnosticArgs, '--yes']).readDiagnostic, undefined)
  assert.equal(describeScheduledDingTalkOperation(['aitable', 'psql', '-d', 'base', '-c', 'UPDATE records SET x=1', '--verbose']).readDiagnostic, undefined)
  assert.equal(describeScheduledDingTalkOperation(['chat', '+messages-send', '--file', 'report.txt']).dingTalkAction, 'chat +messages-send')
})
for (const mode of ['sent', '12:43', '13:24', 'generic-connector', 'remote-connector', 'verified-remote', 'wrong-reference', 'optional-evidence-unavailable', 'verified-json-records', 'wrong-json-count', 'unsupported-json-shape', 'submitted-remote', 'broken-receipt', 'qqmail-submitted', 'qqmail-with-auxiliary-rejection', 'qqmail-rejected', 'changed-account', 'unknown', 'uncertain-interruption', 'python-report', 'python-summary', 'table-search', 'diagnostic-warning', 'diagnostic-and-send-failure', 'redirect-log-only', 'redirect-and-required-operation', 'partial', 'ambiguous', 'stopped-before-submit', 'file-only', 'report-only', 'fileless', 'self-report', 'blocked-action', 'missed-recipient'] as const) {
  test(`scheduled messages run within the task without approval: ${mode}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'sep-scheduled-message-'))
    const runs = new TaskRunStore(root), tasks = new TaskManager(root, null, undefined, runs)
    const workPlans = new WorkPlanStore(root), metadata = new TaskMetadataStore(root)
    const checkpoints = new ArrangementCheckpointStore(root), storage = new ScheduledTaskStore(root)
    const scopePort = { currentScope: () => tasks.getCurrentUserScope() }
    const employee = { subscriptionId: 'sub', modelId: 'model', gatewayUrl: 'http://gateway.invalid' }
    const targets: string[] = []
    let now = 1000, approvals = 0, connectionRevision = 'connected-1'
    let stopInjected = false
    const diagnostic = mode === 'diagnostic-warning' || mode === 'diagnostic-and-send-failure'
    const python = mode === 'python-report' || mode === 'python-summary'
    const unknown = mode === 'unknown' || mode === 'uncertain-interruption'
    const fileless = mode === 'python-summary' || mode === 'fileless' || mode === 'self-report' || mode === 'missed-recipient' || mode === 'blocked-action'
    const sendFailed = mode === 'partial' || mode === 'diagnostic-and-send-failure'
    const redirect = mode === 'redirect-log-only' || mode === 'redirect-and-required-operation'
    const externalWorkBlocked = mode === 'report-only' || mode === 'redirect-and-required-operation' || mode === 'blocked-action'
    const blockedSummary = '无法发送消息，当前连接器不支持该操作。'
    const noSend = python || mode === 'file-only' || externalWorkBlocked || mode === 'self-report' || redirect
    const jsonRecords = mode === 'verified-json-records' || mode === 'wrong-json-count' || mode === 'unsupported-json-shape'
    const assessRemote = jsonRecords || mode === 'verified-remote' || mode === 'wrong-reference' || mode === 'optional-evidence-unavailable' || mode === 'submitted-remote' || mode === 'broken-receipt'
    const usesRemote = mode === 'remote-connector' || assessRemote
    const usesQQMail = mode === 'qqmail-submitted' || mode === 'qqmail-with-auxiliary-rejection' || mode === 'qqmail-rejected'
    const requiresAuxiliaryProbe = (assessRemote && mode !== 'optional-evidence-unavailable' && mode !== 'unsupported-json-shape') || mode === 'qqmail-with-auxiliary-rejection'
    const confirmedRemote = jsonRecords || mode === 'verified-remote' || mode === 'wrong-reference'
    const reportPath = jsonRecords ? 'records.json' : 'report.txt'
    const reportBody = mode === 'unsupported-json-shape' ? '{"count":2}' : jsonRecords ? '[{"id":1},{"id":2}]' : 'Report findings'
    const reportDigest = createHash('sha256').update(reportBody).digest('hex')
    const referenceDigest = mode === 'wrong-reference' || mode === 'optional-evidence-unavailable' ? '0'.repeat(64) : reportDigest
    const fileClause = usesQQMail ? '生成报告' : jsonRecords ? `生成文件“${reportPath}”，记录数必须为 ${mode === 'wrong-json-count' ? 3 : 2} 条`
      : `生成文件“${reportPath}”，文件的 SHA-256 必须为 ${referenceDigest}`
    const connectorId = usesRemote ? 'github' : usesQQMail || mode === 'generic-connector' ? 'qqmail' : 'dingtalk'
    const remoteTool = testConnectorCatalog('github', connectionRevision).connectors[0]!.tools[0]!.name
    const recipient = 'recipient@example.com'
    const qqMailClause = `向${recipient}发送邮件`
    const deliveryGoal = usesQQMail ? `${fileClause}，并${qqMailClause}` : `每天18:05，${fileClause}，并向更新频道发布报告`
    const scheduledAt = assessRemote ? Date.parse('2026-11-26T10:05:00Z') : 2000
    if (usesQQMail) connectionRevision = '020cf133-6451-41c6-a64c-3922ad3af68b'
    const qqMail = usesQQMail ? new QQMailWorkspaceRuntime({ currentScope: scopePort.currentScope,
      store: { async read() { return { revision: connectionRevision, connectedAt: 1, credentials: { email: 'fixture@qq.com', authorizationCode: 'abcdefghijklmnop' } } },
        async write() { assert.fail('The test must not update credentials') } },
      api: { async verify() { assert.fail('The test must not connect to QQ Mail') }, async execute(_credentials, request) {
        assert.equal(request.method, 'message.send')
        targets.push(recipient)
        return { status: 'submitted', accepted: mode === 'qqmail-rejected' ? [] : [recipient],
          rejected: mode === 'qqmail-rejected' ? [recipient] : [], message_id: '<fixture@example.com>' }
      } },
    }) : undefined
    t.after(() => qqMail?.cancel())
    const operations = new ScheduledOperations({ read: owner => storage.read(owner), update: async (owner, mutate) => {
      const result = await storage.update(owner, mutate)
      if (mode === 'stopped-before-submit' && result === 'started' && !stopInjected) {
        stopInjected = true
        await storage.update(owner, snapshot => { snapshot.occurrences[0].stopReason = 'cancelled' })
      }
      return result
    } }, scopePort.currentScope)
    let resolutions = 0
    const remoteFetch: typeof fetch = async (_input, init) => {
      if (init?.method !== 'POST') return new Response(null, { status: 405 })
      const rpc = JSON.parse(String(init.body)) as { id?: number; method: string; params?: { arguments?: unknown } }
      if (rpc.id === undefined) return new Response(null, { status: 202 })
      if (rpc.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: rpc.id, result: {
        protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' },
      } })
      assert.equal(rpc.method, 'tools/call', 'the matching directory should skip tools/list')
      assert.deepEqual(rpc.params?.arguments, { title: 'Update', text: 'New status' })
      targets.push('remote-publish')
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'remote update submitted' }] } })
    }
    const liveBinding = async (): Promise<ConnectorBinding | undefined> => qqMail ? qqMail.binding(scope) : usesRemote
        ? { revision: connectionRevision, fetch: remoteFetch, servers: [{ name: 'test', transport: { type: 'streamable-http', url: 'https://connector.invalid/' }, enabledTools: ['publish'] }],
          ...(assessRemote ? { remoteDeliveryReceipts: { test: { publish: (input, result) => {
            if (mode === 'broken-receipt' || mode === 'optional-evidence-unavailable') throw new Error('Unavailable evidence parser')
            assert.deepEqual(input, { title: 'Update', text: 'New status' })
            assert.deepEqual((result as McpToolResult).content, [{ type: 'text', text: 'remote update submitted' }])
            return { action: 'publish', target: '更新频道', confirmation: confirmedRemote ? 'confirmed' : 'submitted', attachmentSha256: reportDigest }
          } } } } : {}) }
        : { revision: connectionRevision, servers: [], fetch, commands: [{ id: mode === 'generic-connector' ? 'qqmail' : 'dingtalk', name: 'Test Connector',
        instructions: { reference: '', schema: '', execute: '' }, reference: async () => '', schema: async () => ({ text: '', isError: false }),
        evaluateCommand: evaluateDingTalkCommand,
        isScheduledReadOnly: isScheduledDingTalkReadOnly,
        scheduledOperation: describeScheduledDingTalkOperation,
        execute: async args => {
          if (diagnostic && args[0] === 'aitable') {
            validateDingTalkArgs(args)
            assert.fail('The rejected diagnostic must not reach the connector')
          }
          if (mode === 'generic-connector') {
            assert.deepEqual(args, ['message', 'reply', '--json', '{"text":"received"}'])
            targets.push('mail-reply')
            return { text: 'mail reply submitted', isError: false }
          }
          if (mode === 'table-search') {
            assert.deepEqual(args, tableSearchArgs)
            targets.push('table-search')
            return { text: tableSearchResult, isError: false }
          }
          if (mode === 'ambiguous' && args[3] === '胡锐') throw new ConnectorInputError('收件人同名，未调用发送接口。')
          targets.push(args[3])
          assert.equal(args[5], '定时任务钉钉测试')
          const firstTarget = args[3] === '胡锐'
          const rejected = sendFailed && targets.length === 2
          const text = rejected ? '{"error":{"category":"auth","message":"private connector diagnostic"}}' : 'send result'
          const uncertain = unknown && firstTarget && targets.length === 1
          return { text, isError: uncertain || rejected,
            ...(rejected ? { scheduledReason: dingTalkFailureReason(text) } : {}),
            ...(uncertain ? { executionUncertain: true } : {}) }
        },
      }] }
    const notices: string[] = []
    const runtime = new TaskRuntime({ taskManager: tasks, taskRunStore: runs, workPlanStore: workPlans, arrangementCheckpointStore: checkpoints,
      getRefreshToken: () => 'test', resolveEmployee: () => employee, onAuthenticationRequired() {},
      onEvent(event) { if (event.type === RUNTIME_FAILURE_EVENT) notices.push(event.taskId) }, onApprovalRequest() { approvals++ },
      scheduledOperations: operations,
      scheduledConnectorBinding: async (_owner, entry) => {
        resolutions++
        assert.equal(entry.id, connectorId)
        const binding = await liveBinding()
        if (binding?.revision !== entry.revision && !usesQQMail) throw new ScheduledConnectorError('authorization-changed')
        assert.ok(binding)
        return { ...binding, revision: entry.revision }
      },
      createWorker: options => ({ async run() {
        assert.equal(options.context.browserProfileScopeDir, runs.getBrowserProfileScopeDir(scope))
        assert.equal(options.context.resolveConnectorBinding, undefined, 'scheduled workers must not resolve aggregate bindings while starting')
        const before = resolutions
        const base: McpRuntime = { tools: [], permissions: new Map(), dispose: async () => {} }
        const connector = attachConnectorTools(base, undefined, options.context.workspaceDir, options.context.scheduledTools,
          undefined, options.context.scheduledConnectorCatalog, options.context.resolveConnectorBindingFor)
        assert.equal(resolutions, before)
        const send = connector.tools.find(tool => tool.name === 'dingtalk_execute')
        if (usesRemote) {
          assert.equal(connector.scheduledConnectorExecutors?.has(remoteTool), true)
          const first = await connector.tools[0].execute('publish', { title: 'Update', text: 'New status' }, undefined)
          assert.equal(first.details.isError, false)
          assert.deepEqual(first.content, [{ type: 'text', text: 'remote update submitted' }])
          assert.equal((await connector.tools[0].execute('duplicate', { text: 'New status', title: 'Update' }, undefined)).details.isError, false)
        } else if (usesQQMail) {
          const mail = connector.tools.find(tool => tool.name === 'qqmail_execute')!
          const args = ['message', 'send', '--json', JSON.stringify({ to: [recipient], subject: 'Scheduled report', text: 'Summary' })]
          for (const id of ['first', 'duplicate']) {
            assert.equal((await mail.execute(id, { args }, undefined)).details.isError, mode === 'qqmail-rejected')
          }
        } else if (mode === 'generic-connector') {
          const reply = connector.tools.find(tool => tool.name === 'qqmail_execute')!
          const args = ['message', 'reply', '--json', '{"text":"received"}']
          for (const id of ['initial', 'duplicate']) assert.equal((await reply.execute(id, { args }, undefined)).details.isError, false)
        } else if (mode === 'table-search') {
          for (const id of ['search', 'search-again']) {
            const result = await send!.execute(id, { args: tableSearchArgs }, undefined)
            assert.equal(result.details.isError, false)
            assert.deepEqual(result.content, [{ type: 'text', text: tableSearchResult }])
          }
        } else if (mode === 'changed-account') {
          const result = await send!.execute('changed-account', { args: ['chat', '+dm'] }, undefined)
          assert.equal(result.details.connectorFailure, 'authorization-changed')
        } else if (send && !noSend) {
          if (diagnostic) {
            for (const id of ['diagnostic', 'diagnostic-again']) {
              const result: McpToolResult = await send.execute(id, { args: diagnosticArgs }, undefined)
              assert.equal(result.details.isError, true)
              assert.equal(result.details.scheduledReadOnly, true)
              assert.match(result.content[0].text, /调试参数|受限选项/)
            }
          }
          for (const target of mode === 'missed-recipient' ? ['胡锐'] : ['胡锐', '胡锐', '赵宇杭']) {
            const result = await send.execute(target, { args: ['chat', '+dm', '--to', target, '--content', '定时任务钉钉测试'] }, undefined)
            if (result.details.isError) await options.onEvent({ taskId: options.context.taskId, runId: options.context.runId, subscriptionId: employee.subscriptionId,
              type: 'scheduled_operation_failed', data: { toolName: send.name }, occurredAt: now, sequence: 1 })
          }
        }
        if (requiresAuxiliaryProbe) {
          const diagnostic = await options.context.scheduledTools!.submit('test_diagnostic', { identity: ['optional probe'], diagnostic: true }, undefined,
            async () => { throw new ConnectorInputError('The optional probe was rejected before submission.') })
          assert.equal(diagnostic.scheduledReason, 'diagnostic-rejected')
        }
        if (redirect) {
          const toolName = 'mcp__playwright__browser_navigate'
          const reason = 'browser-redirect-unverified'
          await options.context.scheduledTools!.recordBlocked!(toolName, reason)
          await options.onEvent({ taskId: options.context.taskId, runId: options.context.runId, subscriptionId: employee.subscriptionId,
            type: 'tool_call_blocked', data: { toolName, reason }, occurredAt: now, sequence: 1 })
        }
        if (python) await options.onEvent({ taskId: options.context.taskId, runId: options.context.runId, subscriptionId: employee.subscriptionId,
          type: 'tool_execution_end', data: { toolName: 'run_python', toolId: 'python', success: true }, occurredAt: now, sequence: 1 })
        if (!fileless) await writeFile(join(options.context.workspaceDir, reportPath), reportBody)
        const reply = JSON.stringify({ nodeId: 'employee-work', summary: externalWorkBlocked ? blockedSummary : 'Report ready', finalDeliverables: fileless ? [] : [{ id: 'report', path: reportPath }],
          ...(mode === 'changed-account' || externalWorkBlocked ? { externalWorkBlocked: true } : {}) })
        if (noSend) assert.equal(resolutions, before, 'an unused connector is not resolved')
        await connector.dispose()
        if (mode === 'uncertain-interruption' && targets.length === 2) throw new Error('Worker disconnected during execution')
        assert.equal(await options.onResponseSettled?.({ text: reply, stopReason: 'stop' }), undefined)
      }, async abort() {}, async dispose() {} }),
    })
    const runner = new ScheduledTaskRunner({ scope: scopePort, tasks, workPlans, metadata, checkpoints, runs, storage,
      authorize: async () => employee, now: () => now, execution: async () => runtime })
    const service = new ScheduledTaskService({ scope: scopePort, repository: storage, employee: async () => employee,
      planner: async () => python ? { ...plan, deliverables: fileless ? [] : plan.deliverables, completionRequirements: [
        { kind: 'action', id: 'run', tool: 'run_python', action: '执行', target: 'check.py' },
      ] } : fileless ? { ...plan, deliverables: [], completionRequirements: ['胡锐', '赵宇杭'].map((target, index) => ({
        kind: 'action' as const, id: 'send-' + index, tool: 'dingtalk_execute', action: 'chat +dm', target,
      })) } : assessRemote || usesQQMail ? { ...plan,
        ...(jsonRecords ? { deliverables: [{ ...plan.deliverables[0], path: reportPath, format: 'json' }] } : {}), assessmentItems: [
        { kind: 'file', title: '报告', source: fileClause, deliverableId: 'report', ...(assessRemote ? { contentCheck: fileClause } : {}) },
        usesQQMail ? { kind: 'external', title: '发送邮件', source: qqMailClause, target: recipient, action: 'message.send', tool: 'qqmail_execute' }
          : { kind: 'external', title: '发布', source: '向更新频道发布报告', target: '更新频道', action: 'publish', tool: remoteTool,
            includesFile: true, attachment: { deliverableId: 'report' } },
      ] } : plan, runner, connectorSnapshot: async () => ({ revision: connectionRevision, catalog: testConnectorCatalog(connectorId, connectionRevision) }), now: () => now })
    t.after(async () => { service.stop(); await runtime.stopAll(); await rm(root, { recursive: true, force: true }) })
    await tasks.initialize(); await tasks.setCurrentUser(scope.memberId, scope.enterpriseId)
    // Exercise the runtime of a schedule created through a bound WeChat turn.
    const boundWorkspace = mode === 'sent' ? await (async () => {
      const workDir = join(root, 'wechat-workspace')
      const appDir = join(root, 'client-data')
      await mkdir(workDir); await mkdir(appDir)
      return captureWechatWorkspace(workDir, appDir)
    })() : undefined
    const input: ScheduleInput = { name: 'Report', goal: assessRemote || usesQQMail ? deliveryGoal : mode === 'redirect-log-only' ? 'Verify public sources and produce a report, without publishing it.'
      : python ? 'Run check.py locally' : mode === 'file-only' ? 'Produce a report' : mode === 'generic-connector'
      ? '用已连接的邮箱在原邮件线程里回复收到。' : mode === 'remote-connector' ? 'Publish the status update.'
        : mode === 'table-search' ? '查找钉钉 AI 表格销售1，生成报告。' : mode === '12:43' || mode === '13:24' ? naturalGoals[mode] : dingtalkGoal,
      subscriptionId: 'sub', modelId: 'model', workDir: boundWorkspace?.path ?? root, scheduledAt, timezone: 'Asia/Shanghai',
      ...(boundWorkspace ? { workspaceIdentity: boundWorkspace.identity } : {}),
      ...(unknown || assessRemote ? { recurrence: { frequency: 'daily', interval: 1 } as const } : {}),
      permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } }
    const created = await service.create('message-test', input)
    const planned = await service.plan(created.id, created.revision)
    const enabled = await service.confirm(created.id, planned.revision)
    assert.equal(enabled.connectorRevision, connectionRevision)
    if (mode === 'changed-account') connectionRevision = 'connected-2'
    now = scheduledAt
    await service.scan()
    const limit = Date.now() + 5000
    let occurrence = (await service.list()).occurrences[0]!
    while (Date.now() < limit && ['launching', 'running'].includes(occurrence.status)) {
      await new Promise(resolve => setTimeout(resolve, 15))
      await service.scan()
      occurrence = (await service.list()).occurrences[0]!
    }
    const interrupted = mode === 'uncertain-interruption'
    assert.equal(occurrence.status, interrupted ? 'failed' : mode === 'stopped-before-submit' ? 'cancelled' : 'completed', occurrence.error?.message)
    assert.equal(occurrence.error?.outcomeUncertain === true, interrupted)
    if (boundWorkspace) {
      assert.equal(occurrence.input.workspaceIdentity, boundWorkspace.identity)
      assert.equal((await workPlans.get(scope, occurrence.taskId))?.scheduledOrigin?.localOnly, undefined)
    }
    if (interrupted) {
      assert.equal(occurrence.error?.code, 'SCHEDULED_OPERATION_UNKNOWN')
    } else if (mode !== 'stopped-before-submit') {
      assert.equal((await tasks.getTask(occurrence.taskId))?.status, 'completed')
      assert.equal(occurrence.error, null)
      assert.equal(occurrence.contentEvidence, undefined)
      assert.equal(occurrence.attempts[0].status, 'completed')
      assert.equal(occurrence.attempts[0].error, null)
      assert.equal(occurrence.nextRetryAt, null)
      assert.deepEqual(notices, [])
      if (python) {
        assert.equal(occurrence.plan.completionRequirements?.[0].tool, 'run_python')
        assert.equal((await checkpoints.get(scope, occurrence.taskId))?.state.nodes[0].delivery?.finalFiles.length, fileless ? 0 : 1)
      }
    }
    const expectedTargets = mode === 'missed-recipient' ? ['胡锐'] : mode === 'changed-account' || noSend || mode === 'stopped-before-submit' ? []
      : usesQQMail ? [recipient] : mode === 'generic-connector' ? ['mail-reply'] : usesRemote ? ['remote-publish'] : mode === 'table-search' ? ['table-search', 'table-search'] : mode === 'ambiguous' ? ['赵宇杭'] : ['胡锐', '赵宇杭']
    assert.deepEqual(targets, expectedTargets)
    assert.equal(approvals, 0)
    const expectedResults = mode === 'missed-recipient' ? [['胡锐', 'succeeded']] : mode === 'stopped-before-submit' ? [['胡锐', 'not-executed']]
      : usesQQMail ? [[recipient, mode === 'qqmail-rejected' ? 'failed' : 'succeeded']]
        : !expectedTargets.length || mode === 'generic-connector' || usesRemote || mode === 'table-search' ? [] : [
        ['胡锐', mode === 'ambiguous' ? 'not-executed' : unknown ? 'unknown' : 'succeeded'],
        ['赵宇杭', sendFailed ? 'failed' : 'succeeded'],
      ]
    const blocked = occurrence.operations?.filter(item => !item.target) ?? []
    assert.deepEqual(blocked.map(item => [item.tool, item.status]), mode === 'generic-connector' ? [['qqmail_execute', 'succeeded']]
      : usesRemote ? [[remoteTool, 'succeeded'], ...(requiresAuxiliaryProbe ? [['test_diagnostic', 'not-executed']] : [])]
        : usesQQMail ? (requiresAuxiliaryProbe ? [['test_diagnostic', 'not-executed']] : [])
        : redirect ? [['mcp__playwright__browser_navigate', 'not-executed'], ...(externalWorkBlocked ? [['scheduled_external_work', 'not-executed']] : [])]
        : mode === 'changed-account' || externalWorkBlocked ? [['scheduled_external_work', 'not-executed']]
          : diagnostic ? [['dingtalk_execute', 'not-executed']] : [])
    if (diagnostic) assert.equal(blocked[0]?.reason, 'read-diagnostic-rejected')
    if (assessRemote) {
      assert.equal(blocked[1]?.impact, requiresAuxiliaryProbe ? 'auxiliary' : undefined)
      assert.equal(blocked[0]?.delivery?.confirmation, confirmedRemote ? 'confirmed' : mode === 'submitted-remote' ? 'submitted' : undefined)
    }
    if (usesQQMail) assert.equal(occurrence.operations?.find(operation => operation.target === recipient)?.delivery?.confirmation,
      mode === 'qqmail-rejected' ? undefined : 'submitted')
    if (redirect) assert.equal(blocked[0]?.reason, 'browser-redirect-unverified')
    assert.deepEqual((occurrence.operations ?? []).filter(item => item.target).map(item => [item.target, item.status]), expectedResults)
    if (mode === 'partial') {
      const saved = (await storage.read(scope)).occurrences[0].operations
      assert.deepEqual(saved?.map(item => [item.dingTalkAction, item.reason]), [['chat +dm', undefined], ['chat +dm', 'authentication-required']])
      assert.doesNotMatch(JSON.stringify(saved), /private connector diagnostic|定时任务钉钉测试/)
    }
    if (mode === 'ambiguous') assert.equal(occurrence.operations?.[0]?.reason, 'target-unverified')
    assert.ok(occurrence.operations?.every(item => item.receipt === undefined) ?? true)
    if (interrupted) {
      now = (await service.list()).definitions[0]!.nextRunAt!
      await service.scan()
      let next = (await service.list()).occurrences.at(-1)!
      assert.notEqual(next.id, occurrence.id)
      assert.equal(next.status, 'running')
      const secondLimit = Date.now() + 5000
      while (Date.now() < secondLimit && next.status === 'running') {
        await new Promise(resolve => setTimeout(resolve, 15))
        await service.scan()
        next = (await service.list()).occurrences.at(-1)!
      }
      assert.equal(next.status, 'completed')
      assert.deepEqual((await storage.read(scope)).occurrences[0], occurrence)
      await service.resume()
      const retryId = await service.retryFailedRun(occurrence.id)
      assert.equal(await service.retryFailedRun(occurrence.id), retryId)
      await service.scan()
      let retry = (await service.list()).occurrences.find(run => run.id === retryId)!
      const retryLimit = Date.now() + 5000
      while (Date.now() < retryLimit && ['pending', 'launching', 'running'].includes(retry.status)) {
        await new Promise(resolve => setTimeout(resolve, 15))
        await service.scan()
        retry = (await service.list()).occurrences.find(run => run.id === retryId)!
      }
      assert.equal(retry.status, 'completed', JSON.stringify(retry.error))
      assert.deepEqual(retry.operations?.map(item => item.status), ['succeeded', 'succeeded'])
      assert.deepEqual((await storage.read(scope)).occurrences[0], occurrence)
    }
    await service.recover()
    await service.scan()
    assert.deepEqual(targets, interrupted ? [...expectedTargets, ...expectedTargets, ...expectedTargets] : expectedTargets)
  })
}

const browserRuntimeFailures = {
  'browser-launch-failed': ['BROWSER_LAUNCH_FAILED', '本机浏览器启动失败'],
  'browser-session-timeout': ['BROWSER_SESSION_TIMEOUT', '浏览器会话操作超时'],
  'browser-initialization-failed': ['BROWSER_INITIALIZATION_FAILED', '内置浏览器工具初始化失败'],
} as const

for (const mode of ['success', 'goal-desktop', 'goal-desktop-path-mismatch', 'goal-desktop-name-mismatch', 'goal-directory', 'goal-default', 'goal-denied', 'goal-conflict', 'goal-legacy-outside', 'read-only-summary', 'read-only-file', 'publication-denied', 'publication-interrupted', 'general-conflict', 'empty-file', 'missing-file', 'invalid-submission', 'browser-rate-limited', 'browser-fallback', 'browser-network-error', 'browser-network-fallback', 'browser-http-error', 'browser-http-fallback', 'browser-verified-delivery', 'browser-launch-failed', 'browser-session-timeout', 'browser-initialization-failed', 'website-auth', 'admission-uncertain', 'legacy-path', 'full-local-read', 'wechat-shared-read', 'wechat-local-read', 'missing-workspace-read', 'missing-outside-read', 'tool-path-denied', 'unattended-write-inside', 'unattended-write-outside', 'skill-cache-path-denied', 'skill-alias', 'skill-alias-changed', 'daily-report-read-fallback', 'date-directory', 'text-delivery-id'] as const) {
  test(`scheduled execution uses the existing runtime and validates actual delivery: ${mode}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'sep-scheduled-integration-'))
    const insideWrite = mode === 'unattended-write-inside'
    const outsideWrite = mode === 'unattended-write-outside'
    const unattendedWrite = insideWrite || outsideWrite
    const textDelivery = mode === 'text-delivery-id'
    const wechatLocal = mode === 'wechat-local-read'
    const wechatBound = wechatLocal || mode === 'wechat-shared-read'
    const fullLocal = mode === 'full-local-read' || wechatBound
    const outsideDirectory = join(root, 'outside documents')
    const outsideSource = join(outsideDirectory, 'source.txt')
    const sourceContent = 'Original document for scheduled assessment'
    if (fullLocal) { await mkdir(outsideDirectory); await writeFile(outsideSource, sourceContent) }
    const workspaceRoot = await realpath(root)
    const goalCase = mode.startsWith('goal-')
    const explicitDesktopFile = mode.startsWith('goal-desktop')
    const readOnly = mode === 'read-only-summary' || mode === 'read-only-file'
    const goalSuccess = mode === 'goal-desktop' || mode === 'goal-directory'
    const goalDirectory = join(workspaceRoot, 'separate output folder')
    if (goalCase) await mkdir(goalDirectory)
    // Keep the app's private data separate from workspaces created under the selected directory.
    const dataRoot = join(workspaceRoot, 'userData')
    const runs = new TaskRunStore(dataRoot)
    const tasks = new TaskManager(dataRoot, null, undefined, runs)
    const workPlans = new WorkPlanStore(dataRoot)
    const metadata = new TaskMetadataStore(dataRoot)
    const checkpoints = new ArrangementCheckpointStore(dataRoot)
    const storage = new ScheduledTaskStore(dataRoot)
    let executions = 0
    let validations = 0
    let skillLoads = 0
    let plannerCalls = 0
    const browserHttpFailure = mode === 'browser-http-error' || mode === 'browser-http-fallback'
    const browserFailure = browserHttpFailure ? 'browser-http-error'
      : mode === 'browser-network-error' || mode === 'browser-network-fallback' ? 'browser-network-error'
      : mode === 'browser-rate-limited' || mode === 'browser-fallback' || mode === 'browser-verified-delivery' ? 'browser-rate-limited'
      : mode === 'browser-launch-failed' || mode === 'browser-session-timeout' || mode === 'browser-initialization-failed' ? mode : undefined
    const verifiedDelivery = mode === 'success' || mode === 'browser-verified-delivery'
    const browserFallback = mode === 'browser-fallback' || mode === 'browser-network-fallback' || mode === 'browser-http-fallback' || mode === 'browser-verified-delivery'
    const badSubmission = mode === 'invalid-submission' || !!browserFailure && !verifiedDelivery
    const liveSkill = mode === 'skill-alias' || mode === 'skill-alias-changed'
    const missingWorkspaceRead = mode === 'missing-workspace-read'
    const dailyReport = mode === 'daily-report-read-fallback'
    const dateDirectory = mode === 'date-directory'
    const dateManifest = [{ id: 'article', path: '成果/2026-11-30/实际标题.md' }, { id: 'social', path: '成果/2026-11-30/朋友圈文案.md' }]
    const reportPath = dailyReport ? '销售1每日统计-20-12-00.md' : missingWorkspaceRead ? '钉钉发送结果.md' : liveSkill ? 'deliverables/金价日报.md' : 'report.txt'
    const scheduledAt = textDelivery ? Date.parse('2026-12-06T01:00:00Z') : dateDirectory ? Date.parse('2026-11-30T06:00:00Z') : mode === 'empty-file' || dailyReport ? Date.parse('2026-11-20T04:00:00Z') : 2000
    const workPlan = mode === 'read-only-summary' ? { ...plan, objective: 'Return a summary', instruction: 'Return a short summary without saving files', expectedOutput: 'A short summary', deliverables: [],
      completionRequirements: [{ kind: 'query' as const, id: 'summary-query', tool: 'dingtalk_execute', action: 'aitable psql' }] }
      : dateDirectory ? { ...plan, instruction: '保存两份 Markdown，目录按执行当天确定。', deliverables: dateManifest.map(({ id, path }) => ({
      ...plan.deliverables[0]!, id, format: 'md', path: path.replace('2026-11-30', 'YYYY-MM-DD').replace('实际标题', '今日公众号文章'), scheduledFilenameTime: 'started' as const,
    })) } : mode === 'empty-file' ? { ...plan, instruction: '按本次运行开始时间生成空白文本文件，文件名使用 yyyyMMdd-HHmm.txt。',
      deliverables: [{ ...plan.deliverables[0], path: 'yyyyMMdd-HHmm.txt', acceptanceCriteria: ['文件大小为 0 字节。'] }] }
      : liveSkill || missingWorkspaceRead || dailyReport ? { ...plan, deliverables: [{ ...plan.deliverables[0],
        path: dailyReport ? '销售1每日统计-dd-HH-mm.md' : reportPath, format: 'md', ...(dailyReport ? { scheduledFilenameTime: 'scheduled' as const } : {}) }] } : plan
    let now = scheduledAt - 1000
    const employee: EmployeeRuntimeConfig = { subscriptionId: 'sub', modelId: 'model', gatewayUrl: 'http://gateway.invalid' }
    let requests = 0
    const eventTypes: string[] = []
    const livePathDenial = mode === 'tool-path-denied' || mode === 'missing-outside-read' || mode === 'skill-cache-path-denied' || outsideWrite
    const websiteAuth = mode === 'website-auth'
    const browserSummaries: string[] = []
    const loginPage = websiteAuth ? browserWorkspaceFixture().workspace : undefined
    let loginPrompts = 0
    if (loginPage) loginPage.current()!.inspect = async input => input.action === 'authentication'
    const usePi = websiteAuth || liveSkill || livePathDenial || missingWorkspaceRead || dailyReport || dateDirectory || insideWrite || textDelivery || fullLocal
    const skillContent = '---\nname: report-research\ndescription: Research notes for reports.\n---\nUnique skill instruction: include verified findings.'
    const reportContent = 'Verified research findings'
    if (mode === 'goal-conflict') await writeFile(join(goalDirectory, reportPath), 'original contents')
    let aliasAdvertised = false
    let leakedSkillPath = false
    let readSkillContent = false
    let sawMissingFile = false
    let sawExpandedDatePath = false
    let textDeliveryRequests = 0
    const textDeliveryToolResults: unknown[][] = []
    const queryCalls: string[][] = []
    const readResponses: string[] = []
    let recordedSkillLabel: unknown
    const original = join(workspaceRoot, 'unattended-original.txt')
    const originalBytes = Buffer.from('original\0bytes')
    let approvalRequests = 0
    let scheduledAuthorizations = 0
    let scheduledStarts = 0
    if (unattendedWrite) await writeFile(original, originalBytes, { flag: 'wx' })
    if (usePi) {
      const outside = mode === 'skill-cache-path-denied' ? join(dataRoot, 'runtime', 'skills-v2', 'wrong-cache-id', 'report-research', 'SKILL.md') : join(root, 'not-the-run-workspace.txt')
      if (mode === 'tool-path-denied') await writeFile(outside, 'Outside the run workspace')
      const skillDir = join(root, 'approved-skill')
      const skillEntry = join(skillDir, 'SKILL.md')
      if (liveSkill) {
        await mkdir(skillDir)
        await writeFile(skillEntry, skillContent)
        employee.additionalSkillPaths = [skillDir]
        employee.runtimeSnapshot = {
          manifestVersion: 1, subscriptionId: 'sub', enterpriseId: scope.enterpriseId, employeeId: 'employee',
          templateVersion: '1', employeeVersion: '1', maxSteps: 10, systemPrompt: '', modelId: 'model', allowedModels: ['model'],
          approvedSkills: [{ capabilityId: 'cap', name: 'report-research', versionId: 'v1', version: '1', content: skillContent, description: 'Research notes' }],
          skills: [{ capabilityId: 'cap', versionId: 'platform-v1', baseSkillVersionId: 'v1', source: 'approved', version: '1',
            name: 'report-research', description: 'Research notes', content: skillContent, path: skillDir,
            sha256: createHash('sha256').update(skillContent).digest('hex') }],
        }
      }
      const server = createServer((request, response) => {
        const chunks: Buffer[] = []
        request.on('data', (chunk: Buffer) => chunks.push(chunk))
        request.on('end', async () => {
          const payload = Buffer.concat(chunks).toString('utf8')
          const round = ++requests
          if (textDelivery && round === 1 && payload.includes(`"name":"${SCHEDULED_TEXT_DELIVERY_TOOL}"`) && payload.includes('定时文本交付绑定')) textDeliveryRequests++
          if (textDelivery && round === 2) {
            const body = fixtureTranscript(JSON.parse(payload)) as { messages: { role: string; content: unknown }[] }
            textDeliveryToolResults.push(body.messages.filter(message => message.role === 'tool').map(message => message.content))
          }
          if (round === 1) {
            aliasAdvertised = payload.includes('@skill/report-research')
            leakedSkillPath = payload.includes('approved-skill')
            if (dateDirectory) sawExpandedDatePath = payload.includes('成果/2026-11-30/今日公众号文章.md') && payload.includes('成果/2026-11-30/朋友圈文案.md')
            if (mode === 'skill-alias-changed') await writeFile(skillEntry, skillContent + '\nChanged outside this run.')
          }
          if (payload.includes('Unique skill instruction: include verified findings.')) readSkillContent = true
          if (payload.includes('File not found in the task workspace.')) sawMissingFile = true
          if (dailyReport && round >= 2 && round <= 4) {
            const body = fixtureTranscript(JSON.parse(payload)) as { messages: { role: string; content: string }[] }
            readResponses.push(body.messages.filter(message => message.role === 'tool').at(-1)?.content ?? '')
          }
          const submission = JSON.stringify({ nodeId: 'employee-work', summary: 'Report ready', finalDeliverables: dateDirectory ? dateManifest : [{ id: 'report', path: reportPath }] })
          // A write prepared before a denied read must not run in the same Pi tool batch.
          const toolCalls = websiteAuth ? round === 1 ? [{ name: 'mcp__playwright__browser_navigate', args: { url: 'https://example.com/orders' } }] : []
            : textDelivery ? round === 1 ? scheduledStarts === 3
            ? [{ name: 'write', args: { path: join(workspaceRoot, reportPath), content: 'must not escape' } }]
            : Array.from({ length: 2 }, () => ({ name: SCHEDULED_TEXT_DELIVERY_TOOL, args: { deliverableId: 'report', content: reportContent } })) : []
            : fullLocal ? round === 1 ? [{ name: 'ls', args: { path: outsideDirectory } }]
              : round === 2 ? [{ name: 'read', args: { path: outsideSource } }]
                : round === 3 && payload.includes(sourceContent)
                  ? [{ name: SCHEDULED_TEXT_DELIVERY_TOOL, args: { deliverableId: 'report', content: reportContent } }] : []
            : unattendedWrite ? round === 1 ? [{ name: 'write', args: { path: outsideWrite ? original : reportPath, content: reportContent } }] : []
            : dateDirectory ? round === 1 ? dateManifest.map(({ path }) => ({ name: 'write', args: { path, content: reportContent } })) : []
            : liveSkill ? round === 1 && mode === 'skill-alias' ? [{ name: 'read', args: { path: '@skill/report-research/../private.txt' } }]
            : round <= 2 ? [{ name: 'read', args: { path: '@skill/report-research' } }]
              : round === 3 ? [{ name: 'write', args: { path: reportPath, content: reportContent } }] : []
            : missingWorkspaceRead ? round === 1 ? [{ name: 'read', args: { path: reportPath } }]
              : round === 2 ? [{ name: 'write', args: { path: reportPath, content: reportContent } }] : []
            : dailyReport ? round <= 3 ? [{ name: 'dingtalk_execute', args: { args: round === 1 ? sqlArgs : tableSearchArgs } }]
              : round === 4 ? [{ name: 'write', args: { path: reportPath, content: reportContent } }] : []
            : round === 1 ? [
            { name: 'write', args: { path: 'report.txt', content: 'Fallback' } },
            { name: 'read', args: { path: outside } },
          ] : [{ name: 'write', args: { path: 'report.txt', content: 'Fallback after refusal' } }]
          response.writeHead(200, { 'Content-Type': 'text/event-stream' })
          const delta = toolCalls.length ? { role: 'assistant', tool_calls: toolCalls.map(({ name, args }, index) => ({ index, id: `call-${requests}-${index}`,
            type: 'function', function: { name, arguments: JSON.stringify(args) } })) } : { role: 'assistant', content: submission }
          for (const [value, reason] of [[delta, null], [{}, toolCalls.length ? 'tool_calls' : 'stop']] as const) {
            writeResponseDelta(response, value, reason as string | null)
          }
          endResponse(response)
        })
      })
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
      t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) })
      const address = server.address()
      assert.ok(address && typeof address !== 'string')
      employee.gatewayUrl = `http://127.0.0.1:${address.port}/v1`
    }
    const runtime = new TaskRuntime({ taskManager: tasks, taskRunStore: runs, workPlanStore: workPlans, arrangementCheckpointStore: checkpoints,
      getRefreshToken: () => 'test-only', onAuthenticationRequired() {}, onEvent(event) {
        eventTypes.push(event.type)
        if (event.type === 'tool_execution_start') {
          const data = event.data as { skillDetails?: unknown }
          if (data.skillDetails) recordedSkillLabel = data.skillDetails
        }
      }, onApprovalRequest() { approvalRequests++ },
      ...(loginPage ? { scheduledOperations: new ScheduledOperations(storage, () => tasks.getCurrentUserScope()),
        browserWorkspace: { agent: () => loginPage, scheduledAgent: (_owner, _run, sources, manualLogin) => {
          assert.deepEqual(sources, ['https://example.com/orders'])
          if (manualLogin) loginPage.waitForLogin = async () => { loginPrompts++; return false }
          return loginPage
        }, close() {} } } : {}),
      ...(dailyReport ? {
        scheduledOperations: new ScheduledOperations(storage, () => tasks.getCurrentUserScope()),
        scheduledConnectorBinding: async () => ({ revision: 'daily-report', fetch, servers: [], commands: [{ id: 'dingtalk' as const, name: '钉钉',
          instructions: { reference: 'reference', schema: 'schema', execute: 'execute' }, reference: async () => '', schema: async () => ({ text: '', isError: false }),
          isScheduledReadOnly: isScheduledDingTalkReadOnly, execute: async (args: string[]) => {
            queryCalls.push(args)
            return args[1] === 'psql' ? { text: 'SQL query failed', isError: true } : { text: tableSearchResult, isError: false }
          },
        }] }),
      } : {}),
      resolveEmployee: () => employee,
      authorizeScheduledModel: async (model, id) => { assert.equal(model, employee.modelId); assert.equal(id, employee.subscriptionId); return employee },
      authorizeEmployee: async (_id, model) => { assert.equal(model, 'model'); skillLoads++; return usePi ? employee : { ...employee, additionalSkillPaths: ['current-employee-skills'] } },
      createWorker: options => usePi ? new PiTaskWorker({ ...options,
        context: websiteAuth ? { ...options.context, modelTrace: async entry => {
          if (entry.text.startsWith('浏览器任务耗时')) browserSummaries.push(entry.text)
        } } : options.context,
        runtime: { createSession: config => {
          if (unattendedWrite || fullLocal) {
            assert.equal(config.toolPolicy?.unattended, true)
            assert.equal(config.toolPolicy?.preset, 'workspace-edit')
            assert.equal(config.toolPolicy?.fileAccess, fullLocal ? 'local' : 'workspace')
            assert.equal(config.toolPolicy?.workspaceDir, config.workspaceDir)
          }
          if (wechatLocal) {
            assert.equal(config.disableSkills, true)
            assert.equal(config.disablePython, true)
            assert.deepEqual(config.mcpServers, [])
            assert.equal(config.enableCommonTools, undefined)
          }
          return new PiCodingAgentAdapter().createSession({ ...config, mcpServers: websiteAuth ? undefined : [] })
        } },
        createTokenManager: () => ({ async initialize() {}, async getValidToken() { return 'test-only' }, stop() {} }),
        async onResponseSettled(response) { validations++; return options.onResponseSettled?.(response) },
      }) : ({
        async run() {
          executions++
          assert.deepEqual(options.context.additionalSkillPaths, ['current-employee-skills'])
          if (mode === 'read-only-summary') {
            assert.equal(options.context.toolPolicy?.preset, 'read-only')
            assert.ok(!options.context.toolPolicy?.allowedTools.includes('write'))
            const saved = (await workPlans.get(scope, options.context.taskId))!
            const operations = new ScheduledOperations(storage, () => tasks.getCurrentUserScope()).bind(scope, saved.scheduledOrigin!, saved.id, saved.planHash)
            await operations.recordQuery!('dingtalk_execute', 'aitable psql', { text: tableSearchResult, isError: false })
            const result = await options.onResponseSettled?.({ text: JSON.stringify({ nodeId: 'employee-work', summary: 'Query result', finalDeliverables: [] }), stopReason: 'stop' })
            assert.ok(!result)
            return
          }
          const path = mode === 'empty-file' ? executions === 1 ? '20261120-1200.txt' : '20261120-1205.txt' : 'report.txt'
          assert.ok(options.context.fixedSystemPrompt?.includes(path))
          if (browserFailure) {
            const { taskId, runId, subscriptionId } = options.context
            const toolName = 'mcp__playwright__browser_navigate'
            if (browserHttpFailure) await options.onEvent({ taskId, runId, subscriptionId, type: 'tool_execution_end', data: {
              toolName, success: false, failureReason: 'browser-network-error',
            }, occurredAt: now, sequence: 1 })
            if (browserFailure === 'browser-initialization-failed') await options.onEvent({ taskId, runId, subscriptionId, type: 'browser_tool_unavailable',
              data: { reason: browserFailure }, occurredAt: now, sequence: 2 })
            else await options.onEvent({ taskId, runId, subscriptionId, type: 'tool_execution_end', data: {
              toolName, success: false, failureReason: browserFailure,
            }, occurredAt: now, sequence: 2 })
            if (browserFailure === 'browser-session-timeout') await options.onEvent({ taskId, runId, subscriptionId, type: 'tool_execution_end', data: {
              toolName, success: false, failureReason: 'execution-failed', error: 'Browser session is closed.',
            }, occurredAt: now, sequence: 3 })
            if (browserFallback) await options.onEvent({ taskId, runId, subscriptionId, type: 'tool_execution_end', data: {
              toolName, success: true,
            }, occurredAt: now, sequence: 3 })
          }
          if (mode === 'empty-file') await writeFile(join(options.context.workspaceDir, path), Buffer.alloc(0), { flag: 'wx' })
          if (goalSuccess) assert.match(options.context.fixedSystemPrompt ?? '', /客户端发布且不覆盖同名文件/)
          if (verifiedDelivery || goalSuccess || mode === 'goal-default' || mode === 'publication-denied' || mode === 'publication-interrupted') await writeFile(join(options.context.workspaceDir, path), reportContent, 'utf8')
          for (let i = 0; i < 5; i++) {
            validations++
            const response = badSubmission ? { status: 'blocked', reason: 'Required sales input is missing' }
              : { nodeId: 'employee-work', summary: 'Report ready', finalDeliverables: [{ id: 'report', path }] }
            const correction = await options.onResponseSettled?.({ text: JSON.stringify(response), stopReason: 'stop' })
            if (!correction) return
            assert.ok(mode === 'missing-file' || badSubmission)
          }
          assert.fail('Invalid delivery should have terminated the same-session validation loop')
        },
        async abort() {}, async dispose() {},
      }),
    })
    const runner = new ScheduledTaskRunner({ scope: { currentScope: () => tasks.getCurrentUserScope() }, tasks, workPlans, metadata, checkpoints, runs, storage,
      desktopDirectory: () => goalDirectory,
      authorize: async () => { scheduledAuthorizations++; return employee }, authorizeModel: async () => employee, now: () => now, execution: async () => ({
        executeTask: async (id, options) => {
          scheduledStarts++
          if (unattendedWrite) assert.equal(Object.hasOwn(options ?? {}, 'fullFileAccess'), false)
          if (mode === 'general-conflict') await writeFile(join((await tasks.getTask(id))!.workDir!, reportPath), 'previous content', { flag: 'wx' })
          let checks = 0
          return runtime.executeTask(id, { beforeAdmission: () => {
            options?.beforeAdmission?.()
            if (mode === 'admission-uncertain' && ++checks === 3) throw new Error('Admission state became uncertain')
          } })
        }, cancelTask: (id, reason) => runtime.cancelTask(id, reason),
      }) })
    const makeService = () => new ScheduledTaskService({ repository: new ScheduledTaskStore(dataRoot), scope: { currentScope: () => tasks.getCurrentUserScope() },
      employee: async () => employee, authorizeModel: async () => employee, planner: async input => {
        plannerCalls++
        if (explicitDesktopFile) assert.match(input.goal, /在 工作目录 创建新文件 (report|different)\.txt/)
        return workPlan
      }, runner, now: () => now,
      ...(dailyReport || mode === 'read-only-summary' ? { connectorSnapshot: async () => ({ revision: 'daily-report', catalog: testConnectorCatalog('dingtalk', 'daily-report') }) } : {}),
      arrangementPlanner: async () => {
        plannerCalls++
        return { status: 'ready', kind: 'arrangement', title: 'Empty file', intentAnalysis: null,
          nodes: [{ id: 'employee-work', title: 'Empty file', subscriptionId: 'sub', modelId: 'model', objective: workPlan.objective,
            instruction: workPlan.instruction, expectedOutput: workPlan.expectedOutput, deliverables: workPlan.deliverables,
            dependsOn: [], skillIds: [], requiresUserConfirmation: false }] }
      } })
    const service = makeService()
    t.after(async () => { service.stop(); await runtime.stopAll(); await rm(root, { recursive: true, force: true }) })
    await tasks.initialize(); await tasks.setCurrentUser(scope.memberId, scope.enterpriseId)
    const output = ['success', 'publication-denied', 'publication-interrupted'].includes(mode) || dailyReport || unattendedWrite ? join(workspaceRoot, 'output') : undefined
    if (output) {
      await mkdir(output)
      await writeFile(join(output, reportPath), 'previous report')
    }
    const scheduleRoot = wechatBound ? join(workspaceRoot, 'wechat-workspace') : workspaceRoot
    if (wechatBound) await mkdir(scheduleRoot)
    const bound = wechatBound ? await captureWechatWorkspace(scheduleRoot, dataRoot) : undefined
    const selectedRoot = mode === 'goal-denied' || explicitDesktopFile || mode === 'goal-legacy-outside' ? join(workspaceRoot, 'selected workspace') : workspaceRoot
    if (selectedRoot !== workspaceRoot) await mkdir(selectedRoot)
    // On Windows, assert the conventional profile path while the desktop known folder is redirected to goalDirectory.
    const desktopFile = join(mode === 'goal-desktop-path-mismatch' ? selectedRoot : process.platform === 'win32' ? join(homedir(), 'Desktop') : goalDirectory,
      mode === 'goal-desktop-name-mismatch' ? 'different.txt' : reportPath)
    const input: ScheduleInput = { name: 'Report', goal: mode === 'legacy-path' ? String.raw`读取 C:\Users\demo\Desktop 下的文档并生成报告` : fullLocal ? `读取 "${outsideDirectory}" 中的文档，按优先级评估。`
      : mode === 'goal-directory' ? `写一份报告，保存到「${goalDirectory}」。`
        : explicitDesktopFile ? `到时使用 write 在用户桌面创建新文件 ${desktopFile}，不要发送微信消息。若保存失败，不改存其他目录。\n\nDeliverables:\n- 桌面文件：${desktopFile}`
          : mode === 'goal-denied' || mode === 'goal-conflict' ? '在当前用户的 Windows 桌面新建 report.txt。'
        : mode === 'read-only-summary' ? '只在会话中返回查询结果。' : 'Produce a report',
      ...(mode === 'general-conflict' || textDelivery || fullLocal ? { mode: 'general' as const } : { subscriptionId: 'sub', mode: mode === 'empty-file' || liveSkill ? 'auto' as const : undefined }), modelId: 'model', workDir: bound?.path ?? selectedRoot,
      scheduledAt, timezone: 'Asia/Shanghai', permissions: fullLocal || explicitDesktopFile ? defaultScheduledPermissions
        : { preset: readOnly ? 'read-only' : 'workspace-edit', approvalMode: mode === 'tool-path-denied' ? 'auto-approve' : 'confirm-each' },
      ...(textDelivery ? { dataRange: { kind: 'calendar', unit: 'day', offset: -1, basis: 'reference' } as const } : {}),
      ...(websiteAuth ? { browserSources: ['https://example.com/orders'] } : {}),
      ...(bound ? wechatLocal ? { localWorkspaceIdentity: bound.identity } : { workspaceIdentity: bound.identity } : {}),
      ...(mode === 'empty-file' ? { recurrence: { frequency: 'cron', interval: 1, expression: '*/5 * * * *', preset: 'custom' } } : {}) }
    const created = await service.create('request', input)
    if (output || mode === 'goal-legacy-outside') {
      // Exercise persisted definitions from before independent directory settings were removed.
      const legacy = await inspectScheduledOutputDirectory(output ?? goalDirectory)
      await storage.update(scope, snapshot => { snapshot.definitions[0]!.input.outputDirectory = legacy })
    }
    if (mode === 'read-only-file') {
      await assert.rejects(service.plan(created.id, created.revision), /只读定时任务不能生成或交付文件/)
      assert.equal(executions, 0)
      assert.equal((await service.list()).occurrences.length, 0)
      return
    }
    const planned = await service.plan(created.id, created.revision)
    await service.confirm(created.id, planned.revision)
    if (textDelivery) {
      await writeFile(join(workspaceRoot, reportPath), 'parent file')
      await service.resume()
    }
    now = scheduledAt
    await service.scan()
    let occurrence = (await service.list()).occurrences[0]
    if (textDelivery) {
      const finish = async (id: string, expected: 'completed' | 'failed') => {
        const deadline = Date.now() + 15_000
        while (Date.now() < deadline) {
          await service.scan()
          const recent = (await service.list()).occurrences.find(run => run.id === id)!
          if (recent.status === 'completed' || recent.status === 'failed') {
            assert.equal(recent.status, expected, `${recent.error?.message ?? ''} ${JSON.stringify(textDeliveryToolResults)}`)
            assert.equal((await tasks.getTask(recent.taskId))?.workDir, join(workspaceRoot, `scheduled-${id}`))
            return recent
          }
          await new Promise(resolve => setTimeout(resolve, 20))
        }
        throw new Error(`Timed out waiting for ${expected}`)
      }
      const first = await finish(occurrence.id, 'completed')
      const assertRange = async (run: ScheduledOccurrence, from: string, until: string) => {
        assert.deepEqual(run.resolvedDataRange, { from: Date.parse(from), until: Date.parse(until) })
        const savedPlan = await workPlans.get(scope, run.taskId)
        const instruction = savedPlan?.nodes[0]?.instruction
        assert.ok(instruction)
        assert.ok(instruction.includes('【客户端已确定的数据范围】'))
        assert.ok(instruction.includes(`UTC：${from} 至 ${until}`))
      }
      await assertRange(first, '2026-12-04T16:00:00.000Z', '2026-12-05T16:00:00.000Z')
      requests = 0
      now += 86400000
      const rerun = await finish(await service.rerunScheduledRun(first.id, 'rerun-bound-text'), 'completed')
      assert.equal(rerun.manualRetry?.referenceAt, now)
      await assertRange(rerun, '2026-12-05T16:00:00.000Z', '2026-12-06T16:00:00.000Z')
      requests = 0
      const denied = await finish(await service.rerunScheduledRun(first.id, 'rerun-legacy-path'), 'failed')
      assert.equal(denied.error?.code, 'SCHEDULED_PATH_NOT_ALLOWED')
      await assert.rejects(readFile(join(workspaceRoot, `scheduled-${denied.id}`, reportPath)), { code: 'ENOENT' })
      requests = 0
      now += 86400000
      const retry = await finish(await service.retryFailedRun(denied.id), 'completed')
      assert.equal(retry.manualRetry?.referenceAt, denied.manualRetry?.referenceAt)
      assert.deepEqual(retry.resolvedDataRange, denied.resolvedDataRange)
      await assertRange(retry, '2026-12-05T16:00:00.000Z', '2026-12-06T16:00:00.000Z')
      assert.equal(new Set([first.id, rerun.id, denied.id, retry.id]).size, 4)
      for (const run of [first, rerun, retry]) {
        assert.equal(await readFile(join(workspaceRoot, `scheduled-${run.id}`, reportPath), 'utf8'), reportContent)
      }
      assert.equal(textDeliveryRequests, 4)
      assert.deepEqual(textDeliveryToolResults, Array.from({ length: 3 }, () => Array(2).fill(JSON.stringify({ deliverableId: 'report', path: reportPath }))))
      assert.equal(approvalRequests, 0)
      assert.equal(await readFile(join(workspaceRoot, reportPath), 'utf8'), 'parent file')
      return
    }
    if (mode === 'legacy-path') {
      assert.equal(occurrence.status, 'blocked')
      assert.equal(occurrence.error?.code, 'SCHEDULED_PATH_NOT_ALLOWED')
      assert.equal(await tasks.getTask(occurrence.taskId), null)
      assert.ok(!(await readdir(root)).includes(`scheduled-${occurrence.id}`))
      assert.equal(skillLoads, 0)
      assert.equal(executions, 0)
      return
    }
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const task = await tasks.getTask(occurrence.taskId)
      const current = (await service.list()).occurrences[0]
      if (current?.status === 'failed' || (goalCase && current?.status === 'blocked')) break
      if (task && ['completed', 'failed'].includes(task.status) && !task.activeRunId) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    if (mode === 'publication-denied') {
      await rename(output!, join(root, 'original-output'))
      await mkdir(output!)
    }
    if (mode === 'publication-interrupted') {
      const key = createHash('sha256').update(JSON.stringify(['scheduled_file_publish', occurrence.input.outputDirectory?.identity, reportPath])).digest('hex')
      await storage.update(scope, snapshot => { snapshot.occurrences[0].operations = [{ key, tool: 'scheduled_file_publish', status: 'submitting', target: reportPath }] })
    }
    await service.scan()
    occurrence = (await service.list()).occurrences[0]
    if (goalCase) {
      assert.equal(occurrence.status, goalSuccess || mode === 'goal-default' ? 'completed' : 'blocked', JSON.stringify(occurrence.error))
      assert.equal(!!occurrence.input.outputDirectory, mode === 'goal-legacy-outside')
      if (goalSuccess) {
        assert.equal(await readFile(join(goalDirectory, reportPath), 'utf8'), reportContent)
        assert.deepEqual(occurrence.operations?.map(({ tool, status, target }) => [tool, status, target]), [['scheduled_file_publish', 'succeeded', reportPath]])
      } else if (mode === 'goal-conflict') {
        assert.equal(await readFile(join(goalDirectory, reportPath), 'utf8'), 'original contents')
        assert.equal(occurrence.error?.code, 'FILE_ALREADY_EXISTS')
      } else {
        assert.deepEqual(await readdir(goalDirectory), [])
        if (mode === 'goal-default') assert.equal(await readFile(join(workspaceRoot, `scheduled-${occurrence.id}`, reportPath), 'utf8'), reportContent)
        else {
          assert.equal(occurrence.error?.code, mode === 'goal-desktop-name-mismatch' ? 'SCHEDULED_OUTPUT_FILENAME_MISMATCH' : 'SCHEDULED_OUTPUT_DESTINATION_UNAVAILABLE')
          if (explicitDesktopFile) assert.equal(executions, 0)
        }
      }
      return
    }
    if (mode === 'read-only-summary') {
      assert.equal(occurrence.status, 'completed', JSON.stringify(occurrence.error))
      assert.equal(executions, 1)
      assert.deepEqual(await readdir((await tasks.getTask(occurrence.taskId))!.workDir!), [])
      assert.deepEqual(occurrence.queryEvidence?.map(item => item.id), ['summary-query'])
      assert.deepEqual(occurrence.operations ?? [], [])
      return
    }
    assert.equal(occurrence.status, verifiedDelivery || mode === 'empty-file' || mode === 'skill-alias' || insideWrite || missingWorkspaceRead || dailyReport || dateDirectory || fullLocal ? 'completed' : 'failed')
    if (websiteAuth) {
      assert.equal(occurrence.error?.code, 'SCHEDULED_WEBSITE_AUTH_REQUIRED', JSON.stringify(occurrence.error))
      assert.equal(loginPrompts, 1)
      assert.equal(requests, 1)
      assert.equal(validations, 0)
      assert.equal(occurrence.operations?.[0]?.reason, 'website-authentication-required')
      assert.equal(browserSummaries.length, 1)
      const timing = JSON.parse(browserSummaries[0].split('\n')[1])
      assert.equal(timing.taskId, occurrence.taskId)
      assert.equal(timing.modelRequests, 1)
      assert.equal(timing.browserCalls, 1)
      assert.equal(timing.validations, 0)
      const delivery = (await checkpoints.get(scope, occurrence.taskId))?.state.nodes[0]?.delivery
      assert.equal(delivery?.executionBlocker?.code, 'SCHEDULED_WEBSITE_AUTH_REQUIRED')
      assert.equal(delivery?.validationAttempts, 0)
      return
    }
    if (fullLocal) {
      assert.equal(await readFile(join(scheduleRoot, `scheduled-${occurrence.id}`, reportPath), 'utf8'), reportContent)
      assert.equal(await readFile(outsideSource, 'utf8'), sourceContent)
      assert.equal(approvalRequests, 0)
      return
    }
    if (mode === 'admission-uncertain' || mode === 'publication-interrupted') assert.equal(occurrence.error?.outcomeUncertain, true)
    if (unattendedWrite) {
      const task = await tasks.getTask(occurrence.taskId)
      const workDir = join(workspaceRoot, `scheduled-${occurrence.id}`)
      assert.equal(task?.workDir, workDir)
      assert.ok(task.scheduledAdmission)
      assert.equal(task.scheduledOrigin?.occurrenceId, occurrence.id)
      assert.equal((await workPlans.get(scope, occurrence.taskId))?.permissions.preset, 'workspace-edit')
      assert.equal(scheduledAuthorizations, 1)
      assert.equal(scheduledStarts, 1)
      assert.equal(approvalRequests, 0)
      assert.ok(!eventTypes.includes('approval_requested'))
      assert.deepEqual(await readFile(original), originalBytes)
      assert.ok(output)
      if (outsideWrite) {
        assert.deepEqual(occurrence.operations ?? [], [])
        assert.deepEqual(await readdir(output), [reportPath])
        assert.equal(await readFile(join(output, reportPath), 'utf8'), 'previous report')
      } else {
        assert.equal(requests, 2)
        assert.equal(validations, 1)
        assert.equal(await readFile(join(workDir, reportPath), 'utf8'), reportContent)
        assert.equal(await readFile(join(output, reportPath), 'utf8'), reportContent)
        const backups = (await readdir(output)).filter(name => name !== reportPath)
        assert.equal(backups.length, 1)
        assert.equal(await readFile(join(output, backups[0]!), 'utf8'), 'previous report')
        assert.deepEqual(occurrence.operations?.map(({ tool, status, target }) => [tool, status, target]), [['scheduled_file_publish', 'succeeded', reportPath]])
        return
      }
    }
    if (dateDirectory) {
      assert.equal(sawExpandedDatePath, true)
      assert.equal(validations, 1)
      assert.ok(!eventTypes.includes('tool_call_blocked'))
      const task = await tasks.getTask(occurrence.taskId)
      for (const { path } of dateManifest) assert.equal(await readFile(join(task!.workDir!, path), 'utf8'), reportContent)
      assert.deepEqual((await workPlans.get(scope, occurrence.taskId))?.nodes[0]?.deliverables?.map(file => file.path),
        ['成果/2026-11-30/今日公众号文章.md', '成果/2026-11-30/朋友圈文案.md'])
      assert.deepEqual((await checkpoints.get(scope, occurrence.taskId))?.state.nodes[0]?.delivery?.finalFiles.map(({ id, path }) => ({ id, path })), dateManifest)
      const preview = new DocumentPreviewStore(dataRoot, workPlans, checkpoints)
      const deliveries = await preview.scheduledDeliveries(scope, occurrence)
      assert.deepEqual(deliveries.map(({ file: { id, path } }) => ({ id, path })), dateManifest)
      for (const delivery of deliveries) {
        const { bytes } = await preview.readScheduledDelivery(scope, occurrence.taskId, delivery, new AbortController().signal, 1024 * 1024)
        assert.equal(bytes.toString('utf8'), reportContent)
      }
      return
    }
    if (mode === 'publication-denied' || mode === 'publication-interrupted') {
      assert.equal(occurrence.error?.code, mode === 'publication-denied' ? 'SCHEDULED_OUTPUT_DESTINATION_UNAVAILABLE' : 'SCHEDULED_OUTPUT_UNCERTAIN')
      assert.deepEqual(occurrence.operations?.map(({ tool, target, status }) => ({ tool, target, status })) ?? [], mode === 'publication-denied' ? [] : [{
        tool: 'scheduled_file_publish', target: reportPath, status: 'unknown',
      }])
      const task = await tasks.getTask(occurrence.taskId)
      assert.equal(task?.status, 'completed')
      assert.equal(await readFile(join(task!.workDir!, reportPath), 'utf8'), reportContent)
      await service.scan()
      if (mode === 'publication-interrupted') assert.equal(await readFile(join(output!, reportPath), 'utf8'), 'previous report')
      else assert.deepEqual(await readdir(output!), [])
      return
    }
    if (mode === 'general-conflict') {
      assert.equal(occurrence.error?.code, 'FILE_ALREADY_EXISTS')
      assert.equal(executions, 0)
      assert.equal(await readFile(join((await tasks.getTask(occurrence.taskId))!.workDir!, reportPath), 'utf8'), 'previous content')
      assert.deepEqual((await checkpoints.get(scope, occurrence.taskId))?.state.nodes[0]?.delivery?.finalFiles, [])
      return
    }
    if (livePathDenial || mode === 'skill-alias-changed') {
      assert.equal(occurrence.error?.code, mode === 'skill-cache-path-denied' || mode === 'skill-alias-changed' ? 'SCHEDULED_SKILL_UNAVAILABLE' : 'SCHEDULED_PATH_NOT_ALLOWED')
      assert.equal(readSkillContent, false)
      assert.equal(occurrence.error?.action, 'blocked')
      assert.equal(requests, 1)
      assert.equal(validations, 0)
      assert.ok(eventTypes.includes('tool_call_blocked'))
      assert.ok(!eventTypes.includes('arrangement_node_completed'))
      const task = await tasks.getTask(occurrence.taskId)
      assert.ok(!(await readdir(task!.workDir!)).includes(liveSkill ? 'deliverables' : reportPath))
      const checkpoint = await checkpoints.get(scope, occurrence.taskId)
      assert.deepEqual(checkpoint?.state.nodes[0]?.delivery?.finalFiles, [])
      return
    }
    if (missingWorkspaceRead || dailyReport) {
      assert.equal(requests, dailyReport ? 5 : 3)
      if (dailyReport) {
        assert.deepEqual(queryCalls, [sqlArgs, tableSearchArgs, tableSearchArgs])
        assert.deepEqual(readResponses, ['SQL query failed', tableSearchResult, tableSearchResult])
        assert.deepEqual(occurrence.operations?.map(({ tool, status, target }) => [tool, status, target]), [['scheduled_file_publish', 'succeeded', reportPath]])
        assert.ok(!eventTypes.includes('scheduled_operation_failed'))
        assert.equal(await readFile(join(output!, reportPath), 'utf8'), reportContent)
        const names = await readdir(output!)
        assert.ok(!names.includes('销售1每日统计-dd-HH-mm.md'))
        const backup = names.find(name => name.startsWith('CSEP-备份-'))
        assert.ok(backup)
        assert.equal(await readFile(join(output!, backup), 'utf8'), 'previous report')
      } else assert.equal(sawMissingFile, true)
      assert.equal(validations, 1)
      assert.ok(!eventTypes.includes('tool_call_blocked'))
      const task = await tasks.getTask(occurrence.taskId)
      assert.equal(await readFile(join(task!.workDir!, reportPath), 'utf8'), reportContent)
      const checkpoint = await checkpoints.get(scope, occurrence.taskId)
      assert.equal(checkpoint?.state.nodes[0]?.delivery?.finalFiles[0]?.path, reportPath)
      return
    }
    if (mode === 'skill-alias') {
      assert.equal(requests, 4)
      assert.equal(validations, 1)
      assert.equal(aliasAdvertised, true)
      assert.equal(leakedSkillPath, false)
      assert.equal(readSkillContent, true)
      assert.deepEqual(recordedSkillLabel, { name: 'report-research', description: 'Research notes' })
      const task = await tasks.getTask(occurrence.taskId)
      assert.equal(await readFile(join(task!.workDir!, reportPath), 'utf8'), reportContent)
      const checkpoint = await checkpoints.get(scope, occurrence.taskId)
      assert.equal(checkpoint?.state.nodes[0]?.delivery?.finalFiles[0]?.path, reportPath)
      return
    }
    assert.equal(executions, 1)
    assert.equal(plannerCalls, 1)
    assert.ok(skillLoads >= 1)
    assert.equal(validations, mode === 'missing-file' || badSubmission ? 2 : 1)
    if (mode === 'browser-verified-delivery') {
      const task = await tasks.getTask(occurrence.taskId)
      assert.equal(await readFile(join(task!.workDir!, 'report.txt'), 'utf8'), 'Verified research findings')
      assert.equal(occurrence.error, null)
      assert.equal((await checkpoints.get(scope, occurrence.taskId))?.state.nodes[0]?.delivery?.executionBlocker, undefined)
    } else if (mode === 'success') {
      assert.deepEqual(occurrence.operations?.map(({ tool, status, target }) => [tool, status, target]), [['scheduled_file_publish', 'succeeded', reportPath]])
      const task = await tasks.getTask(occurrence.taskId)
      assert.equal(await readFile(join(task!.workDir!, 'report.txt'), 'utf8'), 'Verified research findings')
      assert.equal(await readFile(join(output!, reportPath), 'utf8'), 'Verified research findings')
      const backups = (await readdir(output!)).filter(name => name.startsWith('CSEP-备份-'))
      assert.equal(backups.length, 1)
      assert.equal(await readFile(join(output!, backups[0]!), 'utf8'), 'previous report')
    } else if (mode === 'empty-file') {
      const task = await tasks.getTask(occurrence.taskId)
      assert.deepEqual(await readdir(task!.workDir!), ['20261120-1200.txt'])
      assert.equal((await readFile(join(task!.workDir!, '20261120-1200.txt'))).length, 0)
      const checkpoint = await checkpoints.get(scope, occurrence.taskId)
      assert.equal(checkpoint?.state.nodes[0]?.delivery?.finalFiles[0]?.snapshot?.size, 0)
    } else if (browserFailure) {
      const delivery = (await checkpoints.get(scope, occurrence.taskId))?.state.nodes[0]?.delivery
      assert.equal(delivery?.firstIssue?.code, 'INVALID_SUBMISSION')
      const [code, reason] = browserFailure === 'browser-rate-limited' ? ['BROWSER_RATE_LIMITED', '网站限制了自动访问']
        : browserFailure === 'browser-http-error' ? ['BROWSER_HTTP_ERROR', '资料网站返回了错误页面']
        : browserFailure === 'browser-network-error' ? ['BROWSER_NETWORK_ERROR', '浏览器无法连接到资料网站'] : browserRuntimeFailures[browserFailure]
      assert.equal(occurrence.error?.code, code)
      assert.match(occurrence.error?.message ?? '', new RegExp(`^资料获取受阻：本轮曾遇到${reason}.*交付验收：`))
      assert.equal((await tasks.getTask(occurrence.taskId))?.error, occurrence.error?.message)
    } else assert.equal(occurrence.error?.code, mode === 'missing-file' ? 'FILE_MISSING' : mode === 'invalid-submission' ? 'INVALID_SUBMISSION' : 'EXECUTION_UNCERTAIN')
    service.stop()
    const restarted = makeService()
    await restarted.recover(); await restarted.scan(); restarted.stop()
    assert.equal((await restarted.list()).occurrences.length, 1)
    assert.equal(executions, 1)
    assert.equal(plannerCalls, 1)
    const reloaded = new TaskManager(dataRoot)
    await reloaded.initialize(); await reloaded.setCurrentUser(scope.memberId, scope.enterpriseId)
    const receipt = await reloaded.getTask(occurrence.taskId)
    assert.equal(receipt?.scheduledOrigin?.occurrenceId, occurrence.id)
    assert.ok(receipt?.scheduledAdmission)
    if (mode === 'empty-file') {
      now += 300000
      await restarted.scan()
      const next = (await restarted.list()).occurrences.find(item => item.scheduledAt === now)!
      assert.notEqual(next.taskId, occurrence.taskId)
      const until = Date.now() + 5000
      while (Date.now() < until && (await tasks.getTask(next.taskId))?.status !== 'completed') await new Promise(resolve => setTimeout(resolve, 20))
      await restarted.scan()
      assert.equal((await restarted.list()).occurrences.find(item => item.id === next.id)?.status, 'completed')
      const task = await tasks.getTask(next.taskId)
      assert.deepEqual(await readdir(task!.workDir!), ['20261120-1205.txt'])
      assert.equal((await readFile(join(task!.workDir!, '20261120-1205.txt'))).length, 0)
    }
  })
}

test('reserved task IDs are idempotent and durable admission prevents a second execution', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-scheduled-receipt-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const manager = new TaskManager(root)
  await manager.initialize(); await manager.setCurrentUser(scope.memberId, scope.enterpriseId)
  const reservation = { id: 'reserved-task', origin: { definitionId: 'schedule', occurrenceId: 'occurrence' } }
  const [task, simultaneous] = await Promise.all([
    manager.createTask('Title', 'Goal', root, 'sub', reservation),
    manager.createTask('Title', 'Goal', root, 'sub', reservation),
  ])
  assert.equal(simultaneous.id, task.id)
  assert.equal((await manager.createTask('Title', 'Goal', root, 'sub', reservation)).id, task.id)
  await assert.rejects(manager.createTask('Title', 'Goal', root, 'sub', { ...reservation, origin: { ...reservation.origin, occurrenceId: 'other' } }))
  await assert.rejects(manager.admitTask(task.id, 'cancelled', () => { throw new Error('lifecycle changed') }))
  assert.equal((await manager.getTask(task.id))?.scheduledAdmission, undefined)
  await manager.admitTask(task.id, 'first')
  await manager.clearTaskRun(task.id, 'first')
  await assert.rejects(manager.admitTask(task.id, 'second'))
  assert.equal((await manager.getTask(task.id))?.scheduledAdmission?.runId, 'first')
})

test('scheduled preflight rejects missing authorization results before creating a task', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-scheduled-auth-preflight-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const tasks = new TaskManager(root)
  await tasks.initialize(); await tasks.setCurrentUser(scope.memberId, scope.enterpriseId)
  const runner = new ScheduledTaskRunner({ scope: { currentScope: () => tasks.getCurrentUserScope() }, tasks,
    workPlans: new WorkPlanStore(root), metadata: new TaskMetadataStore(root), checkpoints: new ArrangementCheckpointStore(root),
    runs: new TaskRunStore(root), storage: new ScheduledTaskStore(root), authorize: async () => null,
    execution: async () => { throw new Error('must not reach runtime') } })
  const occurrence: ScheduledOccurrence = { id: 'auth-occurrence', definitionId: 'auth-definition', revision: 1, scheduledAt: 2000,
    taskId: 'auth-task', input: { name: 'Report', goal: 'Produce a report', subscriptionId: 'sub', modelId: 'model', workDir: root,
      scheduledAt: 2000, timezone: 'UTC', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } },
    plan, status: 'preparing', firstEligibleAt: 2000, startDeadline: 5000, startedAt: null, finishedAt: null, nextRetryAt: null,
    error: null, attempts: [], stopReason: null }

  for (const goal of ['先确认收件人，再通过钉钉发送通知。', '用钉钉给测试收件人发一条消息。',
    '在钉钉上，向测试收件人发送消息。', '用钉钉给测试收件人发个消息。', '钉钉私聊测试收件人，发送“测试”。',
    '给测试收件人发送钉钉私聊消息。', '在钉钉上向测试收件人发送消息。']) {
    await assert.rejects(runner.prepare({ ...occurrence, input: { ...occurrence.input, goal } }),
      { reason: 'authorization-changed' })
  }
  await assert.rejects(runner.prepare({ ...occurrence, plan: { ...plan, requiredConnectors: ['dingtalk'] } }),
    { reason: 'authorization-changed' })
  await assert.rejects(runner.prepare({ ...occurrence, input: { ...occurrence.input, goal: '请在本地写一篇关于在钉钉上发送消息的教程，不实际操作。' } }),
    { code: 'EMPLOYEE_UNAVAILABLE' })
  await assert.rejects(runner.prepare(occurrence), { code: 'EMPLOYEE_UNAVAILABLE' })
  assert.equal(await tasks.getTask(occurrence.taskId), null)

  for (const missingAuthorization of [undefined, false]) {
    const invalidRunner = new ScheduledTaskRunner({ scope: { currentScope: () => tasks.getCurrentUserScope() }, tasks,
      workPlans: new WorkPlanStore(root), metadata: new TaskMetadataStore(root), checkpoints: new ArrangementCheckpointStore(root),
      runs: new TaskRunStore(root), storage: new ScheduledTaskStore(root), authorize: async () => missingAuthorization,
      execution: async () => { throw new Error('must not reach runtime') } })
    await assert.rejects(invalidRunner.prepare({ ...occurrence, id: `auth-${String(missingAuthorization)}`, taskId: `task-${String(missingAuthorization)}` }), { code: 'EMPLOYEE_UNAVAILABLE' })
    assert.equal(await tasks.getTask(`task-${String(missingAuthorization)}`), null)
  }
})

test('scheduled automatic plans preserve their DAG and snapshot output requirements in the WorkPlan store', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-scheduled-dag-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const tasks = new TaskManager(root)
  await tasks.initialize(); await tasks.setCurrentUser(scope.memberId, scope.enterpriseId)
  const workPlans = new WorkPlanStore(root)
  const storage = new ScheduledTaskStore(root)
  const authorized: string[] = []
  const runner = new ScheduledTaskRunner({ scope: { currentScope: () => tasks.getCurrentUserScope() }, tasks, workPlans,
    metadata: new TaskMetadataStore(root), checkpoints: new ArrangementCheckpointStore(root), runs: new TaskRunStore(root), storage,
    authorize: async subscriptionId => { authorized.push(subscriptionId); return {} }, execution: async () => { throw new Error('not launched in this test') } })
  const arrangement: ArrangementWorkPlan = { status: 'ready', kind: 'arrangement', title: 'Research and report', intentAnalysis: null,
    nodes: [
      { id: 'research', subscriptionId: 'sub-a', modelId: 'model-a', title: 'Research', instruction: 'Gather evidence', expectedOutput: 'Evidence', deliverables: [{ id: 'evidence', name: 'Evidence', format: 'md', path: 'evidence.md', contentOutline: ['Sources'], acceptanceCriteria: ['Cited'] }], dependsOn: [], skillIds: [], requiresUserConfirmation: false },
      { id: 'report', subscriptionId: 'sub-b', modelId: 'model-b', title: 'Report', instruction: 'Write report', expectedOutput: 'Report', deliverables: [{ id: 'report-file', name: 'Report', format: 'md', path: 'report.md', contentOutline: ['Summary'], acceptanceCriteria: ['Complete'] }], dependsOn: ['research'], skillIds: [], requiresUserConfirmation: false },
    ] }
  const input: ScheduleInput = { mode: 'auto', name: 'Report', goal: 'Produce a report', subscriptionId: 'sub-a', modelId: 'model-a', workDir: root,
    scheduledAt: 2000, timezone: 'UTC', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } }
  const occurrence: ScheduledOccurrence = { id: 'occurrence', definitionId: 'definition', revision: 3, scheduledAt: 2000, taskId: 'scheduled-task',
    input, plan: arrangement, status: 'preparing', firstEligibleAt: 2000, startDeadline: 5000, startedAt: null, finishedAt: null,
    nextRetryAt: null, error: null, attempts: [], stopReason: null,
    outputRequirements: [{ nodeId: 'report', deliverableId: 'report-file', kind: 'text-contains', value: 'Regional totals' }] }
  await runner.prepare(occurrence)
  const plan = await workPlans.get(scope, occurrence.taskId)
  assert.deepEqual(plan?.nodes.map(node => [node.id, node.subscriptionId, node.dependsOn]), [['research', 'sub-a', []], ['report', 'sub-b', ['research']]])
  assert.deepEqual(plan?.scheduledOrigin?.outputRequirements, occurrence.outputRequirements)
  assert.deepEqual(authorized, ['sub-a', 'sub-b'])
})
