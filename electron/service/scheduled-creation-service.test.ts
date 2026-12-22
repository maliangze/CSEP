import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { captureWechatWorkspace } from '../data/wechat-workspace'
import type { ScheduledSnapshot, EmployeeWorkPlan, ModelScheduledInput } from '../../src/shared/scheduled-tasks'
import { defaultScheduledPermissions, scheduledWebsiteSources } from '../../src/shared/scheduled-tasks'
import { browserWorkspaceSourceUrls } from '../../src/shared/browser-workspace'
import { scheduleInterpretationSchema, scheduledCreationSchema, type ScheduledCreationInterpreterInput, type ScheduledCreationRequest, type ScheduleInterpretation } from '../../src/shared/scheduled-creation'
import { scheduledWechatDeliveryPreview } from '../../src/shared/scheduled-wechat-delivery'
import type { ScheduledRepository } from '../data/scheduled-task-store'
import { WriteChain } from '../data/write-chain'
import { planInputKey } from '../domain/scheduled-task'
import { PiEmployeePlanner } from '../runtime/pi-employee-planner'
import { ScheduledTaskService } from './scheduled-task-service'
import { ScheduledCreationService } from './scheduled-creation-service'
import { AppError } from '../errors/app-error'

const request: ScheduledCreationRequest = {
  requestId: '11111111-1111-4111-8111-111111111111', message: 'Have Researcher create a report every day at nine',
  modelId: 'model', workDir: 'D:/reports', timezone: 'UTC', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' },
}
const interpretation: ScheduleInterpretation = {
  status: 'ready', task: { title: 'Daily report', goal: 'Produce report', deliverables: ['Markdown report'],
    execution: { mode: 'employee', subscriptionId: 'sub' },
    schedule: { kind: 'cron', timezone: 'UTC', localDateTime: null, expression: '0 9 * * *', description: 'Daily at 09:00' } },
  questions: [], reasons: [],
}
const plan: EmployeeWorkPlan = { status: 'ready', objective: 'Report', instruction: 'Produce a report file', expectedOutput: 'Markdown report',
  deliverables: [{ id: 'report', name: 'Report', format: 'md', path: 'report.md', contentOutline: ['Summary'], acceptanceCriteria: ['Readable file'] }] }
const catalog = [{ subscriptionId: 'sub', name: 'Researcher', position: '', functionalCategory: '', description: '', allowedModels: ['model'] }]

function checkpoint() {
  let release!: () => void, started!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  const entered = new Promise<void>(resolve => { started = resolve })
  return { entered, release, async pause() { started(); await wait } }
}

function harness(connectorRevision?: string) {
  let data: ScheduledSnapshot = { definitions: [], occurrences: [] }
  let scope: { memberId: string; enterpriseId: string } | null = { memberId: 'm', enterpriseId: 'e' }
  let now = Date.parse('2026-10-21T08:00:00Z')
  let interpretations = 0, plans = 0, launches = 0
  let interpret: (input: ScheduledCreationInterpreterInput) => Promise<ScheduleInterpretation> = async () => interpretation
  let planner: (input: ModelScheduledInput, employee: unknown, signal: AbortSignal, grantId?: string, report?: import('../../src/shared/scheduled-creation').ReportCorrection) => Promise<EmployeeWorkPlan> = async () => plan
  let validate: () => Promise<void> = async () => undefined
  let fault: 'before-enable' | 'after-enable' | null = null
  const writes = new WriteChain()
  const repository: ScheduledRepository = {
    async read() { return structuredClone(data) },
    update: (_scope, mutate) => writes.run('scope', async () => {
      const snapshot = structuredClone(data), result = mutate(snapshot)
      const enabling = snapshot.creations?.some(item => item.stage === 'completed') && !data.creations?.some(item => item.stage === 'completed')
      if (enabling && fault === 'before-enable') { fault = null; throw new AppError('PERSISTENCE_ERROR') }
      data = snapshot
      if (enabling && fault === 'after-enable') { fault = null; throw new AppError('PERSISTENCE_ERROR') }
      return structuredClone(result)
    }),
  }
  const scopes = { currentScope: () => scope }
  const schedules = new ScheduledTaskService({ repository, scope: scopes, now: () => now, employee: async () => ({}),
    connectorSnapshot: async () => ({ revision: connectorRevision ?? null, catalog: { version: 1, connectors: [] } }),
    authorizeModel: async modelId => { assert.equal(modelId, 'model'); return { subscriptionId: 'sub' } },
    planner: async (...args) => { plans++; return planner(...args) },
    arrangementPlanner: async () => ({ status: 'ready', kind: 'arrangement', title: 'Report', intentAnalysis: null,
      nodes: [{ id: 'work', subscriptionId: 'sub', modelId: 'model', title: 'Report', instruction: plan.instruction,
        expectedOutput: plan.expectedOutput, deliverables: plan.deliverables, dependsOn: [], skillIds: [], requiresUserConfirmation: false }] }),
    runner: { async prepare() {}, async launch() { launches++ }, async inspect() { return { state: 'running' } }, async cancel() {} },
  })
  const make = () => new ScheduledCreationService({ repository, scope: scopes, schedules, now: () => now,
    catalog: async () => catalog, authorize: async () => undefined, validateWorkspace: () => validate(),
    interpret: async input => { interpretations++; return interpret(input) },
  })
  const creation = make()
  return { creation, schedules, repository, make, get data() { return data }, get interpretations() { return interpretations }, get plans() { return plans }, get launches() { return launches },
    setInterpret(value: typeof interpret) { interpret = value }, setPlanner(value: typeof planner) { planner = value },
    setValidate(value: typeof validate) { validate = value }, setScope(value: typeof scope) { scope = value }, advance(value: number) { now = value },
    failEnable(value: typeof fault) { fault = value },
    stop() { creation.stop(); schedules.stop() },
  }
}

test('homepage creation plans and enables without confirmation, then repeated requests never duplicate or re-enable', async () => {
  const h = harness()
  try {
    const first = await h.creation.submit(request)
    assert.equal(first.stage, 'completed')
    assert.equal(h.data.definitions.length, 1)
    assert.equal(h.data.definitions[0].enabled, true)
    assert.ok(h.data.definitions[0].plan)
    assert.match(h.data.definitions[0].input.goal, /Markdown report/)
    assert.equal(h.launches, 0)
    await h.schedules.pause(first.definitionId!, h.data.definitions[0].revision)
    const again = await h.creation.submit(request)
    assert.equal(again.definitionId, first.definitionId)
    assert.equal(h.data.definitions[0].enabled, false)
    assert.equal(h.interpretations, 1)
    assert.equal(h.plans, 1)
    assert.equal(h.data.definitions.length, 1)
  } finally { h.stop() }
})

test('separates an adjacent order instruction and repairs only matching legacy sources on replay', async () => {
  const h = harness()
  const url = 'https://one.example.com/orders'
  const suffix = '中拉取对应的订单信息'
  const goal = `访问 ${url}，拉取对应的订单信息。`
  try {
    const result = await h.creation.submitConversation({ ...request, message: `Researcher 每天在${url}${suffix}` }, {
      signal: new AbortController().signal, receivedAt: Date.parse('2026-10-21T08:00:00Z'),
      conversationId: 'chat', approve: async () => true, candidate: { ...interpretation, task: { ...interpretation.task, goal } },
    })
    assert.equal(result.status, 'created')
    const input = h.data.definitions[0].input
    assert.deepEqual(input.browserSources, [url])
    const old = new URL(url + suffix).href
    const legacy = { ...input, goal, browserSources: [old] }
    assert.deepEqual(scheduledWebsiteSources(legacy), [url])
    assert.deepEqual(legacy.browserSources, [old])
    for (const target of ['https://evil.example.org/orders', url + '/new', url + '?next=other', '无网址']) {
      assert.deepEqual(scheduledWebsiteSources({ ...legacy, goal: target }), [old])
    }
    assert.deepEqual(scheduledWebsiteSources({ ...legacy, browserSources: [] }), [])
  } finally { h.stop() }
})

test('preserves Chinese routes, explicit URL literals, query values and encoded text', () => {
  const root = 'https://one.example.com/'
  for (const path of ['订单中心/订单详情', '高中查询成绩', 'search?q=中拉取对应的订单信息', 'orders' + encodeURIComponent('中拉取订单')]) {
    assert.deepEqual(browserWorkspaceSourceUrls(root + path), [new URL(root + path).href])
  }
  const literal = root + 'orders中拉取订单'
  assert.deepEqual(browserWorkspaceSourceUrls(`“${literal}”`), [new URL(literal).href])
})

test('keeps reviewed website sources across contextual creation rounds', async () => {
  const h = harness()
  const review = { signal: new AbortController().signal, receivedAt: Date.parse('2026-10-21T08:00:00Z'),
    conversationId: 'chat', approve: async () => true }
  try {
    const result = await h.creation.submitConversation({ ...request, message: 'Researcher 请汇总 https://one.example.com/ 和当前网页' }, {
      ...review, browserSource: 'https://merchant.example.org/reports',
      candidate: { ...interpretation, status: 'needs_input', questions: [{ field: 'schedule', question: 'What time?' }] },
    })
    assert.equal(result.status, 'needs_input')
    const draft = h.data.creations![0]!
    const reopened = h.make()
    try {
      const next = await reopened.submitConversation({ ...request, expectedRevision: draft.revision,
        message: '每天早上 9 点' },
      { ...review, candidate: interpretation })
      assert.equal(next.status, 'created')
      assert.deepEqual(h.data.definitions[0]?.input.browserSources,
        ['https://one.example.com/', 'https://merchant.example.org/reports'])
    } finally { reopened.stop() }
  } finally { h.stop() }
})

test('older confirmation drafts recover message URLs and the reviewed page on a clock change', async t => {
  const h = harness()
  t.after(h.stop)
  const review = { signal: new AbortController().signal, conversationId: 'chat', receivedAt: 2000, candidate: interpretation }
  await h.creation.submitConversation({ ...request, message: 'Researcher 请汇总 https://one.example.com/ 和当前网页' },
    { ...review, browserSource: 'https://merchant.example.org/reports', approve: async () => 'timeout' })
  const draft = h.data.creations![0]
  assert.equal(draft.stage, 'needs_confirmation')
  assert.equal(draft.definitionInput, null)
  delete draft.draftBrowserSources
  const result = await h.creation.submitConversation({ ...request, expectedRevision: draft.revision, message: '改成早上 10 点' },
    { ...review, approve: async () => true })
  assert.equal(result.status, 'created')
  assert.deepEqual(h.data.definitions[0].input.browserSources, ['https://one.example.com/', 'https://merchant.example.org/reports'])
})

test('contextual creation keeps user URLs when the scheduling message only refers to earlier text', async t => {
  const h = harness()
  t.after(h.stop)
  const result = await h.creation.submitConversation({ ...request, message: '把这个设成每天 9 点定时任务' }, {
    signal: new AbortController().signal, conversationId: 'chat', receivedAt: 2000, continuation: 'contextual',
    contextSources: [{ id: 'original', content: 'Researcher 请汇总 https://one.example.com/orders', receivedAt: 1000 }],
    candidate: interpretation, approve: async () => true,
  })
  assert.equal(result.status, 'created')
  assert.deepEqual(h.data.definitions[0]?.input.browserSources, ['https://one.example.com/orders'])
})

test('a later clock reply cannot revive sources replaced before confirmation', async t => {
  for (const replaceUrl of [true, false]) {
    const h = harness()
    t.after(h.stop)
    const review = { signal: new AbortController().signal, conversationId: 'chat', receivedAt: 2000, approve: async () => true }
    const ask = { ...interpretation, status: 'needs_input' as const, questions: [{ field: 'schedule' as const, question: 'When?' }] }
    await h.creation.submitConversation({ ...request, message: 'Researcher 请汇总 https://one.example.com/ 和当前网页' },
      { ...review, browserSource: 'https://merchant.example.org/reports', candidate: ask })
    const task = replaceUrl ? interpretation.task : { ...interpretation.task, goal: 'Prepare a local summary' }
    await h.creation.submitConversation({ ...request, expectedRevision: h.data.creations![0].revision,
      message: replaceUrl ? '换到 https://two.example.com/ 和 https://two.example.com/download' : '改为本地汇总' },
    { ...review, candidate: { ...ask, task } })
    const result = await h.creation.submitConversation({ ...request, expectedRevision: h.data.creations![0].revision,
      message: '每天早上 9 点' }, { ...review, candidate: { ...interpretation, task } })
    assert.equal(result.status, 'created')
    assert.deepEqual(h.data.definitions[0]?.input.browserSources,
      replaceUrl ? ['https://two.example.com/', 'https://two.example.com/download'] : undefined)
  }
})

test('unreviewed homepage goals save only the original user WeChat request and preserve it on resume', async t => {
  for (const explicit of [false, true]) {
    const h = harness()
    t.after(h.stop)
    h.setInterpret(async () => ({ ...interpretation, task: { ...interpretation.task, goal: '生成日报，把摘要发到绑定微信。' } }))
    const result = await h.creation.submit({ ...request, message: explicit ? `${request.message}. Send "Report ready" to my WeChat.` : request.message })
    assert.equal(result.stage, 'completed', result.interpretation?.questions.map(item => item.question).join('; ') || result.error || undefined)
    const expected = explicit ? { text: { literal: 'Report ready' } } : undefined
    let definition = h.data.definitions[0]!
    assert.deepEqual(definition.wechatIntent, expected)
    definition = await h.schedules.pause(definition.id, definition.revision)
    definition = await h.schedules.confirm(definition.id, definition.revision)
    assert.deepEqual(definition.wechatIntent, expected)
  }
})

test('manual commands cannot interfere with automatic planning or enabling', async () => {
  const h = harness()
  const planning = checkpoint(), enabling = checkpoint()
  h.setPlanner(async () => { await planning.pause(); return plan })
  let validations = 0
  h.setValidate(async () => { if (++validations === 2) await enabling.pause() })
  const result = h.creation.submit(request)
  try {
    await Promise.race([planning.entered, result.then(() => assert.fail('planning checkpoint not reached'))])
    const draft = h.data.definitions[0]
    assert.equal(h.data.creations?.[0].stage, 'planning')
    await assert.rejects(h.schedules.plan(draft.id, draft.revision), { code: 'INVALID_STATE' })
    await assert.rejects(h.schedules.edit(draft.id, draft.revision, draft.input), { code: 'INVALID_STATE' })
    await assert.rejects(h.schedules.pause(draft.id, draft.revision, true), { code: 'INVALID_STATE' })
    planning.release()
    await Promise.race([enabling.entered, result.then(() => assert.fail('enable checkpoint not reached'))])
    const planned = h.data.definitions[0]
    assert.ok(planned.plan)
    await assert.rejects(h.schedules.confirm(planned.id, planned.revision), { code: 'INVALID_STATE' })
    enabling.release()
    assert.equal((await result).stage, 'completed')
    assert.equal(h.data.definitions[0].enabled, true)
    assert.equal(h.plans, 1)
  } finally { planning.release(); enabling.release(); h.stop() }
})

test('a general report borrows model authorization and enables without binding an employee', async () => {
  const h = harness()
  try {
    h.setInterpret(async () => ({ ...interpretation, task: { ...interpretation.task, execution: { mode: 'general', subscriptionId: null } } }))
    const result = await h.creation.submit({ ...request, message: 'Every day at nine create a report' })
    assert.equal(result.stage, 'completed')
    assert.equal(h.plans, 1)
    assert.equal(h.data.definitions[0].enabled, true)
    assert.equal(h.data.definitions[0].input.mode, 'general')
    assert.equal(h.data.definitions[0].input.subscriptionId, undefined)
  } finally { h.stop() }
})

test('conversation plans a scheduled report and send before checking authorization on enable', async () => {
  const h = harness()
  const goal = '读取钉钉 AI 表格「销售1」，生成统计文档，再发给胡锐。'
  const workPlan: EmployeeWorkPlan = { ...plan, requiredConnectors: ['dingtalk'], instruction: `${goal} 执行时检查连接和权限，唯一匹配表格和收件人后再操作；条件不满足则记录未执行。` }
  const candidate: ScheduleInterpretation = { ...interpretation, task: { ...interpretation.task, goal,
    deliverables: ['销售1统计文档', '发给胡锐并记录发送结果'], execution: { mode: 'general', subscriptionId: null } } }
  let confirmations = 0, corrections = 0
  const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
    createWorker: options => ({
      async run() {
        assert.equal(options.context.disableTools, true)
        assert.ok(options.context.fixedSystemPrompt?.includes(goal))
        assert.match(options.context.fixedSystemPrompt ?? '', /启用或实际执行时核验外部连接器的授权/)
        const correction = await options.onResponseSettled?.({ text: JSON.stringify({ status: 'blocked', reasons: ['当前未提供已连接且获授权的钉钉业务工具。'] }), stopReason: 'stop' })
        assert.match(correction?.continueWith ?? '', /permission, tool availability and target checks in the execution instructions/)
        corrections++
        assert.equal(await options.onResponseSettled?.({ text: JSON.stringify(workPlan), stopReason: 'stop' }), undefined)
      }, async abort() {}, async dispose() {},
    }),
  })
  const signal = new AbortController().signal
  h.setPlanner((...args) => planner.plan(...args))
  try {
    const receipt = await h.creation.submitConversation({ ...request, message: `每天九点${goal}` }, {
      candidate, conversationId: 'chat', receivedAt: Date.parse('2026-10-21T08:00Z'), signal,
      approve: async input => { confirmations++; assert.ok(input.goal.includes(goal)); return true },
    })
    assert.equal(receipt.status, 'failed')
    assert.match('message' in receipt ? receipt.message : '', /当前账号在此客户端没有可用的钉钉授权/)
    assert.equal(confirmations, 1)
    assert.equal(corrections, 1)
    assert.equal(h.interpretations, 0)
    assert.equal(h.launches, 0)
    assert.equal(h.data.definitions[0].enabled, false)
    assert.equal(h.data.definitions[0].connectorRevision, undefined)
    assert.deepEqual(h.data.definitions[0].plan, workPlan)
  } finally { h.stop() }
})

test('conversation review and saved schedule agree on sending the generated file, not its body', async () => {
  const h = harness()
  const goal = '在计划时间生成一份 Markdown 文档，正文仅为“测试”，保存为可发送的文件，然后将该文件发送到用户绑定的微信。仅在文件保存成功且发送工具返回 sent=true 后报告已发送。'
  const candidate: ScheduleInterpretation = { ...interpretation, task: { ...interpretation.task, goal,
    execution: { mode: 'general', subscriptionId: null },
    schedule: { kind: 'once', timezone: 'Asia/Shanghai', localDateTime: '2026-10-21T16:37', expression: null, description: null },
    deliverables: ['一份正文为“测试”的 Markdown 文档文件，并发送该文件到绑定微信'] } }
  h.setPlanner(async () => ({ ...plan, deliverables: [{ ...plan.deliverables[0]!, id: 'test-markdown', path: '测试.md' }] }))
  let reviewedGoal: string | undefined
  try {
    const receipt = await h.creation.submitConversation({ ...request, message: '在今天16:37生成一份文档，正文内容为“测试”，将文档保存为可发送的文件，并将该文件发送到微信。' }, {
      candidate, conversationId: 'chat', receivedAt: Date.parse('2026-10-21T08:00Z'), signal: new AbortController().signal,
      approve: async input => { reviewedGoal = input.goal; assert.equal(scheduledWechatDeliveryPreview(input.goal), '发送到绑定微信：一份成果文件'); return true },
    })
    assert.equal(receipt.status, 'created', 'message' in receipt ? receipt.message : undefined)
    const definition = h.data.definitions[0]!
    assert.equal(definition.enabled, true)
    assert.equal(definition.input.goal, reviewedGoal)
    assert.deepEqual(definition.wechatIntent, { file: { single: true } })
  } finally { h.stop() }
})

test('an extra receipt file cannot turn single-file approval into a send, and retry replaces an older ambiguous plan', async () => {
  const h = harness()
  const message = '在今天16:37生成一份文档，正文内容为“测试”，将文档保存为可发送的文件，并将该文件发送到微信。'
  const document = { ...plan.deliverables[0]!, id: 'document', path: '测试.md' }
  const receiptFile = { ...document, id: 'send-result', path: '发送结果.md' }
  const ambiguousPlan = { ...plan, deliverables: [document, receiptFile] }
  const candidate: ScheduleInterpretation = { ...interpretation, task: { ...interpretation.task,
    goal: '生成一份 Markdown 文档并将该文件发送到用户绑定的微信。', deliverables: ['可发送的 Markdown 文件', '微信文件发送结果'],
    execution: { mode: 'general', subscriptionId: null },
    schedule: { kind: 'once', timezone: 'Asia/Shanghai', localDateTime: '2026-10-21T16:37', expression: null, description: null } } }
  h.setPlanner(async () => ambiguousPlan)
  try {
    const receipt = await h.creation.submitConversation({ ...request, message }, {
      candidate, conversationId: 'chat', receivedAt: Date.parse('2026-10-21T08:00Z'), signal: new AbortController().signal,
      approve: async () => true,
    })
    assert.equal(receipt.status, 'failed')
    assert.match('message' in receipt ? receipt.message : '', /只获准发送一份文件.*多个匹配项.*任务未启用/)
    const draft = h.data.creations![0]!
    const failed = h.data.definitions[0]!
    assert.equal(failed.enabled, false)
    assert.equal(failed.nextRunAt, null)
    assert.equal(failed.plan, null)
    assert.equal(failed.wechatIntent, undefined)
    // Older clients saved the ambiguous plan before failing to enable.
    await h.repository.update({ memberId: 'm', enterpriseId: 'e' }, data => {
      const item = data.definitions[0]!
      Object.assign(item, { plan: ambiguousPlan, planInputKey: planInputKey(item.input) })
    })
    await assert.rejects(h.schedules.confirm(failed.id, failed.revision), /多个匹配项/)
    h.setPlanner(async () => ({ ...plan, deliverables: [document] }))
    const repaired = await h.creation.submit({ ...draft.request, requestId: draft.id, expectedRevision: draft.revision, resumeFromProgress: 'retry' })
    assert.equal(repaired.stage, 'completed')
    assert.equal(h.plans, 2)
    assert.equal(h.data.definitions.length, 1)
    assert.equal(h.data.definitions[0]!.id, failed.id)
    assert.equal(h.data.definitions[0]!.enabled, true)
    assert.deepEqual(h.data.definitions[0]!.wechatIntent, { file: { single: true } })
    const repairedPlan = h.data.definitions[0]!.plan
    assert.ok(repairedPlan && repairedPlan.kind !== 'arrangement')
    assert.deepEqual(repairedPlan.deliverables, [document])
    assert.equal(h.launches, 0)
  } finally { h.stop() }
})

test('a named WeChat file allows separate requested outputs but still requires the exact file', async () => {
  const message = '每天九点生成文档和单独的回执文件，将“测试.md”文件发送到用户绑定的微信。'
  const document = { ...plan.deliverables[0]!, id: 'document', path: '测试.md' }
  const receiptFile = { ...document, id: 'receipt', path: '回执.md' }
  for (const included of [true, false]) {
    const h = harness()
    h.setInterpret(async () => ({ ...interpretation, task: { ...interpretation.task,
      goal: message, deliverables: ['测试文档', '单独的回执文件'], execution: { mode: 'general', subscriptionId: null } } }))
    h.setPlanner(async () => ({ ...plan, deliverables: included ? [document, receiptFile] : [receiptFile] }))
    try {
      const record = await h.creation.submit({ ...request, message })
      assert.equal(record.stage, included ? 'completed' : 'failed', record.error ?? '')
      const saved = h.data.definitions[0]!
      assert.equal(saved.enabled, included)
      if (included) assert.deepEqual(saved.wechatIntent, { file: { single: true, name: '测试.md' } })
      else assert.match(record.error ?? '', /没有匹配微信发送要求的文件.*任务未启用/)
    } finally { h.stop() }
  }
})

test('a revoked parser subscription is not replaced by another employee with the same model', async () => {
  const h = harness()
  try {
    const record = await h.creation.submit({ ...request, parserSubscriptionId: 'revoked' })
    assert.equal(record.stage, 'failed')
    assert.equal(h.interpretations, 0)
    assert.equal(h.data.definitions.length, 0)
  } finally { h.stop() }
})

test('explicit homepage execution overrides inferred execution without rewriting the description', async t => {
  for (const execution of [{ mode: 'employee', subscriptionId: 'sub' }, { mode: 'auto' }, { mode: 'general' }] as const) {
    const h = harness()
    t.after(h.stop)
    const message = 'Create a report every morning'
    h.setInterpret(async input => {
      assert.deepEqual(input.execution, execution)
      assert.deepEqual(input.messages.map(item => item.content), [message])
      return { ...interpretation, task: { ...interpretation.task,
        execution: execution.mode === 'employee' ? { mode: 'employee', subscriptionId: 'invented' } : interpretation.task.execution } }
    })
    const result = await h.creation.submit({ ...request, message, execution })
    assert.equal(result.stage, 'completed', result.error ?? undefined)
    assert.deepEqual(scheduledCreationSchema.parse(result).request.execution, execution)
    const saved = h.data.definitions[0]
    assert.equal(saved.enabled, true)
    assert.equal(saved.input.mode, execution.mode)
    assert.equal(saved.input.subscriptionId, execution.mode === 'general' ? undefined : 'sub')
    assert.equal(saved.plan?.kind === 'arrangement', execution.mode === 'auto')
  }
})

test('explicit employee selection fails before interpretation if the employee or model is not authorized', async t => {
  for (const [subscriptionId, modelId] of [['revoked', 'model'], ['sub', 'unsupported']]) {
    const h = harness()
    t.after(h.stop)
    const result = await h.creation.submit({ ...request, modelId, execution: { mode: 'employee', subscriptionId } })
    assert.equal(result.stage, 'failed')
    assert.equal(h.interpretations, 0)
    assert.equal(h.data.definitions.length, 0)
  }
})

test('homepage supplementation and checkpoint retry keep the explicitly selected executor', async t => {
  const h = harness()
  t.after(h.stop)
  const execution = { mode: 'auto' } as const
  h.setInterpret(async () => ({ ...interpretation, status: 'needs_input', questions: [{ field: 'schedule', question: 'What time?' }] }))
  const initial = await h.creation.submit({ ...request, execution, message: 'Write a daily report' })
  assert.equal(initial.stage, 'needs_input')
  assert.equal(initial.interpretation?.task.execution.mode, 'auto')
  h.setInterpret(async input => { assert.deepEqual(input.execution, execution); return interpretation })
  h.failEnable('before-enable')
  const failed = await h.creation.submit({ ...initial.request, requestId: initial.id, expectedRevision: initial.revision,
    resumeFromProgress: 'supplement', message: 'Nine every morning' })
  assert.equal(failed.stage, 'failed')
  const recovered = h.make()
  t.after(() => recovered.stop())
  const result = await recovered.submit({ ...failed.request, requestId: failed.id, expectedRevision: failed.revision, resumeFromProgress: 'retry' })
  assert.equal(result.stage, 'completed', result.error ?? undefined)
  assert.equal(result.messages.length, 2)
  assert.equal(h.interpretations, 2)
  assert.equal(h.data.definitions[0].plan?.kind, 'arrangement')
  assert.equal(h.data.definitions[0].enabled, true)
})

test('an invented assignee or collaboration quotation does not enable work', async () => {
  for (const execution of [interpretation.task.execution, { mode: 'auto', subscriptionId: null, collaborationRequest: 'Use two employees' } as const]) {
    const h = harness()
    try {
      h.setInterpret(async () => ({ ...interpretation, task: { ...interpretation.task, execution } }))
      const record = await h.creation.submit({ ...request, message: 'Every day at nine create a report' })
      assert.equal(record.stage, 'needs_input')
      assert.equal(record.interpretation?.questions[0].field, 'execution')
      assert.equal(h.data.definitions.length, 0)
    } finally { h.stop() }
  }
})

test('blank file creation uses the general assistant; legacy interpretations are read-only', async () => {
  const h = harness()
  try {
    h.setInterpret(async () => ({ ...interpretation, task: { ...interpretation.task, goal: 'Create one empty file', deliverables: ['record.txt'], execution: { mode: 'general', subscriptionId: null } } }))
    const result = await h.creation.submit({ ...request, message: 'Create an empty record.txt daily at nine' })
    assert.equal(result.stage, 'completed')
    const input = h.data.definitions[0].input
    assert.equal(input.mode, 'general')
    assert.match(input.goal, /Create one empty file[\s\S]*record\.txt/)
    assert.equal(input.subscriptionId, undefined)
    assert.equal(input.modelId, 'model')
    assert.equal(h.plans, 1)
    const legacy = { ...result.interpretation, task: { ...result.interpretation!.task,
      execution: { mode: 'empty-text', subscriptionId: null, emptyText: { naming: 'fixed', filename: 'record.txt' } } } }
    assert.equal(scheduleInterpretationSchema.safeParse(legacy).success, false)
    assert.equal(scheduledCreationSchema.parse({ ...result, interpretation: legacy }).interpretation?.task.execution.mode, 'empty-text')
  } finally { h.stop() }
})

test('deleting completed creation progress preserves scheduling and prevents replay from enabling again', async () => {
  const h = harness()
  try {
    const created = await h.creation.submit(request)
    const before = await h.schedules.list()
    await assert.rejects(h.creation.deleteRecord(created.id, created.revision - 1), { code: 'DRAFT_REVISION_CONFLICT' })
    const deleted = await h.creation.deleteRecord(created.id, created.revision)
    assert.equal(deleted.deleted, true)
    assert.equal(deleted.revision, created.revision + 1)
    assert.deepEqual(await h.creation.deleteRecord(created.id, created.revision), deleted)
    const after = await h.schedules.list()
    assert.deepEqual(after.definitions, before.definitions)
    assert.deepEqual(after.occurrences, before.occurrences)
    assert.deepEqual(after.creations, [deleted])
    assert.deepEqual(await h.make().submit(request), deleted)
    assert.equal(h.interpretations, 1)
    assert.equal(h.plans, 1)
  } finally { h.stop() }
})

test('failed progress requires cancellation before deletion and cannot be restored by a replay', async () => {
  const h = harness()
  try {
    h.setInterpret(async () => { throw Error('interpretation failed') })
    const failed = await h.creation.submit(request)
    assert.equal(failed.stage, 'failed')
    await assert.rejects(h.creation.deleteRecord(failed.id, failed.revision), { code: 'INVALID_STATE' })
    const cancelled = await h.creation.cancel(failed.id, failed.revision)
    const deleted = await h.creation.deleteRecord(cancelled.id, cancelled.revision)
    assert.deepEqual(await h.make().submit(request), deleted)
    await assert.rejects(h.creation.submit({ ...request, message: 'A new instruction', expectedRevision: deleted.revision }), { code: 'INVALID_STATE' })
    assert.equal(h.interpretations, 1)
    assert.deepEqual(h.data.definitions, [])
  } finally { h.stop() }
})

test('creation progress awaiting input or adjustment cannot be deleted before cancellation', async () => {
  const outcomes: ScheduleInterpretation[] = [
    { ...interpretation, status: 'needs_input', questions: [{ field: 'schedule', question: 'What time?' }] },
    { ...interpretation, status: 'blocked', reasons: [{ code: 'UNSUPPORTED_SCHEDULE', message: 'Choose a supported schedule.' }] },
  ]
  for (const outcome of outcomes) {
    const h = harness()
    try {
      h.setInterpret(async () => outcome)
      const record = await h.creation.submit(request)
      assert.equal(record.stage, outcome.status)
      await assert.rejects(h.creation.deleteRecord(record.id, record.revision), { code: 'INVALID_STATE' })
      assert.deepEqual(h.data.creations, [record])
      const cancelled = await h.creation.cancel(record.id, record.revision)
      assert.equal((await h.creation.deleteRecord(cancelled.id, cancelled.revision)).deleted, true)
    } finally { h.stop() }
  }
})

test('a conversation schedule is not saved or enabled before approval, and a replay returns the same receipt', async () => {
  const h = harness()
  let approvals = 0
  const receivedAt = Date.parse('2026-10-21T07:30:00Z')
  h.setInterpret(async input => {
    assert.equal(input.fromConversation, true)
    assert.equal(input.messages[0].receivedAt, receivedAt)
    return { ...interpretation, task: { ...interpretation.task,
      dataRange: { kind: 'rolling', hours: 24, basis: 'reference' } } }
  })
  const review = { signal: new AbortController().signal, receivedAt, approve: async (input: import('../../src/shared/scheduled-tasks').ScheduleInput) => {
    approvals++
    assert.equal(input.scheduledAt, Date.parse('2026-10-21T09:00:00Z'))
    assert.deepEqual(input.dataRange, { kind: 'rolling', hours: 24, basis: 'reference' })
    assert.equal(h.data.definitions.length, 0)
    assert.equal(h.plans, 0)
    return true
  } }
  try {
    const receipt = await h.creation.submitConversation(request, review)
    assert.equal(receipt.status, 'created')
    assert.equal(h.data.definitions[0].enabled, true)
    assert.deepEqual(h.data.definitions[0].input.dataRange, { kind: 'rolling', hours: 24, basis: 'reference' })
    assert.equal(h.launches, 0)
    const reopened = h.make()
    try { assert.deepEqual(await reopened.submitConversation(request, review), receipt) } finally { reopened.stop() }
    assert.equal(approvals, 1)
    assert.equal(h.data.definitions.length, 1)
  } finally { h.stop() }
})

test('a ready conversation proposal cannot omit explicit client image counts from the original user turn', async t => {
  const h = harness()
  t.after(() => h.stop())
  const receipt = await h.creation.submitConversation({ ...request,
    message: '每天九点交付两份 Markdown。按参考图编辑深蓝风公众号封面1张，由客户端保存交付；生成内文图3张，由客户端保存交付。',
  }, { signal: new AbortController().signal, receivedAt: Date.parse('2026-10-21T08:00:00Z'), candidate: interpretation,
    approve: async () => assert.fail('incomplete image counts must not reach confirmation'),
  })
  assert.equal(receipt.status, 'needs_input')
  assert.ok('message' in receipt && receipt.message.includes('各需交付几张'))
  assert.equal(h.interpretations, 0)
  assert.equal(h.plans, 0)
  assert.equal(h.data.definitions.length, 0)
})

for (const localOnly of [true, false]) for (const fullAccess of [true, false]) test(`WeChat confirmation preserves the workspace grant (local-only: ${localOnly}, full access: ${fullAccess})`, async t => {
  const temp = resolve(tmpdir())
  const root = await mkdtemp(join(temp, 'csep-wechat-schedule-'))
  assert.equal(dirname(resolve(root)), temp)
  t.after(() => rm(root, { recursive: true, force: true }))
  const appDir = join(root, 'client-data'), workspace = join(root, 'workspace')
  await mkdir(appDir); await mkdir(workspace)
  const location = await captureWechatWorkspace(workspace, appDir)
  const h = harness('active-desktop-connection')
  t.after(() => h.stop())
  h.setInterpret(async () => localOnly ? { ...interpretation, task: { ...interpretation.task, execution: { mode: 'general', subscriptionId: null } } } : interpretation)
  const permissions = fullAccess ? defaultScheduledPermissions : request.permissions
  const submission = { ...request, workDir: location.path, message: localOnly ? '每天九点生成本地报告' : request.message, permissions }
  const grant = localOnly ? 'localWorkspaceIdentity' : 'workspaceIdentity'
  const review = { signal: new AbortController().signal, receivedAt: Date.parse('2026-10-21T08:00:00Z'), [grant]: location.identity }
  const receipt = await h.creation.submitConversation(submission, { ...review, approve: async input => {
    assert.equal(input[grant], location.identity)
    assert.equal(input.mode, localOnly ? 'general' : 'employee')
    assert.equal(input.workDir, location.path)
    assert.deepEqual(input.permissions, permissions)
    assert.equal(h.data.definitions.length, 0)
    return true
  } })
  assert.equal(receipt.status, 'created')
  assert.equal(h.data.definitions[0].connectorRevision, localOnly ? null : 'active-desktop-connection')
  assert.equal(h.data.definitions[0].input[grant], location.identity)
  const original = h.data.definitions[0]
  const { localWorkspaceIdentity: _localIdentity, workspaceIdentity: _identity, ...desktopEdit } = original.input
  const edited = await h.schedules.edit(original.id, original.revision, { ...desktopEdit, name: 'Updated schedule' })
  assert.equal(edited.input[grant], location.identity)
  assert.deepEqual(edited.input.permissions, permissions)
  await assert.rejects(h.schedules.edit(edited.id, edited.revision, { ...desktopEdit, workDir: root }), /不能切换/u)
  const denied = await h.creation.submitConversation({ ...submission, requestId: '33333333-3333-4333-8333-333333333333' }, { ...review, approve: async () => false })
  assert.equal(denied.status, 'cancelled')
  const draft = h.data.creations?.find(item => item.id === '33333333-3333-4333-8333-333333333333')
  assert.ok(draft)
  await assert.rejects(h.creation.submit({ ...draft.request, requestId: draft.id, expectedRevision: draft.revision, resumeFromProgress: 'retry' }))
  const changed = await h.creation.submitConversation({ ...submission, requestId: '22222222-2222-4222-8222-222222222222' }, { ...review,
    approve: async () => { await rename(workspace, join(root, 'previous')); await mkdir(workspace); return true },
  }).catch(() => null)
  assert.notEqual(changed?.status, 'created')
  assert.equal(h.data.definitions.length, 1)
})

for (const startsInWechat of [true, false]) test(`a shared schedule draft can be confirmed from the other entry (started in WeChat: ${startsInWechat})`, async t => {
  const temp = resolve(tmpdir())
  const root = await mkdtemp(join(temp, 'csep-shared-schedule-draft-'))
  assert.equal(dirname(resolve(root)), temp)
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'work'), appDir = join(root, 'app')
  await mkdir(workspace); await mkdir(appDir)
  const location = await captureWechatWorkspace(workspace, appDir)
  const h = harness('active-desktop-connection')
  t.after(() => h.stop())
  const submission = { ...request, workDir: location.path }
  const context = { signal: new AbortController().signal, receivedAt: Date.parse('2026-10-21T08:00:00Z'), conversationId: 'chat' }
  const grant = { workspaceIdentity: location.identity }
  const pending = await h.creation.submitConversation(submission, { ...context, ...(startsInWechat ? grant : {}), approve: async () => 'dismissed' })
  assert.equal(pending.status, 'needs_confirmation')
  assert.equal(h.data.definitions.length, 0)
  const saved = h.data.creations![0]!
  if (startsInWechat) {
    await assert.rejects(h.creation.submit({ ...saved.request, requestId: saved.id, expectedRevision: saved.revision, resumeFromProgress: 'retry' }), { code: 'INVALID_STATE' })
    assert.equal(h.data.definitions.length, 0)
  }
  const resumed = await h.creation.submitConversation({ ...submission, requestId: '22222222-2222-4222-8222-222222222222', message: '重新发起确认，并把时间改为14:13' }, {
    ...context, ...(!startsInWechat ? grant : {}), continuation: 'review', approve: async input => {
      assert.equal(input.workspaceIdentity, location.identity)
      assert.equal(input.localWorkspaceIdentity, undefined)
      assert.equal(input.recurrence?.frequency === 'cron' && input.recurrence.expression, '13 14 * * *')
      return true
    },
  })
  assert.equal(resumed.status, 'created')
  assert.equal(h.data.creations?.length, 1)
  assert.equal(h.data.creations![0]!.workspaceIdentity, location.identity)
  assert.equal(h.data.definitions.length, 1)
  assert.equal(h.data.definitions[0]!.connectorRevision, 'active-desktop-connection')
})

test('a conversation schedule cannot substitute a workspace delivery for an explicitly requested Windows destination', async () => {
  const h = harness()
  try {
    const result = await h.creation.submitConversation({ ...request, message: String.raw`每天九点在 C:\Users\demo\Desktop 创建报告` }, {
      signal: new AbortController().signal, receivedAt: Date.parse('2026-10-21T08:00:00Z'),
      approve: async () => assert.fail('an unsupported destination cannot be offered for confirmation'),
    })
    assert.equal(result.status, 'blocked')
    assert.match(result.status === 'blocked' ? result.message : '', /不允许访问指定路径/)
    assert.equal(h.data.definitions.length, 0)
    assert.equal(h.plans, 0)
  } finally { h.stop() }
})

test('a conversation schedule can deliver to a relative path and include a Windows path as literal text', async () => {
  const h = harness()
  try {
    const result = await h.creation.submitConversation({ ...request, message: String.raw`请 Researcher 每天九点生成报告，保存到 deliverables/report.md，内容引用 C:\example\file.txt` }, {
      signal: new AbortController().signal, receivedAt: Date.parse('2026-10-21T08:00:00Z'), approve: async () => true,
    })
    assert.equal(result.status, 'created')
    assert.equal(h.data.definitions.length, 1)
  } finally { h.stop() }
})

test('a confirmed conversation keeps the explicit workspace destination omitted by its interpretation', async t => {
  const h = harness()
  t.after(() => h.stop())
  h.setPlanner(async value => {
    assert.doesNotMatch(value.goal, /D:\/reports\/archive/)
    assert.match(value.goal, /客户端验收后发布/)
    return plan
  })
  const receipt = await h.creation.submitConversation({ ...request, message: '请 Researcher 每天九点生成报告，保存到「D:/reports/archive」。' }, {
    signal: new AbortController().signal, receivedAt: Date.parse('2026-10-21T08:00:00Z'), approve: async input => {
      assert.match(input.goal, /保存到「D:\/reports\/archive」/)
      assert.deepEqual(input.permissions, request.permissions)
      return true
    },
  })
  assert.equal(receipt.status, 'created')
  assert.equal(h.data.definitions[0]!.input.outputDirectory, undefined)
  assert.match(h.data.definitions[0]!.input.goal, /保存到「D:\/reports\/archive」/)
})

test('confirming an every-minute conversation schedule after the preview remains valid', async () => {
  const h = harness()
  const receivedAt = Date.parse('2026-11-23T05:26:47Z')
  const previewAt = Date.parse('2026-11-23T05:27:00Z')
  const savedAt = Date.parse('2026-11-23T05:28:00Z')
  const nextRunAt = Date.parse('2026-11-23T05:29:00Z')
  h.advance(receivedAt)
  h.setInterpret(async () => ({ ...interpretation, task: { ...interpretation.task,
    schedule: { ...interpretation.task.schedule, timezone: 'Asia/Shanghai', expression: '* * * * *', description: '每分钟' } } }))
  h.setPlanner(async () => {
    assert.equal(h.data.definitions[0].enabled, false)
    assert.equal(h.data.definitions[0].input.scheduledAt, savedAt)
    assert.deepEqual(h.data.creations?.[0].definitionInput, h.data.definitions[0].input)
    h.advance(savedAt + 12000)
    return plan
  })
  let approvals = 0
  const review = { receivedAt, signal: new AbortController().signal, approve: async (input: import('../../src/shared/scheduled-tasks').ScheduleInput) => {
    approvals++
    assert.equal(input.scheduledAt, previewAt)
    assert.equal(h.data.definitions.length, 0)
    h.advance(previewAt + 22000)
    return true
  } }
  try {
    const submission = { ...request, message: '请 Researcher 每分钟生成简报', timezone: 'Asia/Shanghai' }
    const receipt = await h.creation.submitConversation(submission, review)
    assert.equal(receipt.status, 'created')
    assert.equal(h.data.definitions[0].enabled, true)
    assert.equal(h.data.definitions[0].nextRunAt, nextRunAt)
    assert.equal(receipt.status === 'created' && receipt.nextRunAt, nextRunAt)
    assert.equal(h.launches, 0)
    assert.deepEqual(await h.creation.submitConversation(submission, review), receipt)
    assert.equal(approvals, 1)
    assert.equal(h.data.definitions.length, 1)
  } finally { h.stop() }
})

test('denied, stale, and unclear conversation requests cannot enable a schedule', async () => {
  for (const scenario of ['denied', 'aborted', 'clarify'] as const) {
    const h = harness()
    const controller = new AbortController()
    if (scenario === 'clarify') h.setInterpret(async () => ({ ...interpretation, status: 'needs_input', questions: [{ field: 'schedule', question: 'When should it start?' }] }))
    try {
      const receipt = await h.creation.submitConversation(request, { signal: controller.signal, receivedAt: Date.now(), approve: async () => {
        assert.notEqual(scenario, 'clarify')
        if (scenario === 'aborted') controller.abort()
        return scenario === 'aborted'
      } })
      assert.equal(receipt.status, scenario === 'denied' ? 'cancelled' : scenario === 'clarify' ? 'needs_input' : 'failed')
      assert.equal(h.data.definitions.length, 0)
      await assert.rejects(h.creation.submit({ ...request, expectedRevision: h.data.creations?.[0].revision }), { code: 'INVALID_STATE' })
    } finally { h.stop() }
  }
})

test('legacy cancellation is reissued as a new draft only from verified same-conversation user text', async () => {
  const h = harness()
  const signal = new AbortController().signal, receivedAt = Date.parse('2026-10-21T08:00:00Z')
  const retry = { ...request, requestId: '22222222-2222-4222-8222-222222222222', message: '重新发起确认，并把时间改为14:13' }
  const review = { signal, receivedAt, conversationId: 'chat', continuation: 'review' as const }
  try {
    const old = await h.creation.submitConversation(request, { signal, receivedAt, approve: async () => false })
    assert.equal(old.status, 'cancelled')
    const previous = structuredClone(h.data.creations![0])
    const forbidden = async () => assert.fail('unverified history must not request approval')
    assert.equal((await h.creation.submitConversation(retry, { ...review, approve: forbidden })).status, 'blocked')
    assert.equal((await h.creation.submitConversation(retry, { ...review, approve: forbidden,
      legacySources: new Map([[request.requestId, `> ${request.message}`]]) })).status, 'blocked')
    h.setInterpret(async input => {
      assert.deepEqual(input.messages.map(item => item.content), [request.message])
      return interpretation
    })
    const next = await h.creation.submitConversation(retry, { ...review, legacySources: new Map([[request.requestId, request.message]]),
      approve: async input => { assert.equal(input.recurrence?.frequency === 'cron' && input.recurrence.expression, '13 14 * * *'); return 'timeout' } })
    assert.equal(next.status, 'needs_confirmation')
    assert.deepEqual(h.data.creations![0], previous)
    assert.equal(h.data.creations![1].reissuedFrom, previous.id)
    assert.notEqual(next.draft.id, previous.id)
    const action = { kind: 'discard' as const, draft: next.draft }
    const discard = { ...retry, requestId: '33333333-3333-4333-8333-333333333333', message: '放弃定时草稿' }
    assert.equal((await h.creation.submitConversation(discard, { signal, receivedAt, conversationId: 'other', draftAction: action, approve: forbidden })).status, 'blocked')
    assert.equal((await h.creation.submitConversation(discard, { signal, receivedAt, conversationId: 'chat', draftAction: action, approve: forbidden })).status, 'discarded')
    assert.equal(await h.creation.hasConversationDrafts('chat'), false)
    assert.deepEqual(h.data.definitions, [])
  } finally { h.stop() }
})

test('restart selects only verified discarded drafts, with precedence for the immediately preceding discard', async () => {
  const h = harness()
  const signal = new AbortController().signal, receivedAt = Date.parse('2026-10-21T08:00:00Z')
  const context = { signal, receivedAt, conversationId: 'chat' }
  const ids = ['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444']
  const command = { ...request, requestId: ids[2]!, message: '重启这个草稿，并把时间改为17:15' }
  const forbidden = async () => assert.fail('no approval is allowed without a verified target')
  try {
    const createDiscarded = async (requestId: string, conversationId: string, title: string) => {
      const result = await h.creation.submitConversation({ ...request, requestId }, { ...context, conversationId,
        candidate: { ...interpretation, task: { ...interpretation.task, title } }, approve: async () => 'dismissed' })
      assert.equal(result.status, 'needs_confirmation')
      const discarded = await h.creation.submitConversation(command, { ...context, conversationId, approve: forbidden,
        draftAction: { kind: 'discard', draft: result.draft } })
      assert.equal(discarded.status, 'discarded')
      return discarded.draft
    }
    const first = await createDiscarded(request.requestId, 'chat', 'First report')
    const second = await createDiscarded(ids[0]!, 'chat', 'Second report')
    const unrelated = await createDiscarded(ids[1]!, 'other-chat', 'Other report')
    const restart = { ...context, continuation: 'restart' as const, approve: forbidden }
    const before = structuredClone(h.data)
    const choice = await h.creation.submitConversation(command, restart)
    assert.equal(choice.status, 'choose_draft')
    assert.deepEqual(choice.drafts.map(item => item.draft), [first, second])
    assert.equal(choice.time, '17:15')
    for (const precedingDiscard of [unrelated, { ...second, revision: second.revision - 1 }]) {
      assert.equal((await h.creation.submitConversation(command, { ...restart, precedingDiscard })).status, 'blocked')
    }
    assert.deepEqual(h.data, before)
    const result = await h.creation.submitConversation(command, { ...restart, precedingDiscard: second, approve: async input => {
      assert.equal(input.name, 'Second report')
      assert.equal(input.recurrence?.frequency === 'cron' && input.recurrence.expression, '15 17 * * *')
      assert.deepEqual(h.data.definitions, [])
      return 'timeout'
    } })
    assert.equal(result.status, 'needs_confirmation')
    assert.deepEqual(h.data.creations!.slice(0, 3), before.creations)
    assert.equal(h.data.creations![3]!.reissuedFrom, second.id)
    assert.deepEqual(await h.creation.submitConversation(command, { ...restart, precedingDiscard: second }), result)
    assert.equal(h.interpretations, 0)
  } finally { h.stop() }
})

test('restart preserves an elapsed one-time task and asks only for a new execution time', async () => {
  const h = harness()
  const receivedAt = Date.parse('2026-10-21T08:00:00Z')
  const context = { signal: new AbortController().signal, receivedAt, conversationId: 'chat' }
  const candidate: ScheduleInterpretation = { ...interpretation, task: { ...interpretation.task,
    schedule: { kind: 'once', timezone: 'UTC', localDateTime: '2026-10-21T09:00', expression: null, description: null } } }
  const command = { ...request, requestId: '22222222-2222-4222-8222-222222222222', message: '重启这个草稿' }
  const forbidden = async () => assert.fail('an elapsed schedule must not request approval')
  try {
    const source = await h.creation.submitConversation(request, { ...context, candidate, approve: async () => 'dismissed' })
    assert.equal(source.status, 'needs_confirmation')
    await h.creation.cancel(source.draft.id, source.draft.revision)
    h.advance(Date.parse('2026-10-21T10:00:00Z'))
    const result = await h.creation.submitConversation(command, { ...context, continuation: 'restart', approve: forbidden })
    assert.equal(result.status, 'needs_input')
    assert.equal(result.timeOnly, true)
    assert.match(result.message, /执行时间已过/)
    assert.deepEqual(h.data.creations![1]!.interpretation?.task, candidate.task)
    assert.deepEqual(h.data.definitions, [])
    assert.equal(h.interpretations, 0)
  } finally { h.stop() }
})

test('a draftless one-time proposal that expires during approval does not persist a task or a draft', async () => {
  const h = harness()
  const receivedAt = Date.parse('2026-10-21T08:00:00Z')
  const task: ScheduleInterpretation['task'] = { ...interpretation.task,
    schedule: { kind: 'once', timezone: 'UTC', localDateTime: '2026-10-21T09:00', expression: null, description: null } }
  try {
    const result = await h.creation.submitConversation({ ...request, message: '按前面的要求创建' }, {
      signal: new AbortController().signal, receivedAt, conversationId: 'chat', continuation: 'contextual',
      contextSources: [{ id: 'original', content: request.message, receivedAt }], candidate: { ...interpretation, task },
      approve: async () => {
        assert.deepEqual(h.data.creations ?? [], [])
        h.advance(Date.parse('2026-10-21T09:00:00Z'))
        return true
      },
    })
    assert.equal(result.status, 'needs_input')
    assert.equal(result.timeOnly, true)
    assert.equal(result.draft, undefined)
    assert.deepEqual(h.data, { definitions: [], occurrences: [] })
    assert.equal(h.plans, 0)
  } finally { h.stop() }
})

test('clarification continues the same persisted creation and automatic mode reuses arrangement planning', async () => {
  const h = harness()
  try {
    h.setInterpret(async () => ({ ...structuredClone(interpretation), status: 'needs_input',
      task: { ...structuredClone(interpretation.task), schedule: { ...interpretation.task.schedule, expression: null } },
      questions: [{ field: 'schedule', question: 'What time?' }] }))
    const draft = await h.creation.submit(request)
    assert.equal(draft.stage, 'needs_input')
    assert.equal(h.data.definitions.length, 0)
    const recovered = h.make()
    h.setInterpret(async () => ({ ...structuredClone(interpretation), task: { ...structuredClone(interpretation.task), execution: { mode: 'auto', subscriptionId: null, collaborationRequest: 'Use automatic arrangement' } } }))
    const result = await recovered.submit({ ...request, expectedRevision: draft.revision, message: 'Use automatic arrangement. Nine every morning' })
    assert.equal(result.id, draft.id)
    assert.equal(result.stage, 'completed')
    assert.equal(result.messages.length, 2)
    assert.equal(h.data.creations?.length, 1)
    assert.equal(h.data.definitions[0].plan?.kind, 'arrangement')
    assert.equal(h.data.definitions[0].enabled, true)
    recovered.stop()
  } finally { h.stop() }
})

test('clarifications timestamp the new answer without moving the original relative-date reference', async () => {
  const h = harness()
  try {
    h.setInterpret(async () => ({ ...structuredClone(interpretation), status: 'needs_input',
      task: { ...structuredClone(interpretation.task), schedule: { ...interpretation.task.schedule, expression: null } },
      questions: [{ field: 'schedule', question: 'What time?' }] }))
    const first = await h.creation.submit(request)
    const originalReference = h.data.creations![0].referenceNow
    h.advance(originalReference + 86400000)
    h.setInterpret(async input => {
      assert.equal(input.referenceNow, originalReference)
      assert.equal(input.messages.at(-1)?.receivedAt, originalReference + 86400000)
      return structuredClone(interpretation)
    })
    await h.creation.submit({ ...request, expectedRevision: first.revision, message: 'At nine' })
  } finally { h.stop() }
})

test('concurrent identical submissions share one operation; different content cannot replace in-flight input', async () => {
  const h = harness()
  let finish!: (value: ScheduleInterpretation) => void
  h.setInterpret(() => new Promise(resolve => { finish = resolve }))
  try {
    const a = h.creation.submit(request), b = h.creation.submit(request)
    for (let i = 0; !finish && i < 30; i++) await new Promise(resolve => setImmediate(resolve))
    await assert.rejects(h.creation.submit({ ...request, message: 'Different task' }), { code: 'CONFLICT' })
    finish(interpretation)
    assert.equal((await a).definitionId, (await b).definitionId)
    assert.equal(h.interpretations, 1)
    assert.equal(h.data.definitions.length, 1)
  } finally { h.stop() }
})

test('planning failure resumes from saved parsing and does not add another definition after restart', async () => {
  const h = harness()
  try {
    h.setPlanner(async () => { throw new Error('temporary planner failure') })
    const failed = await h.creation.submit(request)
    assert.equal(failed.stage, 'failed')
    assert.equal(h.data.definitions.length, 1)
    h.setPlanner(async () => plan)
    const restarted = h.make()
    await restarted.recover()
    const done = await restarted.submit(request)
    assert.equal(done.stage, 'completed')
    assert.equal(h.interpretations, 1)
    assert.equal(h.data.definitions.length, 1)
    restarted.stop()
  } finally { h.stop() }
})

test('an active creation must be cancelled before its progress can be deleted', async () => {
  const h = harness()
  let finish!: (value: ScheduleInterpretation) => void
  h.setInterpret(() => new Promise(resolve => { finish = resolve }))
  try {
    const pending = h.creation.submit(request)
    for (let i = 0; !finish && i < 30; i++) await new Promise(resolve => setImmediate(resolve))
    const current = h.data.creations![0]
    await assert.rejects(h.creation.deleteRecord(current.id, current.revision), { code: 'INVALID_STATE' })
    const cancelled = await h.creation.cancel(current.id, current.revision)
    const deleted = await h.creation.deleteRecord(cancelled.id, cancelled.revision)
    finish(interpretation)
    assert.equal((await pending).stage, 'cancelled')
    assert.equal(h.data.definitions.length, 0)
    assert.deepEqual(h.data.creations, [deleted])
  } finally { h.stop() }
})

test('logout rejects late results and never creates protected work', async () => {
  const h = harness()
  let finish!: (value: ScheduleInterpretation) => void
  h.setInterpret(() => new Promise(resolve => { finish = resolve }))
  try {
    const pending = h.creation.submit(request)
    for (let i = 0; !finish && i < 30; i++) await new Promise(resolve => setImmediate(resolve))
    h.setScope(null); h.creation.stop(); finish(interpretation)
    await assert.rejects(pending, { code: 'AUTH_REQUIRED' })
    assert.equal(h.data.definitions.length, 0)
  } finally { h.stop() }
})

test('invalid employee, unsupported model and inaccessible directory never enable a task', async () => {
  for (const failure of ['employee', 'model', 'directory']) {
    const h = harness()
    try {
      if (failure === 'employee') h.setInterpret(async () => ({ ...structuredClone(interpretation), task: { ...structuredClone(interpretation.task), execution: { mode: 'employee', subscriptionId: 'invented' } } }))
      if (failure === 'directory') h.setValidate(async () => { throw { code: 'WORKSPACE_INVALID' } })
      const result = await h.creation.submit(failure === 'model' ? { ...request, modelId: 'invented' } : request)
      assert.notEqual(result.stage, 'completed')
      assert.equal(h.data.definitions.some(item => item.enabled), false)
      assert.equal(h.launches, 0)
    } finally { h.stop() }
  }
})

test('stale clarification revisions cannot overwrite newer persisted answers', async () => {
  const h = harness()
  try {
    h.setInterpret(async () => ({ ...structuredClone(interpretation), status: 'needs_input', questions: [{ field: 'goal', question: 'Which report?' }] }))
    const first = await h.creation.submit(request)
    const second = await h.creation.submit({ ...request, expectedRevision: first.revision, message: 'Sales report' })
    await assert.rejects(h.creation.submit({ ...request, expectedRevision: first.revision, message: 'Marketing report' }), { code: 'DRAFT_REVISION_CONFLICT' })
    assert.equal(h.data.creations![0].revision, second.revision)
    assert.equal(h.data.creations![0].messages.at(-1)?.content, 'Sales report')
  } finally { h.stop() }
})

test('reports workspace permission failures without exposing system paths', async () => {
  const h = harness()
  try {
    h.setValidate(async () => { throw Object.assign(new Error('private folder'), { code: 'EACCES' }) })
    const result = await h.creation.submit(request)
    assert.equal(result.stage, 'failed')
    assert.match(result.error ?? '', /读写权限/)
    assert.doesNotMatch(result.error ?? '', /private folder/)
    assert.equal(h.data.definitions.length, 0)
  } finally { h.stop() }
})

test('a due occurrence still uses the existing scheduled execution and repeated scans launch only once', async () => {
  const h = harness()
  try {
    await h.creation.submit(request)
    h.advance(Date.parse('2026-10-21T09:00:00Z'))
    await h.schedules.scan(); await h.schedules.scan()
    assert.equal(h.launches, 1)
    assert.equal(h.data.occurrences.length, 1)
  } finally { h.stop() }
})

test('enable checkpoint failure retries only the saved plan; a lost enable response returns the committed task', async () => {
  for (const fault of ['before-enable', 'after-enable'] as const) {
    const h = harness()
    try {
      h.failEnable(fault)
      const first = await h.creation.submit(request)
      assert.equal(first.stage, fault === 'before-enable' ? 'failed' : 'completed')
      assert.equal(h.data.definitions[0].enabled, fault === 'after-enable')
      const again = await h.creation.submit(request)
      assert.equal(again.stage, 'completed')
      assert.equal(h.data.definitions.length, 1)
      assert.equal(h.interpretations, 1)
      assert.equal(h.plans, 1)
    } finally { h.stop() }
  }
})

test('planning can ask for required input and a new answer edits the same task rather than reusing the old goal', async () => {
  const h = harness()
  try {
    h.setPlanner(async () => { throw new AppError('INVALID_ARGUMENT', { message: 'Which sales source should be used?' }) })
    const draft = await h.creation.submit(request)
    assert.equal(draft.stage, 'needs_input')
    assert.equal(draft.interpretation?.questions[0]?.field, 'goal')
    h.setPlanner(async () => plan)
    h.setInterpret(async () => ({ ...structuredClone(interpretation), task: { ...structuredClone(interpretation.task), goal: 'Produce report from sales.csv' } }))
    const result = await h.creation.submit({ ...request, expectedRevision: draft.revision, message: 'Use sales.csv' })
    assert.equal(result.stage, 'completed')
    assert.equal(h.data.definitions.length, 1)
    assert.match(h.data.definitions[0].input.goal, /sales.csv/)
    assert.equal(h.interpretations, 2)
  } finally { h.stop() }
})

test('one-off time that passes during planning asks for a new time without executing late', async () => {
  const h = harness()
  try {
    h.setInterpret(async () => ({ ...structuredClone(interpretation), task: { ...structuredClone(interpretation.task), schedule: {
      kind: 'once', timezone: 'UTC', localDateTime: '2026-10-21T08:01', expression: null, description: 'Once at 08:01',
    } } }))
    h.setPlanner(async () => { h.advance(Date.parse('2026-10-21T08:02:00Z')); return plan })
    const result = await h.creation.submit(request)
    assert.equal(result.stage, 'needs_input')
    assert.equal(result.interpretation?.questions[0]?.field, 'schedule')
    assert.equal(h.data.definitions[0].enabled, false)
    assert.equal(h.launches, 0)
  } finally { h.stop() }
})

test('repeated trailing JSON stops after one correction, keeps a disabled draft and reports safe progress', async () => {
  const h = harness()
  const attempts: number[] = []
  let calls = 0
  const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
    createWorker: options => ({ async run() {
      calls++
      const first = await options.onResponseSettled?.({ text: `${JSON.stringify(plan)}"}`, stopReason: 'stop' })
      assert.match(first?.continueWith ?? '', /结束后还有多余字符/)
      assert.match(first?.continueWith ?? '', /业务检查尚未执行/)
      calls++
      await options.onResponseSettled?.({ text: `${JSON.stringify({ ...plan, objective: 'different-length' })}"}`, stopReason: 'stop' })
      assert.fail('repeated trailing characters must stop correction')
    }, async abort() {}, async dispose() {} }),
  })
  h.setPlanner((...args) => planner.plan(...args))
  try {
    const receipt = await h.creation.submitConversation(request, {
      signal: new AbortController().signal, receivedAt: Date.parse('2026-10-21T08:00Z'), conversationId: 'chat',
      onProgress: event => { if (event.correctionAttempt) attempts.push(event.correctionAttempt) }, approve: async () => true,
    })
    assert.equal(receipt.status, 'failed')
    assert.match('message' in receipt ? receipt.message : '', /已停止自动修正.*未启用，草稿已保留/)
    assert.equal(calls, 2)
    assert.deepEqual(attempts, [1])
    assert.equal(h.data.definitions[0]?.enabled, false)
    assert.equal(h.data.definitions[0]?.plan, null)
    assert.equal(h.data.occurrences.length, 0)
    assert.equal(h.launches, 0)
  } finally { h.stop() }
})

for (const mode of ['general', 'employee'] as const) {
  test('fileless ' + mode + ' accepts the first valid reply after 151 seconds', async context => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const h = harness()
    const waiting = checkpoint()
    const execution = mode === 'general' ? { mode, subscriptionId: null } : { mode, subscriptionId: 'sub' }
    const goal = '汇总本地统计数据'
    const workPlan: EmployeeWorkPlan = { status: 'ready', objective: '本地统计', instruction: goal, expectedOutput: '统计摘要', deliverables: [] }
    h.setInterpret(async () => ({ ...interpretation, task: { ...interpretation.task, execution, goal, deliverables: [] } }))
    const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
      createWorker: options => ({ async run() {
        await waiting.pause()
        const text = JSON.stringify(workPlan)
        assert.equal(await options.onResponseSettled?.({ text, stopReason: 'stop' }), undefined)
      }, async abort() {}, async dispose() {} }),
    })
    h.setPlanner((...args) => planner.plan(...args))
    try {
      const pending = h.creation.submit(request)
      await Promise.race([waiting.entered, pending.then(() => assert.fail('planner did not run'))])
      context.mock.timers.tick(151_000)
      waiting.release()
      assert.equal((await pending).stage, 'completed')
      assert.equal(h.plans, 1)
      assert.equal(h.data.definitions[0].input.goal, goal)
      assert.deepEqual(h.data.definitions[0].plan, workPlan)
    } finally { waiting.release(); h.stop() }
  })
}

test('explicit files cannot be omitted and correction can finish after 31 seconds', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const h = harness()
  const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
    createWorker: options => ({ async run() {
      assert.ok((await options.onResponseSettled?.({ text: JSON.stringify({ ...plan, deliverables: [] }), stopReason: 'stop' }))?.continueWith)
      context.mock.timers.tick(31_000)
      await options.onResponseSettled?.({ text: JSON.stringify(plan), stopReason: 'stop' })
    }, async abort() {}, async dispose() {} }),
  })
  const reasons: string[] = []
  h.setPlanner((...args) => planner.plan(...args))
  try {
    const result = await h.creation.submitConversation(request, { receivedAt: Date.parse('2026-10-21T08:00Z'), conversationId: 'chat',
      signal: new AbortController().signal, approve: async () => true, onProgress: event => {
        if (event.correctionReason) { assert.ok(event.phaseStartedAt); reasons.push(event.correctionReason) }
      } })
    assert.equal(result.status, 'created')
    assert.deepEqual(reasons, ['files'])
  } finally { h.stop() }
})

for (const correctInvalidPlan of [false, true]) {
  test(`creation reports ${correctInvalidPlan ? 'correction' : 'initial planning'} timeout, then retries the same disabled draft`, async context => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const h = harness()
    const planning = checkpoint()
    if (correctInvalidPlan) h.setInterpret(async () => ({ ...interpretation, task: { ...interpretation.task,
      goal: '调用客户端生图编辑获准参考图制作封面，生成三张内文图；另交付两份带实际启动日期的 Markdown。',
      deliverables: ['正文 Markdown', '朋友圈文案 Markdown', '编辑封面一张', '生成内文图三张'],
      clientImages: { generate: 3, edit: 1 },
    } }))
    let aborted = 0, disposed = 0
    let mixedPlan: EmployeeWorkPlan | undefined
    const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
      createWorker: options => ({
        async run() {
          if (correctInvalidPlan) {
            const example = options.context.fixedSystemPrompt?.split('\n').find(line => line.startsWith('{"status":"ready"'))
            assert.ok(example)
            mixedPlan = JSON.parse(example)
            const malformed = { ...mixedPlan, scheduledFilenameTime: 'started' }
            assert.ok((await options.onResponseSettled?.({ text: JSON.stringify(malformed), stopReason: 'stop' }))?.continueWith)
          }
          await planning.pause()
          await options.onResponseSettled?.({ text: JSON.stringify(mixedPlan ?? plan), stopReason: 'stop' })
        }, async abort() { aborted++ }, async dispose() { disposed++ },
      }),
    })
    h.setPlanner((input, employee, signal, grant) => planner.plan(input, employee, signal, grant))
    const pending = h.creation.submit(request)
    try {
      await Promise.race([planning.entered, pending.then(() => assert.fail('planner never began waiting'))])
      context.mock.timers.tick(correctInvalidPlan ? 119_999 : 299_999)
      assert.equal(h.data.creations![0].stage, 'planning')
      assert.equal(aborted, 0)
      context.mock.timers.tick(1)
      const failed = await pending
      assert.equal(failed.stage, 'failed')
      assert.match(failed.error ?? '', correctInvalidPlan ? /未通过校验，修正超时/ : /^生成执行计划超时/)
      assert.match(failed.error ?? '', /未启用，草稿已保留/)
      const draft = h.data.definitions[0]!
      assert.equal(draft.enabled, false)
      assert.equal(draft.plan, null)
      assert.equal(h.data.occurrences.length, 0)
      assert.equal(h.launches, 0)
      assert.equal(aborted, 1)
      assert.equal(disposed, 1)

      planning.release()
      h.setPlanner(async () => mixedPlan ?? plan)
      const retry = { ...failed.request, requestId: failed.id, expectedRevision: failed.revision, resumeFromProgress: 'retry' as const }
      const [completed, replay] = await Promise.all([h.creation.submit(retry), h.creation.submit(retry)])
      assert.equal(completed.stage, 'completed')
      assert.equal(completed.definitionId, draft.id)
      assert.equal(replay.definitionId, draft.id)
      assert.equal(h.data.definitions.length, 1)
      assert.equal(h.data.definitions[0]!.enabled, true)
      assert.equal(h.data.definitions[0]!.plan?.kind === 'arrangement' ? null : h.data.definitions[0]!.plan?.deliverables.length, correctInvalidPlan ? 6 : 1)
      assert.equal(h.data.occurrences.length, 0)
      assert.equal(h.interpretations, 1)
      assert.equal(h.plans, 2)
    } finally { planning.release(); h.stop() }
  })
}

test('creation reports invalid planning fields without exposing model diagnostics', async () => {
  const h = harness()
  try {
    h.setPlanner(async () => { throw new AppError('PLANNING_FAILED', { message: 'internal marker', details: { stage: 'fields' } }) })
    const failed = await h.creation.submit(request)
    assert.equal(failed.stage, 'failed')
    assert.match(failed.error ?? '', /执行计划未通过字段校验/)
    assert.doesNotMatch(failed.error ?? '', /internal marker/)
    assert.equal(h.data.definitions[0]!.enabled, false)
    assert.equal(h.data.occurrences.length, 0)
  } finally { h.stop() }
})

test('cancel while the planner is awaiting cannot save a late plan or enable the definition', async () => {
  const h = harness()
  let finish!: (value: EmployeeWorkPlan) => void
  h.setPlanner(() => new Promise(resolve => { finish = resolve }))
  try {
    const pending = h.creation.submit(request)
    for (let i = 0; !finish && i < 50; i++) await new Promise(resolve => setImmediate(resolve))
    assert.ok(finish)
    const current = h.data.creations![0]
    await h.creation.cancel(current.id, current.revision)
    finish(plan)
    assert.equal((await pending).stage, 'cancelled')
    assert.equal(h.data.definitions[0].enabled, false)
    assert.equal(h.data.definitions[0].plan, null)
  } finally { h.stop() }
})

test('recovering interrupted configuration does not automatically call a model or admit a task', async () => {
  const h = harness()
  try {
    h.setPlanner(async () => { throw new Error('Failure') })
    await h.creation.submit(request)
    await h.repository.update({ memberId: 'm', enterpriseId: 'e' }, data => { data.creations![0].stage = 'planning' })
    const restarted = h.make()
    await restarted.recover()
    assert.equal(h.data.creations![0].stage, 'failed')
    assert.equal(h.interpretations, 1)
    assert.equal(h.plans, 1)
    assert.equal(h.launches, 0)
    restarted.stop()
  } finally { h.stop() }
})

test('creation progress retries an interrupted conversation draft from its checkpoint without creating a second definition', async () => {
  const h = harness()
  const review = { signal: new AbortController().signal, receivedAt: Date.parse('2026-10-21T08:00:00Z'),
    conversationId: 'chat', approve: async () => true }
  try {
    h.setPlanner(async () => { throw new Error('Interrupted') })
    assert.equal((await h.creation.submitConversation(request, review)).status, 'failed')
    const draft = h.data.creations![0]
    assert.ok(draft.definitionId)
    const retry = { ...draft.request, requestId: draft.id, expectedRevision: draft.revision, resumeFromProgress: 'retry' as const }
    await assert.rejects(h.creation.submit({ ...retry, message: 'Different task' }), { code: 'INVALID_ARGUMENT' })
    h.setPlanner(async () => plan)
    const [created, replay] = await Promise.all([h.creation.submit(retry), h.creation.submit(retry)])
    assert.equal(created.stage, 'completed')
    assert.equal(replay.id, draft.id)
    assert.equal(created.definitionId, draft.definitionId)
    assert.equal(created.conversationId, 'chat')
    assert.deepEqual(created.messages, draft.messages)
    assert.equal(h.interpretations, 1)
    assert.equal(h.plans, 2)
    assert.equal(h.data.definitions.length, 1)
    assert.equal(h.data.definitions[0].enabled, true)
    await assert.rejects(h.creation.submit(retry), { code: 'DRAFT_REVISION_CONFLICT' })
    assert.equal(h.launches, 0)
  } finally { h.stop() }
})

test('creation progress can supplement conversation drafts that need input or adjustments', async () => {
  for (const stage of ['needs_input', 'blocked'] as const) {
    const h = harness()
    try {
      h.setInterpret(async () => ({ ...interpretation, status: stage,
        questions: stage === 'needs_input' ? [{ field: 'goal', question: 'What output is needed?' }] : [],
        reasons: stage === 'blocked' ? [{ code: 'CAPABILITY_MISMATCH', message: 'Adjust the task goal.' }] : [] }))
      const receipt = await h.creation.submitConversation(request, { signal: new AbortController().signal, conversationId: 'chat',
        receivedAt: Date.parse('2026-10-21T08:00:00Z'), approve: async () => assert.fail('incomplete draft must not be offered for approval') })
      assert.equal(receipt.status, stage)
      const draft = h.data.creations![0]
      const message = 'Only generate a Markdown report.'
      const supplement = { ...draft.request, requestId: draft.id, expectedRevision: draft.revision, message, resumeFromProgress: 'supplement' as const }
      await assert.rejects(h.creation.submit({ ...supplement, expectedRevision: draft.revision - 1 }), { code: 'DRAFT_REVISION_CONFLICT' })
      h.setInterpret(async input => {
        assert.equal(input.fromConversation, true)
        assert.equal(input.currentDraft?.status, stage)
        assert.deepEqual(input.messages.map(item => item.content), [request.message, message])
        return interpretation
      })
      const created = await h.creation.submit(supplement)
      assert.equal(created.id, draft.id)
      assert.equal(created.stage, 'completed')
      assert.equal(created.conversationId, 'chat')
      assert.equal(h.data.definitions.length, 1)
      assert.equal(h.launches, 0)
    } finally { h.stop() }
  }
})

test('creation progress cannot take over an active conversation confirmation or resume a cancelled draft', async () => {
  const h = harness()
  try {
    await h.creation.submitConversation(request, { signal: new AbortController().signal, conversationId: 'chat',
      receivedAt: Date.parse('2026-10-21T08:00:00Z'), approve: async () => {
        const draft = h.data.creations![0]
        assert.equal(draft.confirmationOutcome, 'pending')
        const retry = { ...draft.request, requestId: draft.id, expectedRevision: draft.revision, resumeFromProgress: 'retry' as const }
        await assert.rejects(h.creation.submit(retry), { code: 'CONFLICT' })
        return false
      } })
    const cancelled = h.data.creations![0]
    await assert.rejects(h.creation.submit({ ...cancelled.request, requestId: cancelled.id, expectedRevision: cancelled.revision,
      resumeFromProgress: 'retry' }), { code: 'INVALID_STATE' })
    assert.equal(h.data.definitions.length, 0)
  } finally { h.stop() }
})
