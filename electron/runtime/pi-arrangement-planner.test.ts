import { endResponse, fixtureTranscript, writeResponseDelta } from '../../scripts/responses-test-fixture'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import type { ArrangementDraft } from '../domain/arrangement-plan'
import type { ArrangementPlannerEmployee, ArrangementPlanningProgress } from '../domain/arrangement-planner'
import { ARRANGEMENT_PLANNER_RULES, buildArrangementPlannerInput, buildArrangementPlannerRepairPrompt } from '../domain/arrangement-planner-prompts'
import { AppError } from '../errors/app-error'
import { addLogSink, setLogSink, type LogRecord } from '../common/logger'
import { formatRuntimeLog } from '../common/runtime-log-format'
import { PiTaskWorker, type PiTaskWorkerOptions } from '../pi/sdk/pi-task-worker'
import { PiCodingAgentAdapter } from '../pi/sdk/pi-coding-agent-adapter'
import type { TaskWorkerPort } from './run-types'
import { PiArrangementPlanner } from './pi-arrangement-planner'
import { scheduledPlanningContext, scheduledTriggerPlanningRules } from '../domain/scheduled-planning'

const employees: ArrangementPlannerEmployee[] = [
  {
    subscriptionId: 'sub-research',
    employeeId: 'employee-research',
    name: 'Researcher',
    description: 'Researches public information.',
    position: 'Researcher',
    functionalCategory: 'Research',
    allowedModels: ['model-research'],
    status: 'ACTIVE',
  },
  {
    subscriptionId: 'sub-writer',
    employeeId: 'employee-writer',
    name: 'Writer',
    description: 'Turns findings into a concise report.',
    position: 'Writer',
    functionalCategory: 'Content',
    allowedModels: ['model-writer'],
    status: 'ACTIVE',
  },
  {
    subscriptionId: 'sub-paused',
    employeeId: 'employee-paused',
    name: 'Paused employee',
    allowedModels: ['model-paused'],
    status: 'PAUSED',
  },
]

const draft: ArrangementDraft = {
  id: 'draft-a',
  schemaVersion: 1,
  revision: 2,
  owner: { memberId: 'member-a', enterpriseId: 'enterprise-a' },
  mode: 'auto',
  status: 'planning',
  title: '',
  goal: 'Prepare a market report.',
  confirmedInputs: ['Q1 brief'],
  sharedSkillIds: ['skill-a'],
  conversation: null,
  nodes: [],
  workspace: { mode: 'shared', path: null },
  permissions: { preset: 'read-only' },
  createdAt: 1,
  updatedAt: 1,
  lastPlanning: { planningId: 'planning-a', status: 'planning', message: null },
}

class FakeWorker implements TaskWorkerPort {
  readonly prompts: string[] = []
  readonly abortCalls: number[] = []
  readonly disposeCalls: number[] = []
  constructor(private readonly options: PiTaskWorkerOptions) {}

  async run(prompt: string): Promise<void> {
    this.prompts.push(prompt)
    const event = {
      taskId: 'planning-a',
      runId: 'planning-a',
      subscriptionId: 'sub-research',
      sequence: 1,
      type: 'text_delta' as const,
      occurredAt: Date.now(),
      data: {
        text: JSON.stringify({
          title: 'Market report',
          intentAnalysis: { summary: 'Plan the report', steps: [{ id: 'step-research', title: 'Research and write', requiredCapabilities: ['research'], dependsOn: [] }] },
          nodes: [
            {
              id: 'node-research',
              subscriptionId: 'sub-research',
              modelId: 'model-research',
              title: 'Research market',
              instruction: 'Collect relevant market facts.',
              expectedOutput: 'A source-backed fact set.',
              knowledgeQuery: 'Relevant market policies, data and internal research methods',
              dependsOn: [],
              skillIds: ['skill-a'],
              requiresUserConfirmation: false,
            },
            {
              id: 'node-write',
              subscriptionId: 'sub-writer',
              modelId: 'model-writer',
              title: 'Write report',
              instruction: 'Turn the facts into a report.',
              expectedOutput: 'A concise market report.',
              knowledgeQuery: 'Internal report standards and approved market definitions',
              dependsOn: ['node-research'],
              skillIds: [],
              requiresUserConfirmation: false,
            },
          ],
        }),
      },
    }
    await this.options.onEvent(event)
    await this.options.onResponseSettled?.({ text: event.data.text, stopReason: 'stop' })
  }

  async abort(): Promise<void> {
    this.abortCalls.push(Date.now())
  }

  async dispose(): Promise<void> {
    this.disposeCalls.push(Date.now())
  }
}

function useLegacyJson() {
  const previous = process.env.SEP_VERIFIED_SUBMIT_PLAN_MODELS
  process.env.SEP_VERIFIED_SUBMIT_PLAN_MODELS = '[]'
  return () => {
    if (previous === undefined) delete process.env.SEP_VERIFIED_SUBMIT_PLAN_MODELS
    else process.env.SEP_VERIFIED_SUBMIT_PLAN_MODELS = previous
  }
}

describe('PiArrangementPlanner JSON compatibility', () => {
  let restore: () => void
  before(() => { restore = useLegacyJson() })
  after(() => restore())
  for (const text of ['{"subscriptionId":"invented","rationale":"Match"}', '{"subscriptionId":"sub-writer","rationale":"Match","nodes":[]}', '{}']) {
    it(`rejects an unaccepted replacement response: ${text}`, async () => {
      let correction: unknown
      const planner = new PiArrangementPlanner({ gatewayUrl: 'http://gateway.test/v1', workspaceRoot: 'C:/workspace',
        getRefreshToken: () => 'mock', onAuthenticationRequired() {},
        createWorker: options => ({ async run() { correction = await options.onResponseSettled?.({ text, stopReason: 'stop' }) }, async abort() {}, async dispose() {} }),
      })
      await assert.rejects(planner.findReplacement({ planningId: 'replace-invalid', taskGoal: draft.goal, employees,
        node: { id: 'node', subscriptionId: 'old', modelId: 'model-writer', title: 'Write', instruction: 'Write', expectedOutput: 'Report', dependsOn: [], skillIds: [] } }))
      assert.ok(correction && typeof correction === 'object' && 'continueWith' in correction)
    })
  }

  it('cancels a pending employee match without accepting a late response', async () => {
    const controller = new AbortController()
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    let aborted = 0
    let disposed = 0
    const planner = new PiArrangementPlanner({ gatewayUrl: 'http://gateway.test/v1', workspaceRoot: 'C:/workspace', getRefreshToken: () => 'mock', onAuthenticationRequired() {},
      createWorker: () => ({ async run() { entered(); await new Promise(() => {}) }, async abort() { aborted++ }, async dispose() { disposed++ } }),
    })
    const run = planner.findReplacement({ planningId: 'replace-cancel', taskGoal: draft.goal, employees, signal: controller.signal,
      node: { id: 'node', subscriptionId: 'old', modelId: 'model-writer', title: 'Write', instruction: 'Write', expectedOutput: 'Report', dependsOn: [], skillIds: [] } })
    const rejection = assert.rejects(run, error => error instanceof Error && error.name === 'AbortError')
    await started
    controller.abort()
    await rejection
    assert.ok(aborted > 0)
    assert.equal(disposed, 1)
  })
  it('selects only an authorized replacement that supports the original node model', async () => {
    let captured = ''
    const planner = new PiArrangementPlanner({
      gatewayUrl: 'http://gateway.test/v1', workspaceRoot: 'C:/workspace',
      getRefreshToken: () => 'test-token', onAuthenticationRequired() {},
      createWorker: options => ({
        async run(prompt) {
          captured = prompt
          await options.onResponseSettled?.({ stopReason: 'stop', text: JSON.stringify({ subscriptionId: 'sub-writer', rationale: 'The writer has relevant research and reporting skills.' }) })
        }, async abort() {}, async dispose() {},
      }),
    })
    const result = await planner.findReplacement!({ planningId: 'replace-a', taskId: 'task-a', taskGoal: draft.goal,
      node: { id: 'node-a', subscriptionId: 'sub-paused', modelId: 'model-writer', title: 'Write report',
        instruction: 'Research and write', expectedOutput: 'Report', dependsOn: [], skillIds: [], requiresUserConfirmation: false },
      employees: [
        { subscriptionId: 'sub-paused', employeeId: 'paused', name: 'Paused', status: 'ACTIVE', allowedModels: ['model-writer'] },
        { subscriptionId: 'sub-research', employeeId: 'research', name: 'Wrong model', status: 'ACTIVE', allowedModels: ['model-research'] },
        employees[1]!,
      ], signal: new AbortController().signal,
    })
    assert.equal(result?.subscriptionId, 'sub-writer')
    assert.match(captured, /node-a/)
    assert.match(captured, /sub-writer/)
    assert.doesNotMatch(captured, /sub-paused.*candidate/i)
  })

  it('emits employee selection after normalizing a media plan instead of failing the entire plan', async () => {
    const progress: ArrangementPlanningProgress[] = []
    const planner = new PiArrangementPlanner({
      gatewayUrl: 'http://gateway.test/v1', workspaceRoot: 'C:/workspace',
      getRefreshToken: () => 'test-token', onAuthenticationRequired() {},
      createWorker: options => ({
        async run() {
          await options.onResponseSettled?.({ stopReason: 'stop', text: JSON.stringify({ title: 'Product image', nodes: [{
            id: 'image', subscriptionId: 'sub-research', modelId: 'model-research', title: 'Product image',
            instruction: 'Generate the product image', knowledgeQuery: 'Product photography standards', dependsOn: [],
            mediaRequirements: [{ kind: 'image', operation: 'text-to-image', inputSelection: 'none', preferred: { style: 'Photography' } }],
            deliverables: [{ id: 'picture', name: 'Picture', format: 'png', path: 'deliverables/picture.png', contentOutline: ['Product'], acceptanceCriteria: ['Readable image'] }],
          }] }) })
        },
        async abort() {}, async dispose() {},
      }),
    })
    const result = await planner.plan({ planningId: 'planning-media', draft, employees, onProgress: event => progress.push(event) })
    assert.equal(result.nodes[0]!.mediaRequirements![0]!.operation, 'generate')
    assert.equal(result.nodes[0]!.deliverables![0]!.artifact!.source, 'media-output')
    assert.deepEqual(progress.filter(event => event.type === 'arrangement_employee_selected').map(event => event.data.subscriptionId), ['sub-research'])
  })

  const validOutput = JSON.stringify({ title: 'Final plan', nodes: [{
    id: 'node-research', subscriptionId: 'sub-research', modelId: 'model-research',
    title: 'Research', instruction: 'Research the market', knowledgeQuery: 'Internal market research methods',
    dependsOn: [],
  }] })

  for (const scenario of [
    { name: 'missing settlement', response: undefined, reason: 'empty-response' },
    { name: 'empty final reply', response: { text: '', stopReason: 'stop' }, reason: 'empty-response' },
    { name: 'whitespace final reply', response: { text: '  \n', stopReason: 'stop' }, reason: 'empty-response' },
    { name: 'thinking only at length limit', response: { text: '', stopReason: 'length' }, reason: 'output-truncated' },
    { name: 'partial JSON at length limit', response: { text: '{"title":', stopReason: 'length' }, reason: 'output-truncated' },
    { name: 'valid JSON at length limit', response: { text: validOutput, stopReason: 'length' }, reason: 'output-truncated' },
    { name: 'aborted reply', response: { text: validOutput, stopReason: 'aborted' }, reason: 'response-not-settled' },
    { name: 'error reply', response: { text: validOutput, stopReason: 'error' }, reason: 'response-not-settled' },
    { name: 'tool turn', response: { text: validOutput, stopReason: 'toolUse' }, reason: 'response-not-settled' },
  ]) {
    it(`does not parse input, thinking, or old fragments on ${scenario.name}`, async () => {
      const progress: ArrangementPlanningProgress[] = []
      const planner = new PiArrangementPlanner({
        gatewayUrl: 'http://gateway.test/v1', workspaceRoot: 'C:/workspace',
        getRefreshToken: () => 'test-token', onAuthenticationRequired() {},
        createWorker: options => ({
          async run() {
            const base = { taskId: 'planning-final', runId: 'planning-final', subscriptionId: 'sub-research', occurredAt: Date.now() }
            await options.onEvent({ ...base, sequence: 1, type: 'message_end',
              data: { message: { role: 'user', content: [{ type: 'text', text: validOutput }] } } })
            await options.onEvent({ ...base, sequence: 2, type: 'text_delta', data: { text: validOutput } })
            await options.onEvent({ ...base, sequence: 3, type: 'message_end',
              data: { message: { role: 'assistant', content: [{ type: 'thinking', thinking: validOutput }] } } })
            if (scenario.response) await options.onResponseSettled?.(scenario.response)
          },
          async abort() {}, async dispose() {},
        }),
      })
      await assert.rejects(planner.plan({ planningId: 'planning-final', draft, employees, onProgress: event => progress.push(event) }),
        error => error instanceof AppError && error.code === 'PLANNING_FAILED' &&
          error.details?.phase === 'response-assembly' && error.details?.reason === scenario.reason)
      assert.equal(progress.length, 0)
    })
  }

  it('uses only the last settled assistant reply after retry fragments', async () => {
    const planner = new PiArrangementPlanner({
      gatewayUrl: 'http://gateway.test/v1', workspaceRoot: 'C:/workspace',
      getRefreshToken: () => 'test-token', onAuthenticationRequired() {},
      createWorker: options => ({
        async run() {
          await options.onEvent({ taskId: 'planning-final', runId: 'planning-final', subscriptionId: 'sub-research',
            sequence: 1, occurredAt: Date.now(), type: 'text_delta', data: { text: '{"title":"old incomplete reply"' } })
          await options.onResponseSettled?.({ text: validOutput, stopReason: 'stop' })
        },
        async abort() {}, async dispose() {},
      }),
    })
    const result = await planner.plan({ planningId: 'planning-final', draft, employees, onProgress() {} })
    assert.equal(result.title, 'Final plan')
  })

  for (const scenario of [
    { text: undefined, phase: 'response-assembly', reason: 'empty-response' },
    { text: '', phase: 'response-assembly', reason: 'empty-response' },
    { text: 'private-model-response', phase: 'json-extraction', reason: 'json-not-found' },
    { text: '{"title":"private-model-response",,}', phase: 'json-parse', reason: 'invalid-json' },
    { text: '{"title":"private-model-response","nodes":[', phase: 'json-parse', reason: 'invalid-json' },
    { text: '{"nodes":[]}', phase: 'output-validation', reason: 'invalid-output-shape' },
    { text: '{"title":"Plan","nodes":[]}', phase: 'output-validation', reason: 'empty-plan' },
    { text: '{"title":"Plan","nodes":[{"subscriptionId":"unknown","modelId":"model-research","title":"Research","instruction":"Research","knowledgeQuery":"internal research policy"}]}', phase: 'employee-validation', reason: 'employee-unavailable' },
    { text: '{"title":"Plan","nodes":[{"subscriptionId":"sub-research","modelId":"unknown","title":"Research","instruction":"Research","knowledgeQuery":"internal research policy"}]}', phase: 'model-validation', reason: 'model-not-allowed' },
    { text: '{"title":"Plan","nodes":[{"id":"node-1","subscriptionId":"sub-research","modelId":"model-research","title":"Research","instruction":"Research","knowledgeQuery":"internal research policy","dependsOn":["missing"]}]}', phase: 'dag-validation', reason: 'invalid-draft' },
  ]) {
    it(`logs precise and private-safe failures at ${scenario.phase}: ${scenario.reason}`, async () => {
      const logs: LogRecord[] = []
      const restore = setLogSink(record => logs.push(record))
      const planner = new PiArrangementPlanner({
        gatewayUrl: 'http://gateway.test/v1', workspaceRoot: 'C:/workspace',
        getRefreshToken: () => 'private-refresh-token', onAuthenticationRequired: () => {},
        createWorker: options => ({
          async run() {
            if (scenario.text !== undefined) await options.onEvent({ taskId: 'planning-log', runId: 'planning-log', subscriptionId: 'sub-research', sequence: 1,
              type: 'text_delta', occurredAt: Date.now(), data: { text: scenario.text } })
            await options.onResponseSettled?.({ text: scenario.text ?? '', stopReason: 'stop' })
          },
          async abort() {}, async dispose() {},
        }),
      })
      try {
        await assert.rejects(planner.plan({
          planningId: 'planning-log', draft: { ...draft, goal: 'private-user-goal' }, employees,
          diagnosticContext: { round: 2, employeeScope: 'enterprise' }, onProgress: () => {},
        }))
        const failed = logs.find(record => record.message === 'planning phase failed')
        assert.equal(failed?.fields.phase, scenario.phase)
        assert.equal(failed?.fields.reason, scenario.reason)
        if (scenario.phase === 'json-parse') {
          assert.ok(failed?.fields.syntaxCode)
          assert.equal(typeof failed?.fields.parseOffset, 'number')
        }
        assert.equal(failed?.fields.planningId, 'planning-log')
        assert.equal(failed?.fields.runId, 'planning-log')
        assert.equal(failed?.fields.draftId, draft.id)
        assert.equal(failed?.fields.round, 2)
        assert.equal(failed?.fields.employeeScope, 'enterprise')
        assert.equal(failed?.fields.eventCount, scenario.text === undefined ? 0 : 1)
        assert.equal(failed?.fields.modelId, 'model-research')
        assert.equal(failed?.fields.taskTitle, 'private-user-goal')
        assert.doesNotMatch(JSON.stringify(logs), /private-model-response|private-refresh-token/)
      } finally { restore() }
    })
  }

  it('logs provider status and stack locations without raw provider payloads', async () => {
    const logs: LogRecord[] = []
    const restore = setLogSink(record => logs.push(record))
    const providerError = new Error('503: {"message":"private-provider-payload","token":"private-token"}')
    const planner = new PiArrangementPlanner({
      gatewayUrl: 'http://gateway.test/v1', workspaceRoot: 'C:/workspace',
      getRefreshToken: () => 'private-token', onAuthenticationRequired: () => {},
      createWorker: () => ({ async run() { throw providerError }, async abort() {}, async dispose() {} }),
    })
    try {
      await assert.rejects(planner.plan({ planningId: 'planning-provider', draft, employees, onProgress: () => {} }), error => error === providerError)
      const failed = logs.find(record => record.message === 'planning phase failed')
      assert.equal(failed?.fields.phase, 'provider-request')
      assert.equal(failed?.fields.providerStatus, 503)
      assert.equal(failed?.fields.causeType, 'Error')
      assert.ok(failed?.fields.stack)
      assert.doesNotMatch(JSON.stringify(logs), /private-provider-payload|private-token/)
    } finally { restore() }
  })

  it('keeps the original failure when worker cleanup also fails', async () => {
    const logs: LogRecord[] = []
    const restore = setLogSink(record => logs.push(record))
    const providerError = new Error('503: private-provider-error')
    const planner = new PiArrangementPlanner({
      gatewayUrl: 'http://gateway.test/v1', workspaceRoot: 'C:/workspace',
      getRefreshToken: () => 'private-token', onAuthenticationRequired: () => {},
      createWorker: () => ({ async run() { throw providerError }, async abort() {}, async dispose() { throw new Error('private-cleanup-error') } }),
    })
    try {
      await assert.rejects(planner.plan({ planningId: 'planning-cleanup', draft, employees, onProgress: () => {} }), error => error === providerError)
      assert.equal(logs.find(record => record.message === 'planning cleanup failed')?.fields.phase, 'cleanup')
      assert.equal(logs.find(record => record.message === 'planning phase failed')?.fields.phase, 'provider-request')
      assert.doesNotMatch(JSON.stringify(logs), /private-provider-error|private-cleanup-error|private-token/)
    } finally { restore() }
  })

  it('logs cancellation as a normal outcome even when cleanup fails', async () => {
    const logs: LogRecord[] = []
    const restore = setLogSink(record => logs.push(record))
    const controller = new AbortController()
    const planner = new PiArrangementPlanner({
      gatewayUrl: 'http://gateway.test/v1', workspaceRoot: 'C:/workspace',
      getRefreshToken: () => 'private-token', onAuthenticationRequired: () => {},
      createWorker: () => ({ async run() { controller.abort() }, async abort() {}, async dispose() { throw new Error('private-cleanup-error') } }),
    })
    try {
      await assert.rejects(planner.plan({ planningId: 'planning-cancel-log', draft, employees, signal: controller.signal, onProgress: () => {} }), error => error instanceof Error && error.name === 'AbortError')
      assert.equal(logs.some(record => record.message === 'planning cancelled' && record.level === 'info'), true)
      assert.equal(logs.some(record => record.message === 'planning phase failed'), false)
    } finally { restore() }
  })

  it('uses the settled reply rather than the message_end projection', async () => {
    let worker: TaskWorkerPort | undefined
    const output = JSON.stringify({
      title: 'Message-end report',
      nodes: [{
        id: 'node-research', subscriptionId: 'sub-research', modelId: 'model-research',
        title: 'Research market', instruction: 'Collect relevant market facts.', expectedOutput: 'Facts',
        knowledgeQuery: 'Relevant internal market research materials',
        dependsOn: [], skillIds: [], requiresUserConfirmation: false,
      }],
    })
    const planner = new PiArrangementPlanner({
      gatewayUrl: 'http://gateway.test/v1', workspaceRoot: 'C:/workspace',
      getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {},
      createWorker: options => {
        worker = {
          async run() {
            await options.onEvent({
              taskId: 'planning-a', runId: 'planning-a', subscriptionId: 'sub-research', sequence: 1,
              type: 'message_end', occurredAt: Date.now(),
              data: { message: { role: 'assistant', content: [{ type: 'text', text: 'truncated-event-copy' }] } },
            })
            await options.onResponseSettled?.({ text: output, stopReason: 'stop' })
          },
          async abort() {},
          async dispose() {},
        }
        return worker
      },
    })

    const result = await planner.plan({ planningId: 'planning-a', modelId: 'model-research', draft, employees, onProgress: () => {} })
    assert.equal(result.title, 'Message-end report')
    assert.equal(result.nodes.length, 1)
  })
  it('runs one independent worker and emits progressive employee selection', async () => {
    const progress: ArrangementPlanningProgress[] = []
    let capturedOptions: PiTaskWorkerOptions | undefined
    let worker: FakeWorker | undefined
    const planner = new PiArrangementPlanner({
      gatewayUrl: 'http://gateway.test/v1',
      workspaceRoot: 'C:/workspace',
      getRefreshToken: () => 'refresh-token',
      onAuthenticationRequired: () => {},
      createWorker: options => {
        capturedOptions = options
        worker = new FakeWorker(options)
        return worker
      },
    })

    const result = await planner.plan({
      planningId: 'planning-a',
      modelId: 'model-writer',
      draft,
      employees,
      onProgress: event => progress.push(event),
    })

    assert.equal(result.title, 'Market report')
    assert.deepEqual(result.nodes.map(node => node.subscriptionId), ['sub-research', 'sub-writer'])
    assert.deepEqual(progress.map(event => [event.type, event.data.subscriptionId]), [
      ['arrangement_plan_ready', undefined],
      ['arrangement_employee_considering', 'sub-research'],
      ['arrangement_employee_considering', 'sub-writer'],
      ['arrangement_employee_selected', 'sub-research'],
      ['arrangement_employee_selected', 'sub-writer'],
    ])
    assert.equal(worker?.prompts.length, 1)
    assert.match(worker?.prompts[0] ?? '', /Prepare a market report\./)
    assert.doesNotMatch(worker?.prompts[0] ?? '', /不调用工具/)
    assert.match(capturedOptions?.context.transformSystemPrompt?.('You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.') ?? '', /不调用工具/)
    assert.equal(capturedOptions?.context.taskId, 'planning-a')
    assert.equal(capturedOptions?.context.runId, 'planning-a')
    assert.equal(capturedOptions?.context.subscriptionId, 'sub-writer')
    assert.equal(capturedOptions?.context.modelId, 'model-writer')
    assert.equal(capturedOptions?.context.resumeSessionFile, undefined)
    assert.deepEqual(capturedOptions?.context.toolPolicy?.allowedTools, [])
    assert.equal(capturedOptions?.context.toolPolicy?.commandPolicy, 'disabled')
    assert.equal(capturedOptions?.context.toolPolicy?.approvalMode, 'auto-approve')
    assert.equal(worker?.disposeCalls.length, 1)

    const controller = new AbortController()
    controller.abort()
    assert.equal(worker?.abortCalls.length, 0)
  })

  it('uses the selected model for the planning worker', async () => {
    let capturedOptions: PiTaskWorkerOptions | undefined
    const planningEmployees = employees.map((employee, index) => index === 0
      ? { ...employee, allowedModels: [...employee.allowedModels, 'deepseek-v4.1-flash'] }
      : employee)
    const planner = new PiArrangementPlanner({
      gatewayUrl: 'http://gateway.test/v1', workspaceRoot: 'C:/workspace',
      getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {},
      createWorker: options => {
        capturedOptions = options
        return new FakeWorker(options)
      },
    })

    await planner.plan({
      planningId: 'planning-selected-model', draft, employees: planningEmployees,
      plannerModelId: 'deepseek-v4.1-flash', onProgress: () => {},
    })

    assert.equal(capturedOptions?.context.modelId, 'deepseek-v4.1-flash')
  })

  it('reports when the selected planner model is not configured by the gateway', async () => {
    const providerError = new Error('404: {"message":"Model \\"deepseek-v4.1-flash\\" is not supported by any configured account in this group","type":"model_not_found"}')
    let disposeCalls = 0
    const planningEmployees = [{ ...employees[0]!, allowedModels: ['deepseek-v4.1-flash'] }]
    const planner = new PiArrangementPlanner({
      gatewayUrl: 'http://gateway.test/v1', workspaceRoot: 'C:/workspace',
      getRefreshToken: () => 'refresh-token', onAuthenticationRequired: () => {},
      createWorker: () => ({
        async run() { throw providerError },
        async abort() {},
        async dispose() { disposeCalls += 1 },
      }),
    })

    await assert.rejects(
      planner.plan({
        planningId: 'planning-unsupported-model', draft, employees: planningEmployees,
        plannerModelId: 'deepseek-v4.1-flash', onProgress: () => {},
      }),
      error => error instanceof AppError &&
        error.message === '当前选择的模型未配置在服务端账号组中。请管理员同步可用模型，或选择其他模型后重试。' &&
        error.cause === providerError,
    )
    assert.equal(disposeCalls, 1)
  })

  it('cancels the independent worker through the planner port', async () => {
    let releaseRun: (() => void) | undefined
    let worker: FakeWorker | undefined
    const planner = new PiArrangementPlanner({
      gatewayUrl: 'http://gateway.test/v1',
      workspaceRoot: 'C:/workspace',
      getRefreshToken: () => 'refresh-token',
      onAuthenticationRequired: () => {},
      createWorker: options => {
        worker = new FakeWorker(options)
        worker.run = async () => await new Promise<void>(resolve => { releaseRun = resolve })
        return worker
      },
    })
    const planning = planner.plan({ planningId: 'planning-port-cancel', modelId: 'model-research', draft, employees, onProgress: () => {} })
    await new Promise<void>(resolve => setImmediate(resolve))
    planner.cancel('planning-port-cancel')
    releaseRun?.()

    await assert.rejects(planning, error => error instanceof DOMException && error.name === 'AbortError')
    assert.equal(worker?.abortCalls.length, 1)
    assert.equal(worker?.disposeCalls.length, 1)
  })

  it('aborts the independent worker when planning is cancelled', async () => {
    let releaseRun: (() => void) | undefined
    let worker: FakeWorker | undefined
    const planner = new PiArrangementPlanner({
      gatewayUrl: 'http://gateway.test/v1',
      workspaceRoot: 'C:/workspace',
      getRefreshToken: () => 'refresh-token',
      onAuthenticationRequired: () => {},
      createWorker: options => {
        worker = new FakeWorker(options)
        worker.run = async () => await new Promise<void>(resolve => { releaseRun = resolve })
        return worker
      },
    })
    const controller = new AbortController()
    const planning = planner.plan({
      planningId: 'planning-a',
      modelId: 'model-research',
      draft,
      employees,
      signal: controller.signal,
      onProgress: () => {},
    })

    controller.abort()
    releaseRun?.()

    await assert.rejects(planning, error => error instanceof DOMException && error.name === 'AbortError')
    assert.equal(worker?.abortCalls.length, 1)
    assert.equal(worker?.disposeCalls.length, 1)
  })
})

const sendChunk = writeResponseDelta

describe('submit_plan with the installed SDK and a local simulated gateway', () => {
  const task = { id: 'research', stepId: 'step', title: 'Research', subscriptionId: 'sub-research', modelId: 'model-research',
    instruction: 'Research and report', objective: 'Verify facts', expectedOutput: 'Facts', dependsOn: [], deliverables: [] }
  const plan = { title: 'Research draft', nodes: [task], candidateMatches: [], unresolvedSteps: [],
    intentAnalysis: { summary: 'Research', steps: [{ id: 'step', title: 'Research', requiredCapabilities: [], dependsOn: [] }] } }
  const valid = JSON.stringify(plan)
  type Reply = { body?: string; args?: string; tool?: string; duplicate?: boolean; finish?: string; reject?: string }
  type Request = { messages: Array<{ role: string; content: string }>; tools?: Array<{ function: { name: string; parameters: { properties: Record<string, unknown> } } }>; response_format?: unknown }

  function assertScheduledProtocol(request: Request): void {
    const system = request.messages[0]!.content
    assert.match(system, /五个顶层字段必须返回.*其他顶层字段仅在本系统提示的补充协议明确允许时/)
    assert.match(system, /【定时编排补充协议】\n在五个必填顶层字段之外，按下方执行条件规则填写或省略 completionRequirements/)
    assert.match(system, /纯本地任务.*省略此字段/)
    assert.ok(system.includes(scheduledTriggerPlanningRules))
    assert.match(request.messages[1]!.content, /"scheduledContext": \{\s*"managedBy": "client",\s*"triggerConfigured": true,\s*"timezone": "Asia\/Shanghai",\s*"executionPhase": "after-trigger"/)
    assert.doesNotMatch(request.messages[1]!.content, /"scheduledAt"|"recurrence"/)
    assert.doesNotMatch(system, /顶层只能返回上述五个字段|所有顶层字段都必须返回/)
  }

  async function run(replies: Reply[], mode: 'default' | 'restricted' | 'scheduled' | 'probe' | 'packaged' | 'probe-scheduled' | 'disabled' = 'default', goal = draft.goal) {
    const root = await mkdtemp(join(tmpdir(), 'submit-plan-'))
    const requests: Request[] = []
    const corrections: number[] = []
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const reply = replies[requests.length]
      requests.push(fixtureTranscript(JSON.parse(Buffer.concat(chunks).toString())) as Request)
      if (!reply || reply.reject) {
        response.writeHead(400, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: { code: 'unsupported_parameter', param: reply?.reject, message: 'Unsupported parameter' } }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      sendChunk(response, { role: 'assistant', content: reply.body ?? '' })
      if (reply.args !== undefined) {
        const name = reply.tool ?? 'submit_plan'
        sendChunk(response, { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name, arguments: reply.args.slice(0, 13) } }] })
        for (let i = 13; i < reply.args.length; i += 503) {
          sendChunk(response, { tool_calls: [{ index: 0, function: { arguments: reply.args.slice(i, i + 503) } }] })
        }
        if (reply.duplicate) sendChunk(response, { tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name, arguments: valid } }] })
      }
      sendChunk(response, {}, reply.finish ?? (reply.args !== undefined ? 'tool_calls' : 'stop'))
      endResponse(response)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const gatewayUrl = `http://127.0.0.1:${address.port}/v1`
    const prior = process.env.SEP_VERIFIED_SUBMIT_PLAN_MODELS
    const progress: ArrangementPlanningProgress[] = []
    const diagnostics: string[] = []
    const removeSink = addLogSink(record => {
      if (record.message === 'planning submission probe') diagnostics.push(formatRuntimeLog(record) ?? '')
    })
    if (mode === 'restricted') process.env.SEP_VERIFIED_SUBMIT_PLAN_MODELS = JSON.stringify([
      { gatewayUrl: gatewayUrl + '/other', modelId: 'model-research' }, { gatewayUrl, modelId: 'other' },
    ])
    else if (mode === 'disabled') process.env.SEP_VERIFIED_SUBMIT_PLAN_MODELS = '[]'
    else delete process.env.SEP_VERIFIED_SUBMIT_PLAN_MODELS
    const planner = new PiArrangementPlanner({ gatewayUrl, workspaceRoot: root,
      development: mode !== 'packaged',
      getRefreshToken: () => 'mock', onAuthenticationRequired() {},
      createWorker: options => new PiTaskWorker({ ...options,
        createTokenManager: () => ({ initialize: async () => {}, getValidToken: async () => 'mock', stop() {} }),
      }),
    })
    try {
      const probeSubmission = ['probe', 'packaged', 'probe-scheduled'].includes(mode)
      const result = await planner.plan({ planningId: 'test-submission', draft: { ...draft, goal, probeSubmission }, employees, modelId: 'model-research',
        scheduledContext: mode === 'scheduled' || mode === 'probe-scheduled' ? scheduledPlanningContext({ timezone: 'Asia/Shanghai' }) : undefined,
        onProgress: event => progress.push(event), onCorrection: attempt => corrections.push(attempt) })
      return { requests, corrections, diagnostics, progress, result, error: undefined }
    } catch (error) { return { requests, corrections, diagnostics, progress, result: undefined, error } }
    finally {
      removeSink()
      if (prior === undefined) delete process.env.SEP_VERIFIED_SUBMIT_PLAN_MODELS
      else process.env.SEP_VERIFIED_SUBMIT_PLAN_MODELS = prior
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    }
  }

  it('accepts only the complete streamed arguments, with no execution or extra turn', async () => {
    const instruction = 'Research "北区". '.repeat(630).trim()
    const { requests, result, error } = await run([{ body: '这是方案说明，不是 JSON。', args: JSON.stringify({ ...plan, nodes: [{ ...task, instruction }] }) }])
    assert.ifError(error)
    assert.equal(requests.length, 1)
    assert.equal(result?.nodes[0]?.instruction, instruction)
    assert.deepEqual(requests[0]?.tools?.map(tool => tool.function.name), ['submit_plan'])
    assert.equal(requests[0]?.tools?.[0]?.function.parameters.properties.completionRequirements, undefined)
    assert.equal(requests[0]?.tools?.[0]?.function.parameters.properties.requiredConnectors, undefined)
    assert.equal(requests[0]?.response_format, undefined)
    const system = requests[0]!.messages[0]!.content
    assert.match(system, /submit_plan/)
    assert.doesNotMatch(system, /不调用工具|只返回一个合法 JSON|只输出符合协议的严格 JSON/)
    assert.doesNotMatch(system, /定时编排补充协议|completionRequirements/)
  })

  for (const [name, first, diagnostic] of [
    ['missing call despite valid body', { body: valid }, /没有收到 submit_plan/],
    ['incomplete JSON', { args: valid.slice(0, -1) }, /JSON/],
    ['truncated response', { args: valid, finish: 'length' }, /截断/],
    ['duplicate calls', { args: valid, duplicate: true }, /一次只能提交/],
    ['foreign tool', { args: valid, tool: 'bash' }, /只允许 submit_plan/],
    ['missing field', { args: '{}' }, /title/],
    ['invalid dependency type', { args: valid.replace('"dependsOn":[]', '"dependsOn":"bad"') }, /nodes\[0\].dependsOn/],
    ['employee', { args: valid.replace('sub-research', 'sub-paused') }, /nodes\[0\].subscriptionId/],
    ['model', { args: valid.replace('model-research', 'model-writer') }, /nodes\[0\].modelId/],
    ['dependency', { args: valid.replace('"dependsOn":[]', '"dependsOn":["missing"]') }, /依赖|dependsOn/],
  ] as const) it(`requests a focused resubmission for ${name}`, async () => {
    const { requests, corrections, result, error } = await run([first, { args: valid }])
    assert.ifError(error)
    assert.equal(result?.title, plan.title)
    assert.deepEqual(corrections, [1])
    assert.equal(requests.length, 2)
    const repair = requests[1]!.messages.at(-1)!.content
    assert.match(repair, diagnostic)
    assert.doesNotMatch(repair, /本轮规划数据：/)
    if (name === 'model') assert.match(repair, /Research draft/)
  })

  it('stops repeated missing submissions without accepting a JSON body', async () => {
    const { requests, error, result } = await run([{ body: valid }, { body: valid }])
    assert.equal(result, undefined)
    assert.ok(error instanceof AppError && error.details?.correctionStop === 'repeated-error')
    assert.equal(requests.length, 2)
  })

  it('distinguishes corrected submissions from fallback in development diagnostics', async () => {
    const submitted = await run([{ body: valid }, { args: valid }], 'probe')
    assert.ifError(submitted.error)
    assert.equal(submitted.requests[0]?.tools?.[0]?.function.name, 'submit_plan')
    assert.match(submitted.diagnostics[1]!, /草稿校验失败[\s\S]*missing/)
    const success = submitted.diagnostics.at(-1)!
    for (const text of ['规划模式：submit_plan', '草稿校验通过', '工具调用结果：submitted', `参数字符数：${valid.length}`, '已修正次数：1']) {
      assert.ok(success.includes(text), success)
    }
    assert.doesNotMatch(success, /Research draft|sub-research|Prepare a market report/)
    const messages = submitted.progress.filter(event => event.type === 'arrangement_submission_probe').map(event => event.data.message)
    assert.match(messages.at(-1)!, /submit_plan · 草稿校验通过 · 参数 \d+ 字符 · 已修正 1 次/)
    const fallback = await run([{ reject: 'tools' }, { body: valid }], 'probe')
    assert.ifError(fallback.error)
    assert.match(fallback.diagnostics.at(-1)!, /规划模式：json-fallback[\s\S]*草稿校验通过/)
    assert.equal(fallback.requests[1]?.tools?.length ?? 0, 0)
  })

  for (const mode of ['restricted', 'disabled'] as const) it(`keeps the JSON path for ${mode} planning`, async () => {
    const { requests, result, diagnostics, error } = await run([{ body: valid }], mode)
    assert.deepEqual(diagnostics, [])
    assert.ifError(error)
    assert.equal(result?.title, plan.title)
    assert.equal(requests[0]?.tools?.length ?? 0, 0)
    assert.doesNotMatch(requests[0]!.messages[0]!.content, /submit_plan/)
  })

  it('uses submit_plan by default in packaged clients without exposing development diagnostics', async () => {
    const { requests, result, error, diagnostics } = await run([{ args: valid }], 'packaged')
    assert.ifError(error)
    assert.equal(result?.title, plan.title)
    assert.deepEqual(requests[0]?.tools?.map(tool => tool.function.name), ['submit_plan'])
    assert.deepEqual(diagnostics, [])
  })

  const scheduled = { ...plan, assessmentItems: [{ kind: 'external', title: 'Research', source: 'market report' }],
    completionRequirements: [{ kind: 'query', id: 'lookup', tool: 'inventory' },
      { kind: 'action', id: 'send', tool: 'notify', action: 'send', target: 'team',
        when: { queryId: 'lookup', path: ['stock'], operator: 'lt', value: 100 } }] }
  const scheduledArgs = JSON.stringify(scheduled)
  for (const mode of ['scheduled', 'probe-scheduled'] as const) it(`preserves ${mode} rules, results and conditions by default`, async () => {
    const { requests, result, error, diagnostics } = await run([{ args: scheduledArgs }], mode)
    assert.ifError(error)
    assert.equal(requests.length, 1)
    assert.deepEqual(diagnostics, [])
    assert.deepEqual(requests[0]?.tools?.map(tool => tool.function.name), ['submit_plan'])
    const properties = requests[0]?.tools?.[0]?.function.parameters.properties
    assert.ok(properties?.assessmentItems && properties.completionRequirements && properties.requiredConnectors)
    assertScheduledProtocol(requests[0]!)
    assert.deepEqual(result?.completionRequirements, scheduled.completionRequirements)
    assert.deepEqual(result?.assessmentItems, scheduled.assessmentItems)
  })

  it('repairs unknown connector IDs in both scheduled submission modes', async () => {
    const invalid = JSON.stringify({ ...plan, requiredConnectors: ['unknown-connector'] })
    for (const replies of [[{ args: invalid }, { args: valid }], [{ reject: 'tools' }, { body: invalid }, { body: valid }]]) {
      const answer = await run(replies, 'scheduled')
      assert.ifError(answer.error)
      assert.deepEqual(answer.corrections, [1])
      assert.match(answer.requests.at(-1)!.messages.at(-1)!.content, /requiredConnectors/)
      assert.equal(answer.result?.requiredConnectors, undefined)
    }
  })

  it('repairs invalid scheduled query references before accepting a submission', async () => {
    const invalid = scheduledArgs.replace('"queryId":"lookup"', '"queryId":"absent"')
    const { requests, result, error, corrections } = await run([{ args: invalid }, { args: scheduledArgs }], 'scheduled')
    assert.ifError(error)
    assert.deepEqual(corrections, [1])
    assert.match(requests[1]!.messages.at(-1)!.content, /completionRequirements/)
    assert.deepEqual(result?.completionRequirements, scheduled.completionRequirements)
  })

  it('accepts a local scheduled plan without completionRequirements', async () => {
    const { requests, result, error, corrections } = await run([{ args: valid }], 'scheduled')
    assert.ifError(error)
    assert.equal(requests.length, 1)
    assertScheduledProtocol(requests[0]!)
    assert.equal(result?.title, plan.title)
    assert.equal(result?.completionRequirements, undefined)
    assert.deepEqual(corrections, [])
  })

  it('keeps scheduled rules on a clean JSON fallback after a tools rejection', async () => {
    const invalid = scheduledArgs.replace('"queryId":"lookup"', '"queryId":"absent"')
    const { requests, result, error, corrections } = await run([{ reject: 'tools' }, { body: invalid }, { body: scheduledArgs }], 'scheduled')
    assert.ifError(error)
    assert.equal(requests.length, 3)
    for (const request of requests.slice(1)) {
      assert.equal(request.tools?.length ?? 0, 0)
      assertScheduledProtocol(request)
      assert.doesNotMatch(JSON.stringify(request.messages), /submit_plan/)
    }
    assert.deepEqual(corrections, [1])
    assert.match(requests[2]!.messages.at(-1)!.content, /completionRequirements[\s\S]*系统补充协议中适用的顶层字段/)
    assert.deepEqual(result?.completionRequirements, scheduled.completionRequirements)
  })

  const blocked = (reasonCode?: string, evidence: Record<string, unknown> = {}) => JSON.stringify({ ...plan, nodes: [], unresolvedSteps: [
    { stepId: 'step', reasonCode, reason: '本步骤暂未安排', requiredCapabilities: [], ...evidence },
  ] })
  const inputGap = { kind: 'business-input', source: 'market report', missing: '目标市场范围' }
  const skillGap = { kind: 'professional-capability', source: 'market report', missing: '专业市场分析' }
  const missingInputArgs = blocked('BUSINESS_INPUT_MISSING', { gaps: [inputGap] })

  for (const [reasonCode, channel, fallback] of [
    ['MISSING_TRIGGER_TIME', '钉钉', false],
    ['SCHEDULER_CAPABILITY_REQUIRED', '飞书', false],
    ['EXTERNAL_AUTH_UNVERIFIED', '企业微信', true],
  ] as const) it(`repairs ${reasonCode} without replacing a ${channel} send with a draft`, async () => {
    const goal = `在指定时间通过${channel}向测试收件人发送“测试”，核验发送结果。`
    const instruction = `确认收件人无歧义，通过${channel}向测试收件人实际发送“测试”，核验并报告结果；结果不明确时不重复发送。`
    const ready = JSON.stringify({ ...plan, nodes: [{ ...task, instruction, expectedOutput: '实际发送状态' }] })
    const replies = fallback ? [{ reject: 'tools' }, { body: blocked(reasonCode) }, { body: ready }]
      : [{ args: blocked(reasonCode) }, { args: ready }]
    const { error, result, requests, corrections } = await run(replies, 'scheduled', goal)
    assert.ifError(error)
    for (const request of requests) assertScheduledProtocol(request)
    assert.deepEqual(corrections, [1])
    assert.equal(requests.length, replies.length)
    assert.match(requests.at(-1)!.messages.at(-1)!.content, /unresolvedSteps\[0\]\.reasonCode/)
    assert.equal(result?.nodes[0]?.instruction, instruction)
    assert.deepEqual(result?.nodes[0]?.deliverables, [])
    assert.equal(result?.unresolvedSteps, undefined)
  })

  for (const [code, fallback] of [['EMPLOYEE_CAPABILITY_MISSING', false], ['BUSINESS_INPUT_MISSING', true]] as const) {
    it(`rechecks a compound scheduling refusal labelled ${code}`, async () => {
      const goal = '在指定时间通过钉钉向测试收件人发送“测试”并核验。'
      const refusal = JSON.stringify({ ...plan, nodes: [], unresolvedSteps: [{ stepId: 'step', reasonCode: code,
        reason: '没有明确具备在指定时间执行并核验发送结果的员工；同时用户未提供具体发送时间。', requiredCapabilities: [] }] })
      const corrected = JSON.stringify({ ...plan, nodes: [{ ...task, instruction: '通过钉钉向测试收件人发送“测试”并核验。' }] })
      const answer = await run(fallback ? [{ reject: 'tools' }, { body: refusal }, { body: corrected }]
        : [{ args: refusal }, { args: corrected }], 'scheduled', goal)
      assert.ifError(answer.error)
      assert.deepEqual(answer.corrections, [1])
      assert.match(answer.requests.at(-1)!.messages.at(-1)!.content, /gaps/)
      assert.equal(answer.result?.nodes.length, 1)
    })
  }

  it('preserves real business and employee blockers, including after a correction', async () => {
    const missingInput = await run([{ args: missingInputArgs }], 'scheduled')
    const missingSkill = await run([{ args: blocked('MISSING_TRIGGER_TIME') }, { args: blocked('EMPLOYEE_CAPABILITY_MISSING',
      { gaps: [skillGap], requiredCapabilities: [skillGap.missing] }) }], 'scheduled')
    for (const [answer, corrections, requiredCapabilities] of [[missingInput, [], []], [missingSkill, [1], [skillGap.missing]]] as const) {
      assert.ifError(answer.error)
      assert.deepEqual(answer.corrections, corrections)
      assert.deepEqual(answer.result?.nodes, [])
      assert.deepEqual(answer.result?.unresolvedSteps, [{ stepId: 'step', reason: '本步骤暂未安排', requiredCapabilities }])
    }
  })

  it('rechecks every gap against the goal, required capabilities and active employee catalog', async () => {
    for (const invalid of [
      blocked('BUSINESS_INPUT_MISSING', { gaps: [inputGap, { ...inputGap, kind: 'client-trigger' }] }),
      blocked('BUSINESS_INPUT_MISSING', { gaps: [{ ...inputGap, source: 'not in this goal' }] }),
      blocked('EMPLOYEE_CAPABILITY_MISSING', { gaps: [skillGap] }),
      blocked('EMPLOYEE_CAPABILITY_MISSING', { gaps: [{ ...skillGap, kind: 'external-access' }], requiredCapabilities: [skillGap.missing] }),
      blocked('NO_AUTHORIZED_EMPLOYEE'),
    ]) {
      const answer = await run([{ args: invalid }, { args: missingInputArgs }], 'scheduled')
      assert.ifError(answer.error)
      assert.deepEqual(answer.corrections, [1])
      assert.equal(answer.result?.unresolvedSteps?.length, 1)
    }
  })

  for (const fallback of [false, true]) for (const capability of [false, true]) {
    it(`repairs a relabelled trigger ${capability ? 'skill' : 'time'} in ${fallback ? 'JSON' : 'submit_plan'}`, async () => {
      const goal = '在指定时间通过钉钉向测试收件人发送“测试”并核验。'
      const source = '在指定时间'
      const invalid = capability ? blocked('EMPLOYEE_CAPABILITY_MISSING', { requiredCapabilities: ['定时触发'],
        gaps: [{ kind: 'professional-capability', source, missing: '定时触发' }] })
        : blocked('BUSINESS_INPUT_MISSING', { gaps: [{ kind: 'business-input', source, missing: '具体发送时间' }] })
      const instruction = '通过钉钉向测试收件人发送“测试”并核验。'
      const ready = JSON.stringify({ ...plan, nodes: [{ ...task, instruction }] })
      const answer = await run(fallback ? [{ reject: 'tools' }, { body: invalid }, { body: ready }]
        : [{ args: invalid }, { args: ready }], 'scheduled', goal)
      assert.ifError(answer.error)
      assert.deepEqual(answer.corrections, [1])
      assert.equal(answer.result?.nodes[0]?.instruction, instruction)
      assert.equal(answer.result?.unresolvedSteps, undefined)
    })
  }

  for (const fallback of [false, true]) it(`checks scheduling facts independently of the excerpt in ${fallback ? 'JSON' : 'submit_plan'}`, async () => {
    const action = '通过钉钉向用户测试收件人发送消息'
    const goal = `在指定时间${action}，消息内容逐字为：测试。发送后核验结果并报告实际状态；如需登录或验证，按可用流程处理。`
    for (const [source, missing, skill] of [[action, '具体发送时间', false], [action, '定时触发', true],
      [`在指定时间${action}`, '具体的发送时分', false]] as const) {
      const invalid = blocked(skill ? 'EMPLOYEE_CAPABILITY_MISSING' : 'BUSINESS_INPUT_MISSING', {
        requiredCapabilities: skill ? [missing] : [], gaps: [{ kind: skill ? 'professional-capability' : 'business-input', source, missing }],
      })
      const ready = JSON.stringify({ ...plan, requiredConnectors: ['dingtalk'], nodes: [{ ...task, instruction: `${action}并核验。` }] })
      const answer = await run(fallback ? [{ reject: 'tools' }, { body: invalid }, { body: ready }]
        : [{ args: invalid }, { args: ready }], 'scheduled', goal)
      assert.ifError(answer.error)
      assert.deepEqual(answer.corrections, [1], missing)
      assert.deepEqual(answer.result?.requiredConnectors, ['dingtalk'])
      assert.equal(answer.result?.unresolvedSteps, undefined)
    }
  })

  it('repairs only the trigger in mixed evidence and keeps the missing business date', async () => {
    const goal = '在指定时间发送会议邀请。'
    const meeting = { kind: 'business-input', source: '会议邀请', missing: '会议开始时间' }
    const trigger = { kind: 'business-input', source: goal, missing: '具体发送时间' }
    const answer = await run([{ args: blocked('BUSINESS_INPUT_MISSING', { gaps: [meeting, trigger] }) },
      { args: blocked('BUSINESS_INPUT_MISSING', { gaps: [meeting] }) }], 'scheduled', goal)
    assert.ifError(answer.error)
    assert.deepEqual(answer.corrections, [1])
    assert.equal(answer.result?.unresolvedSteps?.length, 1)
    assert.deepEqual(answer.result?.nodes, [])
  })

  it('keeps business dates and professional work distinct from the trigger even in the same excerpt', async () => {
    for (const [source, missing, capability] of [
      ['统计指定时间范围内的订单', '订单起止日期', false],
      ['在指定时间发送会议邀请', '会议开始时间', false],
      ['查明历史邮件的具体发送时间', '具体发送时间', false],
      ['在指定时间完成法语同声传译', '法语同声传译', true],
      ['设计设备的定时触发电路', '定时触发电路设计', true],
    ] as const) {
      const gap = { kind: capability ? 'professional-capability' : 'business-input', source, missing }
      const refusal = blocked(capability ? 'EMPLOYEE_CAPABILITY_MISSING' : 'BUSINESS_INPUT_MISSING',
        { gaps: [gap], requiredCapabilities: capability ? [missing] : [] })
      const answer = await run([{ args: refusal }], 'scheduled', source)
      assert.ifError(answer.error)
      assert.deepEqual(answer.corrections, [], source)
      assert.equal(answer.result?.unresolvedSteps?.length, 1, source)
    }
  })

  it('fails closed on repeated scheduled misclassification without accepting an incomplete plan', async () => {
    const answer = await run([{ args: blocked('MISSING_TRIGGER_TIME') }, { args: blocked('MISSING_TRIGGER_TIME') }], 'scheduled')
    assert.equal(answer.result, undefined)
    assert.ok(answer.error instanceof AppError && answer.error.details?.correctionStop === 'repeated-error')
    assert.equal(answer.requests.length, 2)
  })

  it('requires a valid reason code only for scheduled blockers', async () => {
    const ordinary = await run([{ args: blocked() }])
    assert.ifError(ordinary.error)
    assert.deepEqual(ordinary.corrections, [])
    assert.doesNotMatch(ordinary.requests[0]!.messages[1]!.content, /scheduledContext/)
    for (const invalid of [blocked(), blocked('unknown')]) {
      const timed = await run([{ args: invalid }, { args: missingInputArgs }], 'scheduled')
      assert.ifError(timed.error)
      assert.deepEqual(timed.corrections, [1])
      assert.equal(timed.result?.unresolvedSteps?.length, 1)
    }
  })

  it('falls back once on an explicit tools rejection, but not on unrelated bad requests', async () => {
    const { requests, result, error } = await run([{ reject: 'tools' }, { body: valid }])
    assert.ifError(error)
    assert.equal(result?.title, plan.title)
    assert.equal(requests.length, 2)
    assert.equal(requests[1]?.tools?.length ?? 0, 0)
    assert.doesNotMatch(JSON.stringify(requests[1]?.messages), /submit_plan/)
    const unrelated = await run([{ reject: 'temperature' }])
    assert.ok(unrelated.error)
    assert.equal(unrelated.requests.length, 1)
  })
})

for (const scenario of ['thinking-stop', 'thinking-length', 'long-final', 'network-retry'] as const) {
  it(`real SDK planner reads only the final assistant body: ${scenario}`, { timeout: 15000 }, async t => {
    t.after(useLegacyJson())
    const root = await mkdtemp(join(tmpdir(), 'sep-planner-final-'))
    const instruction = 'Research the market. '.repeat(600).trim()
    const output = JSON.stringify({ title: 'Complete report', nodes: [{
      id: 'node-research', subscriptionId: 'sub-research', modelId: 'model-research',
      title: 'Research', instruction, knowledgeQuery: 'Internal market research methods', dependsOn: [],
    }] })
    assert.ok(output.length > 8192)
    const requests: Array<{ messages: Array<{ role: string; content: string }> }> = []
    const server = createServer((request, response) => {
      request.setEncoding('utf8')
      let body = ''
      request.on('data', chunk => { body += String(chunk) })
      request.on('end', () => {
        requests.push(fixtureTranscript(JSON.parse(body)) as typeof requests[number])
        if (scenario === 'network-retry' && requests.length === 1) {
          response.writeHead(503, { 'Content-Type': 'application/json' })
          response.end(JSON.stringify({ error: { message: 'temporary unavailable' } }))
          return
        }
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const valid = scenario === 'long-final' || requests.length > 1
        if (valid) sendChunk(response, { role: 'assistant', content: output })
        else sendChunk(response, { role: 'assistant', reasoning_content: 'Considering the requested plan.' })
        sendChunk(response, {}, !valid && scenario === 'thinking-length' ? 'length' : 'stop')
        endResponse(response)
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const planner = new PiArrangementPlanner({
      gatewayUrl: `http://127.0.0.1:${address.port}/v1`, workspaceRoot: root,
      getRefreshToken: () => 'mock', onAuthenticationRequired() {},
      createWorker: options => new PiTaskWorker({ ...options,
        runtime: { createSession: config => new PiCodingAgentAdapter().createSession({ ...config, mcpServers: [] }) },
        createTokenManager: () => ({ initialize: async () => {}, getValidToken: async () => 'mock', stop() {} }),
      }),
    })
    try {
      const result = planner.plan({ planningId: 'planning-final-sdk', draft, employees, onProgress() {} })
      assert.equal((await result).nodes[0]?.instruction, instruction)
      assert.equal(requests.length, scenario === 'long-final' ? 1 : 2)
      for (const request of requests) {
        const system = request.messages.find(message => message.role === 'system')?.content ?? ''
        assert.ok(system.startsWith('你运行在 Pi 中。'))
        assert.equal(system.split(ARRANGEMENT_PLANNER_RULES).length - 1, 1, `Unexpected system prompt: ${JSON.stringify(system)}`)
        assert.match(system, /可用工具：\n无/)
        assert.match(system, /主要文档：.*README\.md/)
        assert.ok(system.includes(`当前工作目录：${root.replace(/\\/g, '/')}`))
        assert.doesNotMatch(system, /expert coding assistant|Current working directory:/)
        assert.equal(request.messages.filter(message => message.role === 'user' && message.content.startsWith('目前是自动编排的第一阶段')).length, 1)
      }
      if (scenario === 'thinking-stop' || scenario === 'thinking-length') {
        const repair = requests[1]!.messages.filter(message => message.role === 'user').at(-1)?.content
        assert.equal(repair, buildArrangementPlannerRepairPrompt('response-assembly', buildArrangementPlannerInput(draft, employees, 'authorized'),
          new AppError('PLANNING_FAILED', { details: { reason: scenario === 'thinking-length' ? 'output-truncated' : 'empty-response' } })))
      }
      if (scenario === 'network-retry') assert.deepEqual(requests[1]!.messages, requests[0]!.messages)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    }
  })
}

for (const invalidTools of [false, true]) {
  it(`real SDK planner: ${invalidTools ? 'stops malformed tool loops after the first response' : 'generates a draft without advertising tools'}`, { timeout: 15000 }, async t => {
    t.after(useLegacyJson())
    const root = await mkdtemp(join(tmpdir(), 'sep-planner-no-tools-'))
    const requests: Array<{ tools?: unknown[] }> = []
    const server = createServer((request, response) => {
      request.setEncoding('utf8')
      let body = ''
      request.on('data', chunk => { body += String(chunk) })
      request.on('end', () => {
        requests.push(fixtureTranscript(JSON.parse(body)) as typeof requests[number])
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (invalidTools && requests.length === 1) {
          // Reproduce the persisted failing session: empty bash arguments plus unknown "tool".
          sendChunk(response, { role: 'assistant', tool_calls: [
            { index: 0, id: 'empty-bash', type: 'function', function: { name: 'bash', arguments: '{}' } },
            { index: 1, id: 'unknown-tool', type: 'function', function: { name: 'tool', arguments: '{"command":"echo generating workflow"}' } },
          ] })
          sendChunk(response, {}, 'tool_calls')
        } else {
          sendChunk(response, { role: 'assistant', content: JSON.stringify({ title: 'Market report', nodes: [{
            id: 'node-1', subscriptionId: 'sub-research', modelId: 'model-research', title: 'Research',
            instruction: 'Research the market', expectedOutput: 'Facts', dependsOn: [], skillIds: [], requiresUserConfirmation: false,
            knowledgeQuery: 'Internal market research methods and historical results',
          }] }) })
          sendChunk(response, {}, 'stop')
        }
        endResponse(response)
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    let approvals = 0
    const progress: ArrangementPlanningProgress[] = []
    const planner = new PiArrangementPlanner({
      gatewayUrl: `http://127.0.0.1:${address.port}/v1`, workspaceRoot: root,
      getRefreshToken: () => 'test-refresh', onAuthenticationRequired: () => {},
      createWorker: options => new PiTaskWorker({
        ...options,
        onApprovalRequest: async () => { approvals++; return false },
        createTokenManager: () => ({ initialize: async () => {}, getValidToken: async () => 'test-token', stop: () => {} }),
      }),
    })
    try {
      const result = planner.plan({ planningId: 'planning-sdk-test', modelId: 'model-research', draft, employees, onProgress: event => progress.push(event) })
      if (invalidTools) {
        await assert.rejects(result, error => error instanceof Error && /工具调用/.test(error.message))
        assert.equal(progress.some(event => event.type === 'arrangement_employee_selected'), false)
      } else {
        assert.equal((await result).nodes.length, 1)
      }
      assert.equal(requests.length, 1, 'planning must not loop through tool errors')
      const advertisedToolNames = (requests[0]?.tools ?? []).map(tool => {
        if (!tool || typeof tool !== 'object') return null
        const name = (tool as { function?: { name?: unknown } }).function?.name
        return typeof name === 'string' ? name : null
      })
      assert.deepEqual(advertisedToolNames, [], 'planning must not advertise the removed web search or execution tools')
      assert.equal(approvals, 0)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    }
  })
}
