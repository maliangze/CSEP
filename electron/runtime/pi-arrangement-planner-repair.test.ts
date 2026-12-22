import { after, before, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { PiArrangementPlanner } from './pi-arrangement-planner'
import { parseModelOutputJson } from '../common/model-output-json'
import { PiTaskWorker } from '../pi/sdk/pi-task-worker'
import type { PiAgentSessionConfig } from '../pi/sdk/pi-agent-runtime'
import type { ArrangementDraft } from '../domain/arrangement-plan'
import type { ArrangementPlannerEmployee } from '../domain/arrangement-planner'
import { scheduledPlanningContext } from '../domain/scheduled-planning'

const draft: ArrangementDraft = {
  id: 'draft', schemaVersion: 1, revision: 1, owner: { memberId: 'm', enterpriseId: 'e' },
  mode: 'auto', status: 'planning', title: '', goal: 'Prepare report', confirmedInputs: ['brief'],
  sharedSkillIds: [], conversation: null, nodes: [], workspace: { mode: 'shared', path: null },
  permissions: { preset: 'read-only' }, createdAt: 1, updatedAt: 1, lastPlanning: null,
}
const employees: ArrangementPlannerEmployee[] = [{ subscriptionId: 'sub', employeeId: 'emp', name: 'Researcher', status: 'ACTIVE', canExecute: true, source: 'authorized', allowedModels: ['model'] }]
const node = { id: 'node', subscriptionId: 'sub', modelId: 'model', title: 'Research', instruction: 'Research', knowledgeQuery: 'Internal standards', dependsOn: [] }
const valid = JSON.stringify({ title: 'Report', nodes: [node] })
type Reply = { text: string; stopReason?: string }

function harness(replies: Reply[], beforePrompt?: (index: number) => void) {
  const prompts: string[] = []
  let config: PiAgentSessionConfig | undefined
  let aborts = 0
  let disposals = 0
  const planner = new PiArrangementPlanner({
    gatewayUrl: 'http://gateway.test/v1', workspaceRoot: 'C:/workspace',
    getRefreshToken: () => 'token', onAuthenticationRequired() {},
    createWorker: options => new PiTaskWorker({ ...options,
      createTokenManager: () => ({ async initialize() {}, async getValidToken() { return 'token' }, stop() {} }),
      runtime: { async createSession(input) {
        config = input
        let reply: Reply = { text: '' }
        return {
          sessionId: 'session', sessionFile: null,
          async prompt(text) {
            const index = prompts.length
            prompts.push(text)
            beforePrompt?.(index)
            assert.ok(index < replies.length, 'unexpected extra request')
            reply = replies[index]!
          },
          getSettledResponse() { return reply },
          subscribe() { return () => {} },
          async abort() { aborts++ }, async dispose() { disposals++ },
        }
      } },
    }),
  })
  return { planner, prompts, get config() { return config }, get aborts() { return aborts }, get disposals() { return disposals } }
}

describe('JSON planning validation repair requests', () => {
  const previous = process.env.SEP_VERIFIED_SUBMIT_PLAN_MODELS
  before(() => { process.env.SEP_VERIFIED_SUBMIT_PLAN_MODELS = '[]' })
  after(() => {
    if (previous === undefined) delete process.env.SEP_VERIFIED_SUBMIT_PLAN_MODELS
    else process.env.SEP_VERIFIED_SUBMIT_PLAN_MODELS = previous
  })
  it('repairs only structural trailing commas without a second request or changes to strings', async () => {
    const title = 'Keep ,} ,] and escaped "quotes" and \\ paths'
    const text = `{"title":${JSON.stringify(title)},"nodes":[${JSON.stringify(node).slice(0, -1)},}, \n],}`
    assert.throws(() => parseModelOutputJson(text), SyntaxError)
    const h = harness([{ text, stopReason: 'stop' }])
    const plan = await h.planner.plan({ planningId: 'p', draft, employees, onProgress() {} })
    assert.equal(plan.title, title)
    assert.equal(plan.nodes.length, 1)
    assert.equal(h.prompts.length, 1)
  })

  it('does not invent values, close truncated output, or discard unrelated text', () => {
    for (const text of ['{,}', '[,]', '[1,,]', '{"a":,}', '{"a":1,', valid + '{}', valid + ' note', 'note ' + valid]) {
      assert.throws(() => parseModelOutputJson(text, { allowTrailingCommas: true }), SyntaxError)
    }
  })

  it('still requires an authorized employee after local syntax repair', async () => {
    const text = valid.replace('"sub"', '"missing"').slice(0, -1) + ',}'
    const h = harness([{ text }, { text: valid }])
    await h.planner.plan({ planningId: 'p', draft, employees, onProgress() {} })
    assert.match(h.prompts[1]!, /员工有效性检查/)
    assert.equal(h.prompts.length, 2)
  })

  for (const [response, expected] of [
    [{ text: '', stopReason: 'stop' }, '响应完整性检查'],
    [{ text: valid, stopReason: 'length' }, '响应完整性检查'],
    [{ text: 'PRIVATE_BAD_REPLY', stopReason: 'stop' }, '未能提取到规划 JSON'],
    [{ text: '{"title":', stopReason: 'stop' }, 'JSON 语法错误'],
    [{ text: '{"nodes":[]}', stopReason: 'stop' }, '输出结构与节点工作要求检查'],
    [{ text: JSON.stringify({ title: 'Bad', nodes: [{ ...node, deliverables: [], mediaRequirements: [{ id: 'image', kind: 'image', operation: 'generate', required: true }] }] }), stopReason: 'stop' }, '输出结构与节点工作要求检查'],
    [{ text: JSON.stringify({ title: 'Bad', nodes: [{ ...node, subscriptionId: 'missing' }] }), stopReason: 'stop' }, '员工有效性检查'],
    [{ text: JSON.stringify({ title: 'Bad', nodes: [{ ...node, modelId: 'missing' }] }), stopReason: 'stop' }, '模型有效性检查'],
    [{ text: JSON.stringify({ title: 'Bad', nodes: [{ ...node, dependsOn: ['missing'] }] }), stopReason: 'stop' }, '草稿与执行节点依赖检查'],
  ] satisfies Array<[Reply, string]>) it(`repairs ${expected} and then validates the full replacement`, async () => {
    const h = harness([response, { text: valid, stopReason: 'stop' }])
    const result = await h.planner.plan({ planningId: 'p', draft, employees, planningStage: 'authorized', onProgress() {} })
    assert.equal(result.title, 'Report')
    assert.equal(h.prompts.length, 2)
    assert.ok(h.prompts[0]!.startsWith('目前是自动编排的第一阶段'))
    assert.ok(h.prompts[1]!.includes(expected))
    assert.doesNotMatch(h.prompts[1]!, /PRIVATE_BAD_REPLY|stopReason|具体错误|第一阶段/)
    const data = (prompt: string) => {
      const text = prompt.includes('本轮规划数据：') ? prompt.slice(prompt.indexOf('本轮规划数据：')) : prompt
      return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
    }
    assert.deepEqual(data(h.prompts[1]!), data(h.prompts[0]!))
    assert.equal(typeof h.config?.transformSystemPrompt, 'function')
    assert.equal(h.config?.systemPrompt, undefined)
    assert.equal(h.disposals, 1)
  })

  it('accepts a corrected plan just before the 120-second deadline', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const h = harness([{ text: '{"title":' }, { text: valid }], index => {
      if (index === 1) t.mock.timers.tick(119_999)
    })
    const result = await h.planner.plan({ planningId: 'p', draft, employees, onProgress() {} })
    assert.equal(result.title, 'Report')
    assert.equal(h.prompts.length, 2)
    assert.equal(h.disposals, 1)
  })

  for (const scheduledDelivery of [false, true]) {
    it(`shares a single 120-second deadline across both corrections (scheduled: ${scheduledDelivery})`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      const h = harness([{ text: 'not JSON' }, { text: '{' }, { text: valid }], index => {
        if (index > 0) t.mock.timers.tick(60_000)
      })
      await assert.rejects(h.planner.plan({ planningId: 'p', draft, employees,
        scheduledContext: scheduledDelivery ? scheduledPlanningContext({ timezone: 'Asia/Shanghai' }) : undefined, onProgress() {} }),
        { code: 'PLANNING_FAILED', details: { correctionStop: 'correction-timeout' } })
      assert.equal(h.prompts.length, 3)
      assert.ok(h.aborts > 0)
      assert.equal(h.disposals, 1)
    })
  }

  it('stops on a repeated syntax rejection, even at a different offset', async () => {
    const h = harness([{ text: valid + '"', stopReason: 'stop' }, { text: ' ' + valid + '"', stopReason: 'stop' }])
    const attempts: number[] = []
    await assert.rejects(h.planner.plan({ planningId: 'p', draft, employees, onProgress() {}, onCorrection: n => attempts.push(n) }),
      { code: 'PLANNING_FAILED', details: { correctionStop: 'repeated-error' } })
    assert.equal(h.prompts.length, 2)
    assert.match(h.prompts[1]!, /结束后还有多余字符/)
    assert.deepEqual(attempts, [1])
  })

  it('stops after two corrections even when each rejection is different', async () => {
    const h = harness([{ text: 'not JSON' }, { text: '{' }, { text: '{"nodes":[]}' }])
    await assert.rejects(h.planner.plan({ planningId: 'p', draft, employees, onProgress() {} }),
      { code: 'PLANNING_FAILED', details: { correctionStop: 'attempt-limit' } })
    assert.equal(h.prompts.length, 3)
  })

  it('sends the exact attachment failure to the worker and accepts the corrected response', async () => {
    const attachment = { attachmentId: 'photo', sha256: 'a'.repeat(64) }
    const withAttachment = { ...draft, attachmentCandidates: [{ attachment, mustUse: true }] }
    const invalid = { title: 'Report', nodes: [{ ...node, inputRefs: [{ type: 'attachment', ...attachment, required: true, purpose: 'analysis' }] }] }
    const corrected = { title: 'Report', nodes: [{ ...node, inputRefs: [{ kind: 'attachment', attachment, required: true, purpose: 'analysis' }] }] }
    const h = harness([{ text: JSON.stringify(invalid), stopReason: 'stop' }, { text: JSON.stringify(corrected), stopReason: 'stop' }])
    const result = await h.planner.plan({ planningId: 'p', draft: withAttachment, employees, onProgress() {} })
    assert.equal(result.nodes[0]!.inputRefs![0]!.kind, 'attachment')
    assert.match(h.prompts[1]!, /nodes\[0\].inputRefs\[0\].kind/)
    assert.match(h.prompts[1]!, /"attachment": \{/)
    assert.match(h.prompts[1]!, /尚未执行/)
    assert.doesNotMatch(h.prompts[1]!, /stack|causeFingerprint/)
  })

  it('can cancel while the correction is in progress', async () => {
    const controller = new AbortController()
    const h = harness([{ text: 'not JSON', stopReason: 'stop' }, { text: valid, stopReason: 'stop' }], index => {
      if (index === 1) controller.abort()
    })
    await assert.rejects(h.planner.plan({ planningId: 'p', draft, employees, signal: controller.signal, onProgress() {} }), error => error instanceof Error && error.name === 'AbortError')
    assert.equal(h.prompts.length, 2)
    assert.ok(h.aborts > 0)
    assert.equal(h.disposals, 1)
  })

  it('does not repair provider or authentication failures', async () => {
    const failure = new Error('503 provider unavailable')
    const h = harness([{ text: valid }], () => { throw failure })
    await assert.rejects(h.planner.plan({ planningId: 'p', draft, employees, onProgress() {} }), error => error === failure)
    assert.equal(h.prompts.length, 1)
  })
})
