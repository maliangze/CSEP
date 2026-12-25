import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { endResponse, fixtureTranscript, writeResponseDelta } from '../../scripts/responses-test-fixture'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskRuntime } from './task-runtime'
import { TaskManager } from './task-manager'
import { TaskRunStore } from '../data/task-run-store'
import { WorkPlanStore } from '../data/work-plan-store'
import { ConversationContextStore } from '../domain/conversation-context'
import { effectivePermissionPolicy } from '../domain/arrangement-plan'
import { ConversationService, type ConversationServiceDependencies } from '../service/conversation-service'
import { PiTaskWorker, type PiTaskWorkerOptions } from '../pi/sdk/pi-task-worker'

for (const general of [false, true]) {
  test(`${general ? 'general' : 'employee'} conversation sends the current identity and model on follow-ups and after restart`, { timeout: 30_000 }, async t => {
    const requests: Array<ReturnType<typeof fixtureTranscript> & { model: string }> = []
    const server = createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', chunk => { body += String(chunk) })
      request.on('end', () => {
        const requestBody = JSON.parse(body) as Record<string, unknown>
        assert.ok(typeof requestBody.model === 'string')
        const input = { ...fixtureTranscript(requestBody), model: requestBody.model }
        requests.push(input)
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        writeResponseDelta(response, { content: `Reply ${requests.length}` }, 'stop')
        endResponse(response)
      })
    })
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) })
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const root = await mkdtemp(join(tmpdir(), 'sep-conversation-model-'))
    const owner = { memberId: 'member', enterpriseId: 'enterprise' }
    const manager = new TaskManager(root), runs = new TaskRunStore(root), plans = new WorkPlanStore(root)
    const contexts: PiTaskWorkerOptions['context'][] = []
    const authorize = async (subscriptionId: string, modelId = 'model-a') => ({
      subscriptionId, modelId, gatewayUrl: `http://127.0.0.1:${address.port}/v1`,
      modelDisplayName: modelId === 'model-a' ? '模型甲' : undefined,
      employeeProfile: { name: '市场分析专家（数据版）' }, systemPrompt: '伙伴业务要求：参考市场数据。',
    })
    const createRuntime = () => new TaskRuntime({
      taskManager: manager, taskRunStore: runs, workPlanStore: plans,
      resolveEmployee: subscriptionId => ({ subscriptionId, modelId: 'model-a', gatewayUrl: 'http://unused' }),
      authorizeEmployee: authorize, authorizeModel: modelId => authorize('employee', modelId),
      getRefreshToken: () => 'fixture', onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() {},
      createWorker: options => {
        contexts.push(options.context)
        return new PiTaskWorker({ ...options, createTokenManager: () => ({
          async initialize() {}, async getValidToken() { return 'test-only' }, stop() {},
        }) })
      },
    })
    let runtime = createRuntime()
    try {
      await manager.initialize()
      await manager.setCurrentUser(owner.memberId, owner.enterpriseId)
      const workspace = join(root, 'workspace')
      await mkdir(workspace)
      const task = await manager.createTask('model switch', 'first question', workspace, 'employee')
      await plans.save(owner, {
        schemaVersion: 1, id: task.id, owner, sourceDraftId: 'draft', sourceDraftRevision: 1,
        mode: 'conversation', title: task.title, goal: task.prompt, confirmedInputs: [], nodes: [],
        conversation: { ...(general ? { kind: 'general', modelId: 'model-a' } : {}), participants: [{ subscriptionId: 'employee', modelId: 'model-a' }], activeSubscriptionId: 'employee' },
        workspace: { mode: 'shared', path: task.workDir }, permissions: effectivePermissionPolicy({ preset: 'read-only' }),
        planHash: 'hash', createdAt: Date.now(),
      })
      const settle = async () => {
        for (let i = 0; i < 200; i++) {
          if ((await manager.getTask(task.id))?.activeRunId === null && !runtime.hasConversationRun(task.id)) return
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        assert.fail('conversation did not settle')
      }
      await runtime.executeTask(task.id, { conversation: true })
      await settle()
      const service = new ConversationService({ scope: { currentScope: () => owner }, taskManager: manager, workPlans: plans,
        employees: { authorize, authorizeModel: (modelId: string) => authorize('employee', modelId) },
      } as unknown as ConversationServiceDependencies)
      await service.switchModel(task.id, 'model-b')
      await runtime.continueConversation(task.id, 'second question')
      await settle()
      await runtime.stopAll()
      runtime = createRuntime()
      await runtime.continueConversation(task.id, 'third question')
      await settle()
      assert.deepEqual(contexts.map(context => context.modelId), ['model-a', 'model-b', 'model-b'])
      assert.equal(contexts[0].resumeSessionFile, undefined)
      assert.ok(contexts[1].resumeSessionFile?.startsWith(contexts[0].sessionDir))
      assert.equal(contexts[2].resumeSessionFile, contexts[1].resumeSessionFile)
      assert.deepEqual(requests.map(request => request.model), ['model-a', 'model-b', 'model-b'])
      for (const [index, request] of requests.entries()) {
        const system = request.messages.find(message => message.role === 'system' || message.role === 'developer')?.content
        assert.ok(typeof system === 'string')
        const role = general ? '宇彤枢云的通用助手' : '宇彤枢云的硅基伙伴「市场分析专家（数据版）」'
        assert.ok(system.includes(`当前角色："${role}"`))
        assert.ok(system.includes(`当前模型名称："${index === 0 ? '模型甲' : 'model-b'}"`))
        assert.equal(system.split('## 当前身份与模型').length, 2)
        assert.equal(system.includes('伙伴业务要求：参考市场数据。'), !general)
      }
      const records = await runs.list(owner, task.id)
      assert.deepEqual(records.map(record => record.modelId).sort(), ['model-a', 'model-b', 'model-b'])
      const history = await new ConversationContextStore(runs.getTaskDir(owner, task.id)).listMessages()
      assert.deepEqual(history.filter(message => message.role === 'user').map(message => message.content), ['first question', 'second question', 'third question'])
      assert.deepEqual(history.filter(message => message.role === 'assistant').map(message => message.content), ['Reply 1', 'Reply 2', 'Reply 3'])
    } finally { await runtime.stopAll(); await rm(root, { recursive: true, force: true }) }
  })
}
