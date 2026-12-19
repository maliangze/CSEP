import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { compileFunction } from 'node:vm'
import * as ts from 'typescript'
import { z } from 'zod'
import * as arrangementPlan from '../domain/arrangement-plan'
import * as attachmentContracts from '../../src/shared/attachment-contracts'
import * as knowledgeSelection from '../../src/shared/knowledge-selection'
import * as arrangementFeedback from '../../src/shared/arrangement-feedback'
import { scheduledFollowupSchema } from '../../src/shared/scheduled-output-requirements'
import { workDiagnosticRequest } from '../domain/arrangement-diagnostic'
import { AppError } from '../errors/app-error'
import { INVOKE_CHANNELS } from './channels'
import type { Route } from './router'

function loadRoutes(): Route[] {
  const source = readFileSync(new URL('./routes/arrangement.ts', import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  const module = { exports: {} as { arrangementRoutes?: Route[] } }
  const dependencies: Record<string, unknown> = {
    electron: { dialog: {} },
    zod: { z },
    '../channels': { INVOKE_CHANNELS },
    '../../domain/arrangement-diagnostic': { workDiagnosticRequest },
    '../../domain/arrangement-plan': arrangementPlan,
    '../../errors/app-error': { AppError },
    '../../../src/shared/attachment-contracts': attachmentContracts,
    '../../../src/shared/knowledge-selection': knowledgeSelection,
    '../../../src/shared/arrangement-feedback': arrangementFeedback,
    '../../../src/shared/scheduled-output-requirements': { scheduledFollowupSchema },
    '../router': { NO_INPUT: z.undefined(), route: (channel: string, schema: z.ZodType, handle: Route['handle']) => ({ channel, schema, handle }) },
  }
  compileFunction(compiled, ['require', 'exports', 'module'])((id: string) => {
    assert.ok(Object.hasOwn(dependencies, id), `Unexpected dependency: ${id}`)
    return dependencies[id]
  }, module.exports, module)
  assert.ok(module.exports.arrangementRoutes)
  return module.exports.arrangementRoutes
}

const node = {
  id: 'node-1', stepId: 'step-1', subscriptionId: 'sub-a', modelId: 'model-a', title: 'Research',
  objective: 'Identify market opportunities', instruction: 'Compare competitors', expectedOutput: 'Word report',
  deliverables: [{ id: 'report', name: 'Report', format: 'docx', path: 'deliverables/report.docx', contentOutline: ['Findings'], acceptanceCriteria: ['Contains findings'] }],
  dependsOn: [], skillIds: [],
}
const document = {
  mode: 'manual', title: 'Report', goal: 'Build report', confirmedInputs: [], sharedSkillIds: [], conversation: null,
  nodes: [node], workspace: { mode: 'shared', path: null }, permissions: { preset: 'read-only' }, lastPlanning: null,
}

describe('arrangement work contract IPC', () => {
  it('reports inherited WeChat access separately from persisted desktop consent', async () => {
    const route = loadRoutes().find(entry => entry.channel === INVOKE_CHANNELS.ARRANGE_GET_PLAN)!
    const owner = { memberId: 'member', enterpriseId: 'enterprise' }
    const plan = { mode: 'conversation', owner, permissions: { preset: 'full-local' }, workspace: { path: 'workspace' } }
    let bound = true
    const context = { arrangements: { async getPlan() { return plan } }, wechat: {
      hasConversationFullFileAccess(...args: unknown[]) { assert.deepEqual(args, [owner, 'chat', 'workspace']); return bound },
    } }
    const get = () => route.handle(context as never, 'chat' as never)
    assert.deepEqual(await get(), { success: true, plan, wechatFullFileAccess: true })
    bound = false
    assert.deepEqual(await get(), { success: true, plan })
    bound = true
    plan.permissions.preset = 'workspace-edit'
    assert.deepEqual(await get(), { success: true, plan })
  })

  it('accepts 128 imported attachments and node bindings, rejecting 129', () => {
    const routes = loadRoutes()
    const create = routes.find(entry => entry.channel === INVOKE_CHANNELS.ARRANGE_CREATE_DRAFT)!
    const candidates = Array.from({ length: 128 }, (_, index) => ({ attachment: { attachmentId: `attachment-${index}`, sha256: 'a'.repeat(64) }, mustUse: false }))
    const inputRefs = candidates.map(candidate => ({ kind: 'attachment', attachment: candidate.attachment, required: true, purpose: 'analysis' }))
    const input = { ...document, attachmentCandidates: candidates, nodes: [{ ...node, inputRefs }] }
    assert.equal(create.schema.safeParse(input).success, true)
    assert.equal(create.schema.safeParse({ ...input, attachmentCandidates: [...candidates, candidates[0]] }).success, false)
    assert.equal(create.schema.safeParse({ ...input, nodes: [{ ...node, inputRefs: [...inputRefs, inputRefs[0]] }] }).success, false)
    const update = routes.find(entry => entry.channel === INVOKE_CHANNELS.ARRANGE_UPDATE_INPUTS)!
    const updateInput = { draftId: 'draft', expectedRevision: 1, inputs: { attachmentCandidates: candidates, nodes: [{ nodeId: node.id, inputRefs }] } }
    assert.equal(update.schema.safeParse(updateInput).success, true)
    assert.equal(update.schema.safeParse({ ...updateInput, inputs: { attachmentCandidates: [...candidates, candidates[0]] } }).success, false)
  })
  it('creates and starts automatic planning atomically using a validated submission key', async () => {
    const route = loadRoutes().find(entry => entry.channel === INVOKE_CHANNELS.ARRANGE_CREATE_AND_PLAN)!
    const input = { requestId: '9d93a254-e4d4-4231-9cf3-e4b58c7d331a', modelId: 'model-a', document: { ...document, mode: 'auto', nodes: [] } }
    assert.equal(route.schema.safeParse(input).success, true)
    for (const invalid of [{ ...input, requestId: '' }, { ...input, modelId: ' ' },
      { ...input, document: { ...input.document, nodes: [node] } }, { ...input, document: { ...input.document, mode: 'manual' } }]) {
      assert.equal(route.schema.safeParse(invalid).success, false)
    }
    const calls: unknown[] = []
    const context = { arrangements: { createAndPlan: async (...args: unknown[]) => { calls.push(args); return { draft: {}, progress: null } } } }
    await route.handle(context as never, route.schema.parse(input) as never)
    await route.handle(context as never, route.schema.parse({ ...input, probeSubmission: true }) as never)
    assert.deepEqual(calls, [undefined, true].map(probe => [
      { ...input.document, schemaVersion: 1, status: 'editing' }, input.requestId, input.modelId, probe,
    ]))
  })

  it('returns validated public preflight reasons without exposing internal diagnostics', async () => {
    const route = loadRoutes().find(entry => entry.channel === INVOKE_CHANNELS.ARRANGE_PREFLIGHT_DRAFT)!
    const publicFields = { preflightId: 'check-a', draftId: 'draft-a', draftRevision: 1, valid: false, canStart: false,
      issues: [{ code: 'MODEL_NOT_ALLOWED', message: '所选员工不支持当前模型，请重新选择' }], message: '所选员工不支持当前模型，请重新选择' }
    const context = { arrangements: { preflightDraft: async () => ({ ...publicFields, blockingIssues: ['private-sub:model-not-allowed'], modelIssues: ['private-node:model-not-allowed'], subscriptions: [{ subscriptionId: 'private-sub' }] }) } }
    const result = await route.handle(context as never, { draftId: 'draft-a', expectedRevision: 1 } as never)
    assert.deepEqual(result, { success: true, preflight: publicFields })
    assert.doesNotMatch(JSON.stringify(result), /private-sub|private-node|blockingIssues|modelIssues/)
  })
  it('preserves attachment candidates, import session and explicit node bindings', () => {
    const route = loadRoutes().find(entry => entry.channel === INVOKE_CHANNELS.ARRANGE_CREATE_DRAFT)!
    const attachment = { attachmentId: 'attachment-a', sha256: 'a'.repeat(64) }
    const input = { ...document, attachmentSessionId: 'session-a', attachmentCandidates: [{ attachment, mustUse: true }], nodes: [{ ...node, inputRefs: [{ kind: 'attachment', attachment, required: true, purpose: 'analysis' }] }] }
    assert.deepEqual(route.schema.parse(input), input)
    assert.equal(route.schema.safeParse({ ...input, attachmentCandidates: [{ attachment: { ...attachment, sha256: 'bad' }, mustUse: true }] }).success, false)
  })
  it('validates explicit confirmation and routes only validated task and node IDs', async () => {
    const route = loadRoutes().find(entry => entry.channel === INVOKE_CHANNELS.ARRANGE_CONFIRM_NODES)!
    const input = { taskId: 'task-a', nodeIds: ['node-a', 'node-b'] }
    assert.deepEqual(route.schema.parse(input), input)
    for (const invalid of [
      { ...input, taskId: '../task' }, { ...input, nodeIds: [] }, { ...input, nodeIds: ['node-a', 'node-a'] },
      { ...input, nodeIds: ['../node'] }, { ...input, approved: true }, { ...input, nodeIds: [42] },
    ]) assert.equal(route.schema.safeParse(invalid).success, false)
    const calls: unknown[] = []
    const context = { tasks: { confirmArrangementNodes: async (...args: unknown[]) => { calls.push(args) } } }
    assert.deepEqual(await route.handle(context as never, input as never), { success: true })
    assert.deepEqual(calls, [[input.taskId, input.nodeIds]])
  })

  it('forwards an optional validated scheduled source when opening a follow-up conversation', async () => {
    const route = loadRoutes().find(entry => entry.channel === INVOKE_CHANNELS.ARRANGE_CONFIRM_AND_START)!
    const input = { draftId: 'draft', expectedRevision: 2, idempotencyKey: 'start' }
    assert.equal(route.schema.safeParse({ ...input, scheduledSourceTaskId: '../result' }).success, false)
    const calls: unknown[][] = []
    const context = {
      arrangements: { confirmAndStart: async (...args: unknown[]) => { calls.push(args); return { plan: { id: 'chat' } } } },
      tasks: { get: async (id: string) => ({ id }) },
    }
    for (const payload of [input, { ...input, scheduledSourceTaskId: 'result' }]) {
      const response = await route.handle(context as never, route.schema.parse(payload) as never)
      assert.deepEqual(response, { success: true, plan: { id: 'chat' }, task: { id: 'chat' } })
    }
    assert.deepEqual(calls, [
      ['draft', 2, 'start', undefined, undefined, undefined],
      ['draft', 2, 'start', undefined, undefined, 'result'],
    ])
  })

  it('preserves the work contract when creating a manual draft', () => {
    const route = loadRoutes().find(entry => entry.channel === INVOKE_CHANNELS.ARRANGE_CREATE_DRAFT)!
    const parsed = route.schema.parse(document) as { nodes: unknown[] }
    assert.deepEqual(parsed.nodes, [node])
  })

  it('preserves media intent and media deliverable metadata through IPC validation', () => {
    const route = loadRoutes().find(entry => entry.channel === INVOKE_CHANNELS.ARRANGE_CREATE_DRAFT)!
    const mediaNode = {
      ...node,
      mediaRequirements: [{ id: 'image-motion', kind: 'video', operation: 'image-to-video', inputFrom: { nodeId: 'node-1', artifactId: 'asset_abc-123' } }],
      deliverables: [{ ...node.deliverables[0], artifact: { kind: 'video', source: 'media-output', operation: 'image-to-video' } }],
    }
    const parsed = route.schema.parse({ ...document, nodes: [mediaNode] }) as { nodes: unknown[] }
    assert.deepEqual(parsed.nodes, [mediaNode])
    assert.equal(route.schema.safeParse({ ...document, nodes: [{ ...mediaNode, mediaRequirements: [{ ...mediaNode.mediaRequirements[0], preferred: { count: 0 } }] }] }).success, false)
  })

  it('preserves open JSON preferences while rejecting malformed standard parameters and operations', () => {
    const route = loadRoutes().find(entry => entry.channel === INVOKE_CHANNELS.ARRANGE_CREATE_DRAFT)!
    const preferred = { style: 'Photography', scene: { lighting: 'Window', props: ['Cup', 'Table'] }, cameraMotion: 'Slow push', durationSeconds: 86400, count: 500 }
    const mediaNode = { ...node, mediaRequirements: [{ id: 'image', kind: 'image', operation: 'generate', preferred }] }
    const input = { ...document, nodes: [mediaNode] }
    assert.deepEqual(route.schema.parse(input), input)
    for (const invalid of [{ durationSeconds: 0 }, { audio: 'yes' }, { count: 0 }, { frameRate: Infinity }, { style: () => {} }]) {
      assert.equal(route.schema.safeParse({ ...document, nodes: [{ ...node, mediaRequirements: [{ ...mediaNode.mediaRequirements[0], preferred: invalid }] }] }).success, false)
    }
    assert.equal(route.schema.safeParse({ ...document, nodes: [{ ...node, mediaRequirements: [{ id: 'image', kind: 'image', operation: 'text-to-image' }] }] }).success, false)
  })

  it('accepts legacy and fileless nodes but rejects malformed or missing required delivery metadata', () => {
    const route = loadRoutes().find(entry => entry.channel === INVOKE_CHANNELS.ARRANGE_CREATE_DRAFT)!
    const { objective: _objective, deliverables: _deliverables, ...legacy } = node
    assert.equal(route.schema.safeParse({ ...document, nodes: [legacy] }).success, true)
    const fileless = { ...node, objective: 'Answer in text', expectedOutput: 'Text answer', deliverables: [] }
    const filelessInput = { ...document, nodes: [fileless] }
    assert.deepEqual(route.schema.parse(filelessInput), filelessInput)
    for (const extra of [
      { objective: 42 },
      { deliverables: [], mediaRequirements: [{ id: 'image', kind: 'image', operation: 'generate' }] },
      { deliverables: [{ ...node.deliverables[0], path: '../outside.docx' }] },
      { deliverables: [{ ...node.deliverables[0], contentOutline: [42] }] },
    ]) assert.equal(route.schema.safeParse({ ...document, nodes: [{ ...node, ...extra }] }).success, false)
  })

  it('rejects duplicate media requirement IDs at the IPC boundary without imposing a fixed requirement count', () => {
    const route = loadRoutes().find(entry => entry.channel === INVOKE_CHANNELS.ARRANGE_CREATE_DRAFT)!
    const requirement = { id: 'image', kind: 'image', operation: 'generate' }
    assert.equal(route.schema.safeParse({ ...document, nodes: [{ ...node, mediaRequirements: [requirement, requirement] }] }).success, false)
    const mediaRequirements = Array.from({ length: 65 }, (_, index) => ({ ...requirement, id: 'image-' + index }))
    assert.equal(route.schema.safeParse({ ...document, nodes: [{ ...node, mediaRequirements }] }).success, true)
  })
})
