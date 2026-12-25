import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { ArrangementService } from './arrangement-service'
import { TaskService, type TaskServiceDependencies } from './task-service'
import { TaskCreationGate } from './task-creation-gate'
import { buildArrangementPlannerPrompt, parseArrangementPlannerOutput } from '../domain/arrangement-planner'
import type { ArrangementDraft, WorkPlan } from '../domain/arrangement-plan'
import type {
  ArrangementPlannerPort,
  ArrangementPlanningProgress,
  ArrangementPlanningResult,
  ArrangementPlannerEmployee,
} from '../domain/arrangement-planner'
import type { TaskOwnerScope } from '../data/scope-path'
import { AppError } from '../errors/app-error'
import type { ArrangementCheckpoint } from '../data/arrangement-checkpoint-store'
import { TaskStatus } from '../../src/shared/types'
import { setLogSink, type LogRecord } from '../common/logger'
import type { EmployeeAccessRequest, EmployeeAccessRequestInput } from '../common/platform/platform-api'
import type { ArrangementMediaTools } from '../domain/arrangement-media-availability'

const scope = { memberId: 'member-a', enterpriseId: 'enterprise-a' }

it('persists explicit conversation file consent before scheduling the initial run, but never infers it from the old run grant', async () => {
  for (const approved of [undefined, true] as const) {
    let stored = persisted({ ...draft(), mode: 'conversation', nodes: [], permissions: { preset: 'full-local' },
      conversation: { kind: 'general', modelId: 'model-a', participants: [], activeSubscriptionId: null } })
    let plan: WorkPlan | undefined
    const service = new ArrangementService(serviceDeps({
      drafts: { async get() { return stored }, async update(_scope: unknown, _id: string, _rev: number, patch: ArrangementDraft) { stored = patch; return stored } },
      employees: { async list() { return [employee()] } },
      workPlans: { async save(_scope: unknown, saved: WorkPlan) { plan = saved }, async get() { return plan ?? null } },
      taskManager: { async createTask() { return { id: 'task-a', workDir: null } }, async getTask() { return { id: 'task-a', status: 'pending', activeRunId: null } } },
      conversationQueue: { scheduleInitial(id: string) { assert.equal(plan?.id, id); assert.equal(plan?.conversationFullFileAccess, approved) } },
    }))
    const result = await service.confirmAndStart(stored.id, 1, 'consent', approved ? undefined : true, approved)
    assert.equal(result.plan.conversationFullFileAccess, approved)
  }
})

describe('public arrangement preflight reasons', () => {
  it('distinguishes unavailable authorization from a model mismatch without guessing expiry', async () => {
    const stored = persisted(draft())
    const unavailable = new ArrangementService(serviceDeps({ employees: { async list() { return [] } }, drafts: { async get() { return stored } } }))
    const result = await unavailable.preflightDraft(stored.id, stored.revision)
    assert.equal(result.canStart, false)
    assert.equal(result.issues[0]?.code, 'EMPLOYEE_UNAVAILABLE')
    assert.doesNotMatch(result.message!, /sub-a|n1|过期|到期/)
    const mismatch = new ArrangementService(serviceDeps({ employees: { async list() { return [{ ...employee(), allowedModels: ['different-model'] }] } }, drafts: { async get() { return stored } } }))
    const blocked = await mismatch.preflightDraft(stored.id, stored.revision)
    assert.equal(blocked.issues[0]?.code, 'MODEL_NOT_ALLOWED')
    assert.equal(blocked.message, '所选伙伴不支持当前模型，请重新选择')
  })
})

describe('general assistant conversation', () => {
  it('freezes the selected input in an independent scheduled follow-up and reuses the confirmed conversation', async () => {
    const attachment = { attachmentId: 'file-a', sha256: 'a'.repeat(64) }
    const source = { taskId: 'scheduled-a', definitionId: 'definition-a', occurrenceId: 'occurrence-a' }
    let stored = persisted({ ...draft(), mode: 'conversation', nodes: [], permissions: { preset: 'workspace-edit' },
      conversation: { kind: 'general', modelId: 'model-a', participants: [], activeSubscriptionId: null },
      attachmentCandidates: [{ attachment, mustUse: true }], attachmentSessionId: 'session-a' })
    const inputSnapshot = { snapshotId: 'snapshot-a', attachments: [attachment], inputDigest: 'b'.repeat(64) }
    let plan: WorkPlan | null = null
    let creates = 0
    let task: { id: string; workDir: string; scheduledFollowup: typeof source; status: typeof TaskStatus.PENDING; activeRunId: string | null } | undefined
    const queued: string[] = []
    const service = new ArrangementService(serviceDeps({
      scheduledFollowupSource: async (taskId: string) => { assert.equal(taskId, source.taskId); return source },
      employees: { async list() { return [employee()] } },
      drafts: { async get(_scope: unknown, id: string) { return id === stored.id ? stored : null },
        async update(_scope: unknown, _id: string, revision: number, patch: ArrangementDraft) { stored = { ...patch, revision: revision + 1 }; return stored } },
      workPlans: { async save(_scope: unknown, saved: WorkPlan) { plan = saved }, async get() { return plan } },
      taskManager: {
        async getAllTasks() { return task ? [task] : [] },
        async createTask(_title: string, _goal: string, path: string | undefined, _subscription: string, reservation: { id: string; followup: typeof source }) {
          creates++
          assert.equal(path, undefined)
          assert.deepEqual(reservation.followup, source)
          task = { id: reservation.id, workDir: 'D:/work/followup', scheduledFollowup: reservation.followup, status: TaskStatus.PENDING, activeRunId: null }
          return task
        },
        async getTask() { return task },
      },
      attachments: { async freezeDraft(id: string, taskId: string, refs: unknown) {
        assert.equal(id, stored.id)
        assert.equal(taskId, task?.id)
        assert.deepEqual(refs, [attachment])
        return inputSnapshot
      } },
      conversationQueue: { scheduleInitial(taskId: string) { queued.push(taskId); task!.activeRunId = 'run-a' } },
    }))
    const start = () => service.confirmAndStart(stored.id, 1, 'first', undefined, undefined, source.taskId)
    const [first, concurrent] = await Promise.all([start(), start()])
    assert.equal(first.plan.mode, 'conversation')
    assert.equal(first.plan.scheduledOrigin, undefined)
    assert.equal(first.plan.workspace.path, 'D:/work/followup')
    assert.deepEqual(first.plan.inputSnapshot, inputSnapshot)
    assert.equal(concurrent.execution.id, first.execution.id)
    const reopened = await service.confirmAndStart('another-draft', 1, 'other', undefined, undefined, source.taskId)
    assert.equal(reopened.execution.id, first.execution.id)
    assert.equal(creates, 1)
    assert.deepEqual(queued, [first.execution.id])
  })

  it('starts with attachment references and no goal, but rejects title-only input', async () => {
    const attachment = { attachmentId: 'file-a', sha256: 'a'.repeat(64) }
    let stored = persisted({ ...draft(), goal: '', mode: 'conversation', nodes: [],
      conversation: { kind: 'general', modelId: 'model-a', participants: [], activeSubscriptionId: null } })
    const scheduled: string[] = []
    const inputSnapshot = { snapshotId: 'snapshot-a', attachments: [attachment], inputDigest: 'b'.repeat(64) }
    const service = new ArrangementService(serviceDeps({
      employees: { async list() { return [employee()] } },
      drafts: { async get() { return stored }, async update(_s: unknown, _id: string, revision: number, patch: ArrangementDraft) { stored = { ...patch, revision: revision + 1 }; return stored } },
      attachments: { async freezeDraft(_draftId: string, _taskId: string, refs: unknown) { assert.deepEqual(refs, [attachment]); return inputSnapshot } },
      taskManager: { async createTask(_title: string, prompt: string) { assert.equal(prompt, ''); return { id: 'task-a', workDir: null } },
        async getTask() { return { id: 'task-a', status: 'pending', activeRunId: null } } },
      conversationQueue: { scheduleInitial(taskId: string) { scheduled.push(taskId) } },
    }))
    await assert.rejects(service.confirmAndStart(stored.id, 1, 'empty'), { code: 'INVALID_ARGUMENT' })
    stored = { ...stored, attachmentCandidates: [{ attachment, mustUse: true }], attachmentSessionId: 'session-a' }
    const result = await service.confirmAndStart(stored.id, 1, 'upload')
    assert.equal(result.plan.goal, '')
    assert.deepEqual(result.plan.inputSnapshot, inputSnapshot)
    assert.deepEqual(scheduled, ['task-a'])
  })
  it('returns the confirmed conversation immediately and delegates initial preparation to the queue owner', async () => {
    let stored = persisted({ ...draft(), mode: 'conversation', nodes: [],
      conversation: { kind: 'general', modelId: 'model-a', participants: [], activeSubscriptionId: null } })
    const scheduled: string[] = []
    const service = new ArrangementService(serviceDeps({
      employees: { async list() { return [employee()] } },
      drafts: { async get() { return stored }, async update(_s: unknown, _id: string, revision: number, patch: ArrangementDraft) { stored = { ...patch, revision: revision + 1 }; return stored } },
      taskManager: { async createTask() { return { id: 'task-a', workDir: null } }, async getTask() { return { id: 'task-a', status: 'pending', activeRunId: null } } },
      conversationQueue: { scheduleInitial(taskId: string) { scheduled.push(taskId) } },
      execution: async () => { assert.fail('runtime preparation must not block the creation response') },
    }))
    const result = await service.confirmAndStart(stored.id, 1, 'initial')
    assert.equal(stored.status, 'confirmed')
    assert.deepEqual(result.execution, { id: 'task-a', status: 'queued' })
    assert.deepEqual(scheduled, ['task-a'])
  })

  it('resolves a real model subscription at preflight and preserves general mode in the plan', async () => {
    let stored = persisted({ ...draft(), mode: 'conversation', nodes: [],
      conversation: { kind: 'general', modelId: 'model-a', participants: [], activeSubscriptionId: null } })
    const service = new ArrangementService(serviceDeps({
      employees: { async list() { return [employee()] } },
      drafts: { async get() { return stored }, async update(_s: unknown, _id: string, _revision: number, patch: ArrangementDraft) { stored = patch; return stored } },
    }))
    assert.equal((await service.preflightDraft(stored.id, 1)).canStart, true)
    const { plan } = await service.confirmDraft(stored.id, 1, 'general-chat')
    assert.equal(plan.conversation?.kind, 'general')
    assert.deepEqual(plan.conversation?.participants, [{ subscriptionId: 'sub-a', modelId: 'model-a' }])
    assert.equal(plan.nodes.length, 0)
  })

  it('blocks an unsupported model rather than inventing a subscription', async () => {
    const stored = persisted({ ...draft(), mode: 'conversation', nodes: [],
      conversation: { kind: 'general', modelId: 'missing', participants: [], activeSubscriptionId: null } })
    const service = new ArrangementService(serviceDeps({
      employees: { async list() { return [employee()] } }, drafts: { async get() { return stored } },
    }))
    assert.equal((await service.preflightDraft(stored.id, 1)).canStart, false)
    await assert.rejects(service.confirmDraft(stored.id, 1, 'general-chat'))
  })
})

describe('arrangement attachment ownership', () => {
  const attachment = { attachmentId: 'att-a', sha256: 'a'.repeat(64) }

  it('claims imported candidates before exposing a usable draft', async () => {
    const calls: unknown[] = []
    const service = new ArrangementService(serviceDeps({
      drafts: { async create(_scope: unknown, input: ReturnType<typeof draft>) { return persisted(input) } },
      attachments: { async claimDraft(...args: unknown[]) { calls.push(args) } },
    }))
    const created = await service.createDraft({ ...draft(), attachmentCandidates: [{ attachment, mustUse: true }], attachmentSessionId: 'session-a' })
    assert.equal(created.attachmentCandidates?.length, 1)
    assert.deepEqual(calls, [['session-a', 'draft-a', 1, [attachment]]])
  })

  it('rejects candidates without a controlled import session', async () => {
    const service = new ArrangementService(serviceDeps({ drafts: { async create() { assert.fail('must reject before persistence') } } }))
    await assert.rejects(service.createDraft({ ...draft(), attachmentCandidates: [{ attachment, mustUse: true }] }), /附件/)
  })

  it('refuses attachment changes against an old revision before claiming files', async () => {
    const service = new ArrangementService(serviceDeps({ drafts: { async get() { return persisted(draft(), 2) } }, attachments: { async claimDraft() { assert.fail('must reject before claim') } } }))
    await assert.rejects(service.updateInputs('draft-a', 1, { attachmentCandidates: [] }), (error: unknown) => error instanceof AppError && error.code === 'DRAFT_REVISION_CONFLICT')
  })

  it('provides extracted attachment summaries to auto-planning and persists validated node bindings', async () => {
    const ref = { attachmentId: 'att-a', sha256: 'a'.repeat(64) }
    const source = persisted({ ...autoDraft(), attachmentCandidates: [{ attachment: ref, mustUse: true }] })
    let saved: ArrangementDraft | null = source
    let received: ArrangementDraft | null = null
    const planned = { title: 'Plan', nodes: [{ ...draft().nodes[0]!, inputRefs: [{ kind: 'attachment' as const, attachment: ref, required: true, purpose: 'analysis' as const }] }] }
    const service = new ArrangementService(serviceDeps({
      drafts: { async get() { return saved }, async update(_scope: unknown, _id: string, revision: number, patch: ArrangementDraft) { saved = { ...patch, revision: revision + 1 }; return saved } },
      employees: { async list() { return [employee()] } },
      attachments: { async plannerMaterialsForDraft(_id: string, candidates: unknown[]) { assert.deepEqual(candidates.length, 1); return [{ attachmentId: ref.attachmentId, sha256: ref.sha256, displayName: 'brief.docx', mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', byteLength: 12, summary: 'Launch needs and target users', warnings: [] }] } },
      planner: { async plan(input: { draft: ArrangementDraft }) { received = input.draft; return planned } },
    }))
    await service.startPlanning(source.id, source.revision)
    for (let attempt = 0; attempt < 50 && saved?.status === 'planning'; attempt++) await new Promise(resolve => setTimeout(resolve, 2))
    assert.equal((received as (ArrangementDraft & { plannerAttachmentMaterials: Array<{ summary: string }> }) | null)?.plannerAttachmentMaterials[0]?.summary, 'Launch needs and target users')
    assert.deepEqual(saved?.nodes[0]?.inputRefs, planned.nodes[0]?.inputRefs)
  })

  it('resumes a failed confirmation using the reserved task and serializes duplicate confirmations', async () => {
    const attachment = { attachmentId: 'local-input', sha256: 'a'.repeat(64) }
    const bound = { ...attachment, sha256: 'b'.repeat(64) }
    const original = draft()
    original.nodes[0].inputRefs = [{ kind: 'attachment', attachment, required: true, purpose: 'analysis' }]
    let stored = persisted({ ...original, attachmentCandidates: [{ attachment, mustUse: true }], attachmentSessionId: 'session-a' })
    let record: unknown = null
    let task: { id: string; workDir: null } | null = null
    let plan: unknown = null
    let creates = 0
    let fail = true
    const service = new ArrangementService(serviceDeps({
      employees: { async list() { return [employee()] } },
      drafts: { async get() { return stored }, async update(_s: unknown, _id: string, _rev: number, patch: typeof stored) { stored = { ...stored, ...patch, revision: 2 }; return stored } },
      confirmations: { async get() { return record }, async save(_s: unknown, value: unknown) { record = value } },
      attachments: { async freezeDraft(_id: string, _taskId: string, refs: unknown) {
        assert.deepEqual(refs, [attachment])
        return { snapshotId: 'snapshot', attachments: [bound], inputDigest: 'c'.repeat(64) }
      } },
      taskManager: { async getTask() { return task }, async createTask(_title: string, _prompt: string, _dir: unknown, _subscription: unknown, reservedId: string) { creates++; task = { id: reservedId, workDir: null }; return task } },
      workPlans: { async get() { return plan }, async save(_s: unknown, value: unknown) { if (fail) { fail = false; throw new Error('disk full') }; plan = value } },
    }))
    await assert.rejects(service.confirmDraft(stored.id, 1, 'same'), /disk full/)
    const results = await Promise.all([service.confirmDraft(stored.id, 1, 'same'), service.confirmDraft(stored.id, 1, 'same')])
    assert.equal(creates, 1)
    assert.equal(results[0].plan.id, results[1].plan.id)
    assert.deepEqual(results[0].plan.nodes[0].inputRefs, [{ kind: 'attachment', attachment: bound, required: true, purpose: 'analysis' }])
    assert.deepEqual(stored.attachmentCandidates?.[0]?.attachment, attachment)
    assert.equal((record as { state: string }).state, 'committed')
  })
})

describe('arrangement media stage projection', () => {
  it('shows the missing-reference rejection for a legacy image job without exposing diagnostics', async () => {
    const service = new ArrangementService(serviceDeps({
      arrangementCheckpoints: { async get() { return { activeRunId: 'run', updatedAt: 50,
        state: { status: 'running', nodes: [{ nodeId: 'node', status: 'running' }] } } } },
      arrangementMediaLinks: { async list() { return [{ nodeId: 'node', nodeRunId: 'run', subscriptionId: 'sub', kind: 'image',
        operation: 'generate', jobId: 'job', inputs: [], outputs: [], materializations: [] }] } },
      arrangementMediaAssets: { async outputs() { return [] } },
      mediaStore: { async getJob() { return { submission: 'MAYBE_SENT', receiptId: null, generationStatus: 'SUBMISSION_UNKNOWN',
        trackingStatus: 'ACTIVE', saveStatus: 'PENDING', submissionFailure: { code: 'SERVICE_UNAVAILABLE', stage: 'image-submit',
          source: 'upstream', httpStatus: 400, diagnostic: { code: 'upstream_missing_image_target', message: 'private upstream text' } } } } },
    }))
    const media = (await service.getExecution('task'))!.media![0]!
    assert.equal(media.phase, 'blocked')
    assert.deepEqual(media.pendingActions, [])
    assert.match(media.issue!, /没有收到参考图.*纯文生图请只描述画面/)
    assert.doesNotMatch(JSON.stringify(media), /尚未确认|upstream_missing_image_target|private upstream text/)
  })

  for (const kind of ['image', 'video'] as const) {
    for (const stage of ['queued', 'running', 'saving', 'saved', 'delivered', 'delivered-expired', 'interrupted', 'delivery-failed', 'delivery-interrupted', 'delivery-stopped'] as const) {
      it(`projects live ${kind} ${stage} state rather than stale link outputs or billing`, async () => {
        const delivered = stage === 'delivered' || stage === 'delivered-expired'
        const generationStatus = stage === 'queued' ? 'QUEUED' : stage === 'running' || stage === 'interrupted' ? 'RUNNING' : stage === 'delivered-expired' ? 'RESULT_EXPIRED' : 'SUCCEEDED'
        const saved = stage === 'saved' || stage.startsWith('delivery-') || delivered
        const nodeStatus = stage === 'delivery-failed' ? 'failed' : stage === 'delivery-interrupted' ? 'interrupted' : stage === 'delivery-stopped' ? 'stopped' : 'running'
        const job = {
          ...(kind === 'image' ? { generationStatus } : { receipt: { status: generationStatus, billingStatus: 'PENDING' } }),
          trackingStatus: stage === 'interrupted' ? 'INTERRUPTED' : 'ACTIVE',
          ...(stage === 'interrupted' ? { failure: { code: 'NETWORK_TIMEOUT', stage: `${kind}-query`, message: 'private network path' } } : {}),
          saveStatus: saved ? 'SAVED' : stage === 'saving' ? 'SAVING' : 'PENDING',
          lastQueriedAt: 42, providerWaitMs: 30, downloadMs: 10,
        }
        const service = new ArrangementService(serviceDeps({
          arrangementCheckpoints: { async get() { return { activeRunId: 'run', updatedAt: 50, planHash: 'current-plan',
            state: { status: 'running', nodes: [{ nodeId: 'node', status: nodeStatus, delivery: {
              mediaPhase: delivered ? 'delivered' : 'waiting-media', finalFiles: [], materializeMs: 3, deliveryMs: 2,
            } }] } } } },
          arrangementMediaLinks: { async list() { return [{ nodeId: 'node', nodeRunId: 'run', subscriptionId: 'sub', kind,
            operation: kind === 'image' ? 'generate' : 'text-to-video', jobId: 'job', inputs: [], outputs: [],
            materializations: delivered ? [{ status: 'saved' }] : [] }] } },
          arrangementMediaAssets: { async outputs() { return saved ? [{ artifactId: 'asset', mime: 'image/png', size: 5, status: 'saved' }] : [] } },
          mediaStore: { async getJob() { return job } },
          videoStore: { async getJob() { return job }, async listAssets() { return [] } },
        }))
        const media = (await service.getExecution('task'))!.media![0]!
        const expected = { queued: 'submitted', running: 'tracking', saving: 'saving', saved: 'materializing', delivered: 'ready', 'delivered-expired': 'ready', interrupted: 'blocked', 'delivery-failed': 'blocked', 'delivery-interrupted': 'blocked', 'delivery-stopped': 'blocked' }
        assert.equal(media.phase, expected[stage])
        if (stage === 'interrupted') {
          assert.match(media.issue!, /查询：请求超时/)
          assert.doesNotMatch(JSON.stringify(media), /private network path|NETWORK_TIMEOUT/)
        }
        assert.equal(media.lastQueriedAt, 42)
        assert.equal(media.providerWaitMs, 30)
        assert.equal(media.downloadMs, 10)
        assert.equal(media.materializeMs, 3)
        assert.equal(media.deliveryMs, 2)
        assert.equal(media.outputs.length, saved ? 1 : 0, 'Verified live assets must appear before links refresh')
        assert.equal(Object.hasOwn(media, 'generationStatus'), false, 'Keep the renderer contract unchanged')
        const discussion = await service.getDiscussionExecution('task', 'current-plan')
        assert.equal(discussion?.nodes[0]?.status, nodeStatus)
        assert.equal(discussion?.media[0]?.generationStatus, generationStatus)
        assert.equal(discussion?.media[0]?.saveStatus, job.saveStatus)
        const stale = await service.getDiscussionExecution('task', 'stale-plan')
        assert.deepEqual(stale, { status: null, nodes: [], media: [], outputFiles: [] })
      })
    }
  }
})

function serviceDeps(extra: Record<string, unknown>) {
  return {
    scope: { currentScope: () => scope },
    workPlans: { async save() {}, async get() { return null } },
    taskMetadata: { async save() {}, async load() { return null } },
    taskManager: { async createTask() { return { id: 'task-a', workDir: null } }, async getTask() { return null } },
    execution: async () => ({ async executeTask() {} }),
    ...extra,
  } as never
}

function draft(): Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'> {
  return {
    schemaVersion: 1, mode: 'manual', status: 'editing', title: 'Report', goal: 'Build report',
    confirmedInputs: [], sharedSkillIds: [], conversation: null,
    nodes: [{ id: 'n1', subscriptionId: 'sub-a', modelId: 'model-a', title: 'Collect', instruction: 'Collect', expectedOutput: 'data', dependsOn: [], skillIds: [], requiresUserConfirmation: false }],
    workspace: { mode: 'shared', path: null }, permissions: { preset: 'read-only' }, lastPlanning: null,
  }
}

function autoDraft(): Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'> {
  return { ...draft(), mode: 'auto', title: 'Initial title', nodes: [] }
}

function employee(allowedModels = ['model-a']) {
  return {
    id: 'sub-a', subscriptionId: 'sub-a', employeeId: 'employee-a', name: 'Employee', status: 'ACTIVE' as const, templateVersion: '1.0.0',
    template: { id: 'employee-a', name: 'Employee', avatar: null },
    department: null, allowedModels, upgradeAvailable: false,
  }
}

it('searches replacement by original node contract, then enterprise and platform without creating a new task', async () => {
  const node = draft().nodes[0]!
  const calls: string[] = []
  const candidate = { subscriptionId: 'platform:researcher', employeeId: 'researcher', name: 'Researcher',
    status: 'APPROVED', source: 'platform', canApply: true, canExecute: false, allowedModels: [] }
  const service = new ArrangementService(serviceDeps({
    workPlans: { async get() { return { id: 'task-a', goal: 'Original goal', nodes: [node], confirmedInputs: ['Original input'], sourceDraftId: 'draft-a' } } },
    drafts: { async get() { return null } },
    employees: { async list() { return [employee()] } },
    candidateEmployees: { async listEnterprise() { return [] }, async listPlatform() { return [candidate] } },
    planner: { async findReplacement(input: { stage: string; confirmedInputs: string[] }) {
      calls.push(input.stage)
      assert.deepEqual(input.confirmedInputs, ['Original input'])
      return input.stage === 'platform' ? { subscriptionId: candidate.subscriptionId, rationale: 'Matches the original work' } : null
    } },
  }))
  const result = await service.findEmployeeReplacement({ taskId: 'task-a', planningId: 'repair-a', taskGoal: 'Original goal', node,
    signal: new AbortController().signal })
  assert.deepEqual(calls, ['platform'])
  assert.equal(result.replacement, null)
  assert.equal(result.candidates[0]?.employeeId, candidate.employeeId)
  assert.equal(result.candidates[0]?.canExecute, false)
})

function persisted(input: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>, revision = 1): ArrangementDraft {
  return {
    ...structuredClone(input), id: 'draft-a', schemaVersion: 1, revision, owner: { ...scope },
    createdAt: 1, updatedAt: revision,
  }
}

describe('replacement employee applications', () => {
  function harness(options: { mediaNode?: boolean; mediaAvailable?: boolean } = {}) {
    const candidate = { stepId: 'n1', employeeId: 'new-employee', subscriptionId: null, source: 'platform' as const,
      name: 'Researcher', rationale: 'Matches research skills', canExecute: false as const, canApply: true as const }
    const planNode = options.mediaNode ? { ...draft().nodes[0]!, deliverables: [{ id: 'video', name: 'Video', format: 'mp4', path: 'deliverables/video.mp4',
      contentOutline: ['Generated video'], acceptanceCriteria: ['Playable video'], artifact: { kind: 'video' as const, source: 'media-output' as const, operation: 'text-to-video' as const } }] } : draft().nodes[0]!
    let checkpoint: ArrangementCheckpoint = { version: 1, taskId: 'task-a', owner: scope, planHash: 'hash', activeRunId: null,
      updatedAt: 1, state: { status: 'waiting-employee', failureNodeIds: [], interruptionReason: null,
        nodes: [{ nodeId: 'n1', status: 'waiting-employee', attempt: 1, error: null, output: null,
          employeeReplacement: { nodeId: 'n1', originalSubscriptionId: 'sub-a', status: 'waiting', reason: 'Unavailable', updatedAt: 1, candidates: [candidate] } }] } }
    let status: EmployeeAccessRequest['status'] = 'PENDING'
    let mediaAvailable = options.mediaAvailable ?? true
    let activeRunId: string | null = null
    let creates = 0
    const retries: unknown[] = []
    const request = () => ({ requestId: 'request-a', status, employee: { employeeId: 'new-employee', subscriptionId: 'sub-new', name: 'Researcher' },
      requestedCapabilities: [], createdAt: '2026-11-02', updatedAt: '2026-11-02' })
    const service = new ArrangementService(serviceDeps({
      taskManager: { async getTask() { return { id: 'task-a', activeRunId, status: TaskStatus.PAUSED } } },
      drafts: { async get() { return null } },
      employees: { async refresh() { return [{ ...employee(), employeeId: 'new-employee', subscriptionId: 'sub-new' }] } },
      workPlans: { async get() { return { id: 'task-a', sourceDraftId: 'draft-a', planHash: 'hash', goal: 'Original goal', nodes: [planNode] } } },
      arrangementCheckpoints: { async get() { return structuredClone(checkpoint) }, async save(_scope: unknown, next: ArrangementCheckpoint) { checkpoint = structuredClone(next) } },
      employeeAccessRequests: { async create(input: EmployeeAccessRequestInput) { creates++; assert.equal(input.targetType, 'PLATFORM_EMPLOYEE'); return request() }, async get() { return request() } },
      ...(options.mediaNode ? { mediaToolAvailability: async () => {
        const state = mediaAvailable ? 'available' : 'unavailable'
        return {
          media_generate_image: { state, reason: mediaAvailable ? 'authorized-runtime' : 'runtime-unavailable' },
          video_generate: { state, reason: mediaAvailable ? 'authorized-runtime' : 'runtime-unavailable' },
          video_from_image: { state, reason: mediaAvailable ? 'authorized-runtime' : 'runtime-unavailable' },
        } satisfies ArrangementMediaTools
      } } : {}),
      execution: async () => ({ async retryTask(...args: unknown[]) { retries.push(args); activeRunId = 'new-run' } }),
    }))
    return { service, retries, creates: () => creates, checkpoint: () => checkpoint, approve: () => { status = 'APPROVED' },
      setMediaAvailable: (value: boolean) => { mediaAvailable = value }, active: () => { activeRunId = 'active' } }
  }

  it('persists a single application and automatically resumes the original node after approval', async () => {
    const f = harness()
    await f.service.requestReplacementEmployeeAccess('task-a', 'n1', 'new-employee')
    await f.service.requestReplacementEmployeeAccess('task-a', 'n1', 'new-employee')
    assert.equal(f.creates(), 1)
    assert.equal(f.checkpoint().state.nodes[0]?.employeeReplacement?.accessRequests?.[0]?.status, 'PENDING')
    assert.deepEqual(f.retries, [])
    f.approve()
    await f.service.refreshReplacementEmployeeAccess('task-a')
    assert.deepEqual(f.retries, [['task-a', { nodeId: 'n1' }]])
    await f.service.refreshReplacementEmployeeAccess('task-a')
    assert.equal(f.retries.length, 1)
  })

  it('rejects forged candidates and does not overwrite a running executor checkpoint', async () => {
    const f = harness()
    await assert.rejects(f.service.requestReplacementEmployeeAccess('task-a', 'n1', 'forged'))
    f.active()
    await assert.rejects(f.service.requestReplacementEmployeeAccess('task-a', 'n1', 'new-employee'))
    assert.equal(f.creates(), 0)
  })

  it('does not resume an approved replacement until the required media tool is available', async () => {
    const f = harness({ mediaNode: true, mediaAvailable: false })
    await f.service.requestReplacementEmployeeAccess('task-a', 'n1', 'new-employee')
    f.approve()
    await f.service.refreshReplacementEmployeeAccess('task-a')
    assert.deepEqual(f.retries, [])
    f.setMediaAvailable(true)
    await f.service.refreshReplacementEmployeeAccess('task-a')
    assert.deepEqual(f.retries, [['task-a', { nodeId: 'n1' }]])
  })
})

async function eventually(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.fail('condition was not reached')
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

type PlannerInput = Parameters<ArrangementPlannerPort['plan']>[0]

function planningHarness(plan: (input: PlannerInput) => Promise<ArrangementPlanningResult>, extra: Record<string, unknown> = {}) {
  let currentScope: TaskOwnerScope | null = scope
  let stored: ArrangementDraft | null = persisted(autoDraft())
  let plannerCalls = 0
  let taskCreates = 0
  const updates: ArrangementDraft[] = []
  const events: ArrangementPlanningProgress[] = []
  let candidates: ArrangementPlannerEmployee[] = []
  let platformCandidates: ArrangementPlannerEmployee[] = []
  const planner: ArrangementPlannerPort = {
    async plan(input) {
      plannerCalls += 1
      return plan(input)
    },
  }
  const drafts = {
    async list() { return stored ? [structuredClone(stored)] : [] },
    async get() { return stored ? structuredClone(stored) : null },
    async create(_scope: TaskOwnerScope, input: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>) {
      stored = persisted(input)
      return structuredClone(stored)
    },
    async update(_scope: TaskOwnerScope, _draftId: string, expectedRevision: number, patch: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>) {
      assert.equal(stored?.revision, expectedRevision)
      stored = persisted(patch, expectedRevision + 1)
      updates.push(structuredClone(stored))
      return structuredClone(stored)
    },
    async delete() {
      stored = null
      return true
    },
  }
  const service = new ArrangementService(serviceDeps({
    scope: { currentScope: () => currentScope },
    drafts,
    employees: { async list() { return [employee()] } },
    candidateEmployees: { async listEnterprise() { return candidates }, async listPlatform() { return platformCandidates } },
    employeeCapabilities: { async list() { return [] } },
    planner,
    onPlanningEvent(event: ArrangementPlanningProgress) { events.push(event) },
    taskManager: {
      async createTask() { taskCreates += 1; return { id: 'task-a', workDir: null } },
      async getTask() { return null },
    },
    ...extra,
  }))
  return {
    service,
    addCandidates(next: ArrangementPlannerEmployee[]) { candidates = next },
    addPlatformCandidates(next: ArrangementPlannerEmployee[]) { platformCandidates = next },
    get stored() { return stored },
    setStored(next: ArrangementDraft | null) { stored = next },
    setScope(next: TaskOwnerScope | null) { currentScope = next },
    plannerCalls: () => plannerCalls,
    taskCreates: () => taskCreates,
    updates,
    events,
  }
}

const plannedNode = {
  id: 'planned-1', subscriptionId: 'sub-a', modelId: 'model-a', title: 'Collect data',
  instruction: 'Collect data', expectedOutput: 'data', knowledgeQuery: 'Internal data collection policies', dependsOn: [], skillIds: [], requiresUserConfirmation: false,
}

function awaitingEmployeeDraft(): ArrangementDraft {
  return persisted({
    ...autoDraft(),
    status: 'awaiting-employee',
    intentAnalysis: {
      summary: '整理客户反馈',
      steps: [{ id: 'step-1', title: '分析反馈', requiredCapabilities: ['客户分析'], dependsOn: [] }],
    },
    unresolvedSteps: [{ stepId: 'step-1', reason: '缺少客户分析能力', requiredCapabilities: ['客户分析'] }],
    candidateMatches: [{
      stepId: 'step-1', employeeId: 'employee-enterprise', subscriptionId: 'sub-enterprise',
      source: 'enterprise', name: '企业分析伙伴', rationale: '具备客户分析能力', canExecute: false, canApply: true,
    }],
  })
}

function accessRequest(status: EmployeeAccessRequest['status'] = 'PENDING'): EmployeeAccessRequest {
  return {
    requestId: 'request-a', status, targetType: 'ENTERPRISE_SUBSCRIPTION',
    employee: { employeeId: 'employee-enterprise', subscriptionId: 'sub-enterprise', name: '企业分析伙伴' },
    requestedCapabilities: ['客户分析'], createdAt: '2026-09-29T00:00:00.000Z', updatedAt: '2026-09-29T00:00:00.000Z',
  }
}

describe('ArrangementService', () => {
  it('keeps the development submission probe scoped to one planning request and out of the saved draft', async () => {
    const probes: boolean[] = []
    const h = planningHarness(async input => {
      probes.push(input.draft.probeSubmission === true)
      return { title: 'Result', nodes: [plannedNode] }
    })
    h.setStored(null)
    const { draft } = await h.service.createAndPlan(autoDraft(), 'probe-a', 'model-a', true)
    await eventually(() => h.stored?.status === 'ready')
    assert.equal(Object.hasOwn(h.stored!, 'probeSubmission'), false)
    await h.service.startPlanning(draft.id, h.stored!.revision, 'model-a')
    await eventually(() => h.stored?.status === 'ready')
    assert.deepEqual(probes, [true, false])
    assert.equal(h.taskCreates(), 0)
  })

  it('records a single background plan for concurrent submission retries without creating an execution task', async () => {
    const result = deferred<ArrangementPlanningResult>()
    const h = planningHarness(() => result.promise)
    h.setStored(null)
    const [first, second] = await Promise.all([h.service.createAndPlan(autoDraft(), 'request-a', 'model-a'), h.service.createAndPlan(autoDraft(), 'request-a', 'model-a')])
    assert.equal(first.draft.id, second.draft.id)
    await eventually(() => h.plannerCalls() === 1)
    assert.equal(h.taskCreates(), 0)
    assert.equal((await h.service.listPlanningRecords())[0]?.status, 'planning')
    result.resolve({ title: 'Result', nodes: [plannedNode] })
    await eventually(() => h.stored?.status === 'ready')
    assert.equal((await h.service.createAndPlan(autoDraft(), 'request-a', 'model-a')).draft.status, 'ready')
    assert.equal(h.plannerCalls(), 1)
  })

  it('keeps an orphaned plan as an interrupted record after a process restart', async () => {
    const h = planningHarness(async () => ({ title: 'Result', nodes: [plannedNode] }))
    h.setStored(persisted({ ...autoDraft(), status: 'planning', lastPlanning: { planningId: 'orphan', status: 'planning', message: null } }, 2))
    const [record] = await h.service.listPlanningRecords()
    assert.equal(record.status, 'planning-failed')
    assert.equal(record.lastPlanning?.message, '规划已中断，请重新规划')
    assert.equal(h.plannerCalls(), 0)
  })

  it('restarts an interrupted request when the same request is submitted again', async () => {
    const result = deferred<ArrangementPlanningResult>()
    const h = planningHarness(() => result.promise)
    h.setStored(persisted({ ...autoDraft(), status: 'planning-failed', planningRequestId: 'request-a', planningModelId: 'model-a',
      lastPlanning: { planningId: 'orphan', status: 'failed', message: '规划已中断，请重新规划' } }, 2))

    const record = await h.service.createAndPlan(autoDraft(), 'request-a', 'model-a')

    assert.equal(record.draft.status, 'planning')
    assert.equal(h.plannerCalls(), 1)
    result.resolve({ title: 'Recovered result', nodes: [plannedNode] })
    await eventually(() => h.stored?.status === 'ready')
    assert.equal(h.stored?.title, 'Recovered result')
  })

  it('ignores old planning results and progress after logout and returning to the same account', async () => {
    const result = deferred<ArrangementPlanningResult>()
    let input: PlannerInput | undefined
    const h = planningHarness(value => { input = value; return result.promise })
    await h.service.startPlanning('draft-a', 1, 'model-a')
    await eventually(() => input !== undefined)
    h.service.cancelAllPlanning()
    const count = h.events.length
    input!.onProgress?.({ draftId: 'draft-a', planningId: input!.planningId, draftRevision: 2, occurredAt: 4, type: 'arrangement_plan_ready', data: {} })
    result.resolve({ title: 'Old result', nodes: [plannedNode] })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(h.events.length, count)
    assert.equal(h.stored?.status, 'planning')
    assert.notEqual(h.stored?.title, 'Old result')
  })

  it('does not list the old planning record after its confirmed task is deleted', async () => {
    const h = planningHarness(async () => ({ title: 'Result', nodes: [] }))
    h.setStored(persisted({ ...autoDraft(), status: 'confirmed', confirmedWorkPlanId: 'deleted-task' }))
    assert.deepEqual(await h.service.listPlanningRecords(), [])
  })

  it('does not republish an archived media task as a planning record after reopening the session', async () => {
    const stored = persisted({ ...autoDraft(), status: 'confirmed', confirmedWorkPlanId: 'media-task' })
    let archived = false
    const dependencies = serviceDeps({
      drafts: { async list() { return [structuredClone(stored)] }, async get() { return structuredClone(stored) } },
      taskManager: { async getTask() { return { id: 'media-task' } } },
      mediaStore: { async isArchived(owner: TaskOwnerScope, taskId: string) {
        assert.deepEqual(owner, scope)
        assert.equal(taskId, 'media-task')
        return archived
      } },
    })
    const service = new ArrangementService(dependencies)
    assert.equal((await service.listPlanningRecords())[0]?.id, stored.id)
    archived = true
    assert.deepEqual(await service.listPlanningRecords(), [])
    assert.deepEqual(await new ArrangementService(dependencies).listPlanningRecords(), [])
    await assert.rejects(service.getPlanningRecord(stored.id),
      (error: unknown) => error instanceof AppError && error.code === 'NOT_FOUND')
    assert.equal(stored.status, 'confirmed')
  })

  it('does not reopen a planning record whose confirmed task was removed', async () => {
    const h = planningHarness(async () => ({ title: 'Result', nodes: [] }))
    h.setStored(persisted({ ...autoDraft(), status: 'confirmed', confirmedWorkPlanId: 'deleted-task' }))
    await assert.rejects(h.service.getPlanningRecord('draft-a'),
      (error: unknown) => error instanceof AppError && error.code === 'NOT_FOUND')
  })

  it('keeps historical unconfirmed automatic drafts visible without a migration or creation cutoff', async () => {
    const drafts = (['editing', 'ready', 'planning-failed', 'awaiting-employee'] as const)
      .map((status, index) => ({ ...persisted({ ...autoDraft(), status }), id: `historical-${index}`, createdAt: 1 }))
    const service = new ArrangementService(serviceDeps({
      drafts: { async list() { return drafts } },
      mediaStore: { async isArchived() { assert.fail('Unconfirmed drafts have no task archive to check') } },
    }))
    assert.deepEqual((await service.listPlanningRecords()).map(record => record.id), drafts.map(draft => draft.id))
  })

  it('does not return old account planning records when the session changes during an archive read', async () => {
    const archive = deferred<boolean>()
    const entered = deferred<void>()
    const h = planningHarness(async () => ({ title: 'Result', nodes: [] }), {
      taskManager: { async getTask() { return { id: 'media-task' } } },
      mediaStore: { async isArchived() { entered.resolve(); return archive.promise } },
    })
    h.setStored(persisted({ ...autoDraft(), status: 'confirmed', confirmedWorkPlanId: 'media-task' }))
    const records = h.service.listPlanningRecords()
    const rejected = assert.rejects(records, (error: unknown) => error instanceof AppError && error.code === 'AUTH_REQUIRED')
    try {
      await entered.promise
      h.setScope({ memberId: 'other-member', enterpriseId: scope.enterpriseId })
    } finally { archive.resolve(false) }
    await rejected
  })

  it('does not expose a planning record when its deletion archive cannot be read', async () => {
    const h = planningHarness(async () => ({ title: 'Result', nodes: [] }), {
      taskManager: { async getTask() { return { id: 'media-task' } } },
      mediaStore: { async isArchived() { throw new Error('Archive unavailable') } },
    })
    h.setStored(persisted({ ...autoDraft(), status: 'confirmed', confirmedWorkPlanId: 'media-task' }))
    await assert.rejects(h.service.listPlanningRecords(), /Archive unavailable/)
    await assert.rejects(h.service.getPlanningRecord('draft-a'), /Archive unavailable/)
  })

  it('does not accept client-supplied nodes in an automatic draft', async () => {
    let creates = 0
    const harness = planningHarness(async () => ({ nodes: [] } as never), {
      drafts: { async create() { creates += 1; return persisted(autoDraft()) } },
    })
    await assert.rejects(harness.service.createDraft({ ...autoDraft(), nodes: [plannedNode] }),
      (error: unknown) => error instanceof AppError && error.code === 'INVALID_ARGUMENT')
    assert.equal(creates, 0)
  })

  it('updates execution settings while preserving the authoritative automatic plan', async () => {
    const harness = planningHarness(async () => ({ nodes: [] } as never))
    const node = { ...plannedNode, objective: 'Collect findings', deliverables: [{
      id: 'report', name: 'Findings', format: 'txt', path: 'findings.txt',
      contentOutline: ['Findings'], acceptanceCriteria: ['Contains findings'],
    }] }
    const original = persisted({
      ...autoDraft(), status: 'ready', nodes: [node],
      lastPlanning: { planningId: 'planning-a', status: 'ready', message: null },
      intentAnalysis: { summary: 'Model plan', steps: [] },
    }, 3)
    harness.setStored(original)
    const updated = await harness.service.updateExecutionSettings(original.id, 3, {
      modelId: 'model-b', workDir: 'D:/reports', permissions: { preset: 'workspace-edit' },
      ...{ title: 'Tampered title', goal: 'Tampered goal', nodes: [], mode: 'manual' },
    })
    assert.deepEqual(updated, {
      ...original, revision: 4, updatedAt: 4,
      nodes: original.nodes.map(node => ({ ...node, modelId: 'model-b' })),
      workspace: { mode: 'shared', path: 'D:/reports' }, permissions: { preset: 'workspace-edit' },
    })
    assert.deepEqual(original.nodes, [node])
    assert.equal(harness.taskCreates(), 0)
  })

  it('retains planned models and workspace when execution overrides are empty', async () => {
    const harness = planningHarness(async () => ({ nodes: [] } as never))
    const original = persisted({ ...autoDraft(), status: 'ready', nodes: [plannedNode], workspace: { mode: 'shared', path: 'D:/original' } })
    harness.setStored(original)
    const updated = await harness.service.updateExecutionSettings(original.id, 1, {
      workDir: null, permissions: { preset: 'read-only' },
    })
    assert.deepEqual(updated.nodes, original.nodes)
    assert.deepEqual(updated.workspace, original.workspace)
  })

  it('saves selected knowledge scopes and restores node inheritance with null', async () => {
    const harness = planningHarness(async () => ({ nodes: [] } as never))
    const original = persisted({ ...autoDraft(), status: 'ready', nodes: [plannedNode] })
    harness.setStored(original)
    const updated = await harness.service.updateExecutionSettings(original.id, original.revision, {
      workDir: null, permissions: { preset: 'read-only' },
      knowledge: { mode: 'auto', knowledgeBaseIds: ['kb-global'] },
      nodeKnowledge: [{ nodeId: plannedNode.id, knowledge: { mode: 'none', knowledgeBaseIds: [] } }],
    })
    assert.deepEqual(updated.knowledge, { mode: 'auto', knowledgeBaseIds: ['kb-global'] })
    assert.deepEqual(updated.nodes[0].knowledge, { mode: 'none', knowledgeBaseIds: [] })
    const inherited = await harness.service.updateExecutionSettings(updated.id, updated.revision, {
      workDir: null, permissions: { preset: 'read-only' }, nodeKnowledge: [{ nodeId: plannedNode.id, knowledge: null }],
    })
    assert.equal(inherited.nodes[0].knowledge, undefined)
    assert.deepEqual(inherited.knowledge, updated.knowledge)
  })

  it('rejects duplicate or unknown knowledge node overrides without writing', async () => {
    const harness = planningHarness(async () => ({ nodes: [] } as never))
    const original = persisted({ ...autoDraft(), status: 'ready', nodes: [plannedNode] })
    harness.setStored(original)
    for (const nodeIds of [[plannedNode.id, plannedNode.id], ['unknown-node']]) {
      await assert.rejects(harness.service.updateExecutionSettings(original.id, original.revision, {
        workDir: null, permissions: { preset: 'read-only' }, nodeKnowledge: nodeIds.map(nodeId => ({ nodeId, knowledge: null })),
      }), (error: unknown) => error instanceof AppError && error.code === 'INVALID_ARGUMENT')
    }
    assert.equal(harness.updates.length, 0)
  })

  it('rejects stale execution settings without writing over a newer plan', async () => {
    const harness = planningHarness(async () => ({ nodes: [] } as never))
    harness.setStored(persisted({ ...autoDraft(), status: 'ready', nodes: [plannedNode] }, 3))
    await assert.rejects(harness.service.updateExecutionSettings('draft-a', 2, {
      workDir: null, permissions: { preset: 'read-only' },
    }), (error: unknown) => error instanceof AppError && error.code === 'DRAFT_REVISION_CONFLICT')
    assert.equal(harness.updates.length, 0)
  })

  it('blocks execution settings during planning, employee resolution and after confirmation', async () => {
    const harness = planningHarness(async () => ({ nodes: [] } as never))
    for (const status of ['editing', 'planning', 'planning-failed', 'awaiting-employee', 'confirmed'] as const) {
      harness.setStored(persisted({ ...autoDraft(), status, nodes: [plannedNode] }))
      await assert.rejects(harness.service.updateExecutionSettings('draft-a', 1, {
        workDir: null, permissions: { preset: 'read-only' },
      }), (error: unknown) => error instanceof AppError && error.code === 'INVALID_STATE')
    }
    assert.equal(harness.updates.length, 0)
  })

  it('blocks automatic confirmation without file contracts or with unresolved work', async () => {
    const h = planningHarness(async () => ({ title: 'unused', nodes: [] }))
    const stored = persisted({ ...autoDraft(), status: 'ready', nodes: [plannedNode] })
    h.setStored(stored)
    const invalid = await h.service.preflightDraft('draft-a', 1)
    assert.equal(invalid.canStart, false)
    assert.match(invalid.blockingIssues.join('\n'), /缺少完整目标或文件交付要求/)
    await assert.rejects(h.service.confirmAndStart('draft-a', 1, 'confirm'))
    assert.equal(h.taskCreates(), 0)
    stored.nodes[0]!.objective = 'Collect findings'
    stored.nodes[0]!.deliverables = [{ id: 'report', name: 'Findings', format: 'txt', path: 'findings.txt',
      contentOutline: ['Findings'], acceptanceCriteria: ['Contains findings'] }]
    h.setStored(stored)
    assert.equal((await h.service.preflightDraft('draft-a', 1)).canStart, true)
    stored.unresolvedSteps = [{ stepId: 'missing', reason: 'Waiting authorization', requiredCapabilities: [] }]
    h.setStored(stored)
    assert.equal((await h.service.preflightDraft('draft-a', 1)).canStart, false)
  })
  it('shares the creation gate with task queries through plan and metadata persistence', async () => {
    const gate = new TaskCreationGate()
    const entered = deferred<void>()
    const saving = deferred<void>()
    let metadataKind: string | null = null
    const order: string[] = []
    const rawTask = { id: 'task-a', prompt: 'plain', workDir: null }
    const taskManager = { async createTask() { order.push('create'); return rawTask }, async getTask() { return rawTask }, async getAllTasks() { return [rawTask] } }
    const taskMetadata = {
      async save(_scope: TaskOwnerScope, value: { kind: string }) { order.push('metadata'); entered.resolve(); await saving.promise; metadataKind = value.kind },
      async diagnose() { return metadataKind ? { state: 'found', value: { kind: metadataKind } } : { state: 'missing' } },
    }
    const workPlans = { async save() { order.push('plan') }, async get() { return null }, async diagnose() { return { state: 'missing' } } }
    const stored = persisted(draft())
    const service = new ArrangementService(serviceDeps({
      creationGate: gate, taskManager, taskMetadata, workPlans,
      employees: { async list() { return [employee()] } },
      drafts: { async get() { return stored }, async update() { order.push('draft'); return stored } },
    }))
    const queries = new TaskService({ scope: { currentScope: () => scope }, taskManager, taskMetadataStore: taskMetadata, workPlans, creationGate: gate } as unknown as TaskServiceDependencies)
    const confirming = service.confirmDraft(stored.id, stored.revision, 'key')
    await entered.promise
    let returned = false
    const pending = queries.list().then(list => { returned = true; return list })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(returned, false)
    assert.deepEqual(order, ['create', 'plan', 'metadata'])
    saving.resolve()
    await confirming
    assert.deepEqual((await pending)[0]?.workType, { state: 'resolved', kind: 'arrangement' })
    assert.deepEqual(order, ['create', 'plan', 'metadata', 'draft'])
  })

  it('releases failed confirmation gates without defaulting a visible task to conversation', async () => {
    const gate = new TaskCreationGate()
    const rawTask = { id: 'task-a', prompt: 'plain', workDir: null }
    const taskManager = { async createTask() { return rawTask }, async getTask() { return rawTask } }
    const stored = persisted(draft())
    const service = new ArrangementService(serviceDeps({
      creationGate: gate, taskManager,
      employees: { async list() { return [employee()] } },
      drafts: { async get() { return stored } },
      workPlans: { async save() { throw new Error('disk full') }, async get() { return null } },
    }))
    await assert.rejects(service.confirmDraft(stored.id, stored.revision, 'key'), /disk full/)
    const queries = new TaskService({ scope: { currentScope: () => scope }, taskManager, creationGate: gate } as unknown as TaskServiceDependencies)
    assert.deepEqual((await queries.get(rawTask.id)).workType, { state: 'unavailable' })
  })

  it('persists conversation draft kind without treating every confirmation as an arrangement', async () => {
    const gate = new TaskCreationGate()
    const stored = persisted({ ...draft(), mode: 'conversation', nodes: [], conversation: { participants: [{ subscriptionId: 'sub-a', modelId: 'model-a' }], activeSubscriptionId: 'sub-a' } })
    let savedKind: string | undefined
    const service = new ArrangementService(serviceDeps({
      creationGate: gate,
      employees: { async list() { return [employee()] } },
      drafts: { async get() { return stored }, async update() { return stored } },
      taskMetadata: { async save(_scope: TaskOwnerScope, value: { kind: string }) { savedKind = value.kind } },
    }))
    const result = await service.confirmDraft(stored.id, stored.revision, 'key')
    assert.equal(savedKind, 'conversation')
    assert.equal(result.plan.mode, 'conversation')
    assert.equal(gate.hasFailed(scope, result.plan.id), false)
    await gate.waitForIdle(scope)
  })
  it('loads a confirmed plan from the current task scope', async () => {
    const plan = { id: 'task-a', title: 'Report' }
    const service = new ArrangementService(serviceDeps({
      workPlans: { async save() {}, async get() { return plan } },
    }))

    assert.deepEqual(await service.getPlan('task-a'), plan)
  })

  it('preflights subscription availability and node model allow-list', async () => {
    let stored: ArrangementDraft | null = null
    const service = new ArrangementService(serviceDeps({
      drafts: {
        async list() { return stored ? [stored] : [] },
        async get() { return stored },
        async create(_scope: TaskOwnerScope, input: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>) { stored = { ...input, id: 'draft-a', owner: scope, revision: 1, createdAt: 1, updatedAt: 1 }; return stored },
        async update() { throw new Error('not used') },
        async delete() { return false },
      },
      employees: { async list() { return [employee()] } } as never,
    }))
    await service.createDraft(draft())
    const result = await service.preflightDraft('draft-a', 1)
    assert.equal(result.canStart, true)
    assert.equal(result.blockingIssues.length, 0)
  })

  it('reports model mismatch without trusting renderer values', async () => {
    let stored: ArrangementDraft | null = null
    const service = new ArrangementService(serviceDeps({
      drafts: {
        async list() { return [] }, async get() { return stored },
        async create(_scope: TaskOwnerScope, input: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>) { stored = { ...input, id: 'draft-a', owner: scope, revision: 1, createdAt: 1, updatedAt: 1 }; return stored },
        async update(_scope: TaskOwnerScope, _draftId: string, expectedRevision: number, patch: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>) { return { ...patch, id: 'draft-a', owner: scope, revision: expectedRevision + 1, createdAt: 1, updatedAt: expectedRevision + 1 } }, async delete() { return false },
      },
      employees: { async list() { return [employee(['model-a'])] } } as never,
    }))
    await service.createDraft({ ...draft(), nodes: [{ ...draft().nodes[0]!, modelId: 'model-b' }] })
    const result = await service.preflightDraft('draft-a', 1)
    assert.deepEqual(result.modelIssues, ['n1:model-not-allowed'])
  })

  it('freezes a validated draft into a work plan before optional execution', async () => {
    let stored: ArrangementDraft | null = null
    let createdTask = false
    const deps = serviceDeps({
      drafts: {
        async list() { return [] },
        async get() { return stored },
        async create(_scope: TaskOwnerScope, input: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>) { stored = { ...input, id: 'draft-a', owner: scope, revision: 1, createdAt: 1, updatedAt: 1 }; return stored },
        async update(_scope: TaskOwnerScope, _id: string, _revision: number, patch: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>) { stored = { ...patch, id: 'draft-a', owner: scope, revision: 2, createdAt: 1, updatedAt: 2 }; return stored },
        async delete() { return false },
      },
      employees: { async list() { return [employee(['model-a'])] } },
      taskManager: { async createTask() { createdTask = true; return { id: 'task-a', workDir: null } }, async getTask() { return { id: 'task-a', workDir: null } } },
      workPlans: { async save(_scope: TaskOwnerScope, plan: unknown) { assert.equal((plan as { id: string }).id, 'task-a') }, async get() { return null } },
    })
    const service = new ArrangementService(deps)
    await service.createDraft(draft())
    const result = await service.confirmDraft('draft-a', 1, 'idempotency-a')
    assert.equal(result.plan.id, 'task-a')
    assert.equal(createdTask, true)
  })

  it('does not start the same confirmed task twice', async () => {
    let stored: ArrangementDraft | null = null
    let savedPlan: unknown = null
    let starts = 0
    let createdTasks = 0
    const deps = serviceDeps({
      drafts: {
        async list() { return [] },
        async get() { return stored },
        async create(_scope: TaskOwnerScope, input: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>) { stored = { ...input, id: 'draft-a', owner: scope, revision: 1, createdAt: 1, updatedAt: 1 }; return stored },
        async update(_scope: TaskOwnerScope, _id: string, revision: number, patch: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>) { stored = { ...patch, id: 'draft-a', owner: scope, revision: revision + 1, createdAt: 1, updatedAt: 2 }; return stored },
        async delete() { return false },
      },
      employees: { async list() { return [employee(['model-a'])] } },
      taskManager: { async createTask() { createdTasks += 1; return { id: 'task-a', workDir: null, status: 'pending', activeRunId: null } }, async getTask() { return { id: 'task-a', workDir: null, status: 'pending', activeRunId: starts ? 'run-a' : null } } },
      workPlans: { async save(_scope: TaskOwnerScope, plan: unknown) { savedPlan = plan }, async get() { return savedPlan } },
      execution: async () => ({ async executeTask() { starts += 1 } }),
    })
    const service = new ArrangementService(deps)
    await service.createDraft(draft())
    const first = await service.confirmAndStart('draft-a', 1, 'same-key')
    const second = await service.confirmAndStart('draft-a', 1, 'same-key')
    assert.equal(first.plan.id, second.plan.id)
    assert.equal(createdTasks, 1)
    assert.equal(starts, 1)
  })

  it('records an automatic start failure on the created task', async () => {
    let stored: ArrangementDraft | null = null
    const task = { id: 'task-a', workDir: null, status: 'pending', activeRunId: null }
    let recorded: { taskId: string; error: string } | undefined
    const failure = new Error('worker initialization failed')
    const service = new ArrangementService(serviceDeps({
      drafts: {
        async list() { return [] },
        async get() { return stored },
        async create(_scope: TaskOwnerScope, input: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>) { stored = persisted(input); return stored },
        async update(_scope: TaskOwnerScope, _id: string, revision: number, patch: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>) { stored = persisted(patch, revision + 1); return stored },
        async delete() { return false },
      },
      employees: { async list() { return [employee()] } },
      taskManager: {
        async createTask() { return task },
        async getTask() { return task },
        async recordStartFailure(taskId: string, error: string) { recorded = { taskId, error }; return true },
      },
      workPlans: { async save() {}, async get() { return null } },
      execution: async () => ({ async executeTask() { throw failure } }),
    }))

    await service.createDraft(draft())
    await assert.rejects(service.confirmAndStart('draft-a', 1, 'auto-start-key'), error => error === failure)
    assert.deepEqual(recorded, { taskId: task.id, error: 'Error: worker initialization failed' })
  })

  it('creates an idempotent employee access request and keeps the draft paused', async () => {
    let stored = awaitingEmployeeDraft()
    const created: Array<{ input: EmployeeAccessRequestInput; key: string }> = []
    let gets = 0
    const deps = serviceDeps({
      drafts: {
        async list() { return [structuredClone(stored)] },
        async get() { return structuredClone(stored) },
        async create() { return structuredClone(stored) },
        async update(_scope: TaskOwnerScope, _draftId: string, expectedRevision: number, patch: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>) {
          assert.equal(stored.revision, expectedRevision)
          stored = persisted(patch, expectedRevision + 1)
          return structuredClone(stored)
        },
        async delete() { return false },
      },
      employees: { async list() { return [employee()] }, async refresh() {} },
      employeeAccessRequests: {
        async create(input: EmployeeAccessRequestInput, key: string) {
          created.push({ input, key })
          return accessRequest()
        },
        async get() { gets += 1; return accessRequest() },
      },
    })
    const service = new ArrangementService(deps)

    const first = await service.requestEmployeeAccess('draft-a', 1, 'step-1', 'employee-enterprise')
    const second = await service.requestEmployeeAccess('draft-a', 2, 'step-1', 'employee-enterprise')

    assert.equal(first.status, 'awaiting-employee')
    assert.equal(second.status, 'awaiting-employee')
    assert.equal(created.length, 1)
    assert.match(created[0]!.key, /^[a-f0-9]{64}$/)
    assert.equal(created[0]!.input.targetType, 'ENTERPRISE_SUBSCRIPTION')
    assert.equal(created[0]!.input.subscriptionId, 'sub-enterprise')
    assert.equal(gets, 1)
    assert.equal(second.employeeAccessRequests?.[0]?.requestId, 'request-a')
  })

  it('rechecks authorization before creating an access request and resumes planning when already authorized', async () => {
    let refreshes = 0
    let authorized = [employee()]
    let accessRequests = 0
    const harness = planningHarness(async input => {
      assert.equal(input.planningStage, 'authorized')
      assert.deepEqual(input.draft.approvedEmployeeAssignments, [{ stepId: 'step-1', employeeId: 'employee-enterprise', subscriptionId: 'authorized-sub' }])
      return { title: 'Authorized report', nodes: [{ ...plannedNode, stepId: 'step-1', subscriptionId: 'authorized-sub' }], unresolvedSteps: [], candidateMatches: [] }
    }, {
      employees: {
        async list() { return authorized },
        async refresh() {
          refreshes += 1
          authorized = [{ ...employee(), employeeId: 'employee-enterprise', subscriptionId: 'authorized-sub', name: 'Authorized analyst' }]
          return authorized
        },
      },
      employeeAccessRequests: {
        async create() { accessRequests += 1; throw new Error('must not create an access request') },
        async get() { throw new Error('must not read an access request') },
      },
    })
    harness.setStored(awaitingEmployeeDraft())

    const updated = await harness.service.requestEmployeeAccess('draft-a', 1, 'step-1', 'employee-enterprise')
    assert.equal(updated.status, 'planning')
    await eventually(() => harness.stored?.status === 'ready')
    assert.equal(refreshes, 1)
    assert.equal(accessRequests, 0)
    assert.equal(harness.stored?.nodes.find(node => node.stepId === 'step-1')?.subscriptionId, 'authorized-sub')
    assert.deepEqual(harness.stored?.candidateMatches, [])
  })

  it('preserves existing nodes and other pending steps when an applicant is already authorized', async () => {
    const source = awaitingEmployeeDraft()
    const retainedNode = { ...plannedNode, id: 'existing-node', stepId: 'existing-step' }
    const otherStep = { stepId: 'step-2', reason: 'needs a writer', requiredCapabilities: ['writing'] }
    const otherCandidate = { ...source.candidateMatches![0]!, stepId: 'step-2', employeeId: 'employee-writer', name: 'Writer' }
    let authorized = [employee()]
    const harness = planningHarness(async input => {
      assert.deepEqual(input.draft.nodes, [retainedNode])
      assert.deepEqual(input.draft.unresolvedSteps?.map(step => step.stepId), ['step-1'])
      return { title: 'Report', nodes: [{ ...plannedNode, id: 'bound-node', stepId: 'step-1', subscriptionId: 'authorized-sub', dependsOn: ['existing-node'] }] }
    }, {
      employees: {
        async list() { return authorized },
        async refresh() { authorized = [employee(), { ...employee(), employeeId: 'employee-enterprise', subscriptionId: 'authorized-sub' }]; return authorized },
      },
      employeeAccessRequests: { async create() { assert.fail('must not create an application') }, async get() { assert.fail('must not read an application') } },
    })
    harness.setStored({ ...source, nodes: [retainedNode], unresolvedSteps: [...source.unresolvedSteps!, otherStep], candidateMatches: [...source.candidateMatches!, otherCandidate] })

    await harness.service.requestEmployeeAccess('draft-a', 1, 'step-1', 'employee-enterprise')
    await eventually(() => harness.stored?.status !== 'planning')

    assert.equal(harness.stored?.status, 'awaiting-employee')
    assert.deepEqual(harness.stored?.nodes.map(node => node.id), ['existing-node', 'bound-node'])
    assert.deepEqual(harness.stored?.nodes[0], retainedNode)
    assert.deepEqual(harness.stored?.unresolvedSteps, [otherStep])
    assert.deepEqual(harness.stored?.candidateMatches, [otherCandidate])
    assert.equal(harness.plannerCalls(), 1)
  })

  it('rejects access requests for a step or employee that is not a candidate', async () => {
    const stored: ArrangementDraft = {
      ...awaitingEmployeeDraft(),
      employeeAccessRequests: [{
        requestId: 'request-a', stepId: 'step-1', employeeId: 'employee-enterprise', subscriptionId: 'sub-enterprise',
        source: 'enterprise', name: '企业分析伙伴', status: 'PENDING', requestedCapabilities: ['客户分析'],
        createdAt: '2026-09-29T00:00:00.000Z', updatedAt: '2026-09-29T00:00:00.000Z',
      }],
    }
    const service = new ArrangementService(serviceDeps({
      drafts: {
        async list() { return [stored] }, async get() { return stored }, async create() { return stored },
        async update(_scope: TaskOwnerScope, _draftId: string, expectedRevision: number, patch: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>) { return { ...patch, id: 'draft-a', owner: scope, revision: expectedRevision + 1, createdAt: 1, updatedAt: expectedRevision + 1 } }, async delete() { return false },
      },
      employeeAccessRequests: { async create() { return accessRequest() }, async get() { return accessRequest() } },
    }))

    await assert.rejects(
      () => service.requestEmployeeAccess('draft-a', 1, 'step-1', 'not-a-candidate'),
      (error: unknown) => error instanceof AppError && error.code === 'INVALID_ARGUMENT',
    )
    await assert.rejects(
      () => service.requestEmployeeAccess('draft-a', 1, 'missing-step', 'employee-enterprise'),
      (error: unknown) => error instanceof AppError && error.code === 'INVALID_ARGUMENT',
    )
  })

  it('refreshes authorized employees after approval without starting planning', async () => {
    const stored: ArrangementDraft = {
      ...awaitingEmployeeDraft(),
      employeeAccessRequests: [{
        requestId: 'request-a', stepId: 'step-1', employeeId: 'employee-enterprise', subscriptionId: 'sub-enterprise',
        source: 'enterprise', name: '企业分析伙伴', status: 'PENDING', requestedCapabilities: ['客户分析'],
        createdAt: '2026-09-29T00:00:00.000Z', updatedAt: '2026-09-29T00:00:00.000Z',
      }],
    }
    let refreshes = 0
    let planningCalls = 0
    const service = new ArrangementService(serviceDeps({
      drafts: {
        async list() { return [stored] }, async get() { return structuredClone(stored) }, async create() { return stored },
        async update(_scope: TaskOwnerScope, _draftId: string, expectedRevision: number, patch: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>) { return { ...patch, id: 'draft-a', owner: scope, revision: expectedRevision + 1, createdAt: 1, updatedAt: expectedRevision + 1 } }, async delete() { return false },
      },
      employees: { async list() { return [employee()] }, async refresh() { refreshes += 1 } },
      planner: { async plan() { planningCalls += 1; return { title: 'unused', nodes: [] } } },
      employeeAccessRequests: { async create() { return accessRequest() }, async get() { return accessRequest('APPROVED') } },
    }))

    await service.getEmployeeAccessRequest('draft-a', 'request-a')

    assert.equal(refreshes, 1)
    assert.equal(planningCalls, 0)
  })

  it('pins an approved applicant to the exact unresolved step during recheck', async () => {
    let received: PlannerInput | undefined
    let refreshed = false
    const harness = planningHarness(async input => {
      received = input
      return { title: '客户反馈分析', nodes: [{ ...plannedNode, id: 'approved-node', stepId: 'step-1', subscriptionId: 'sub-enterprise' }], unresolvedSteps: [] }
    }, { employees: {
      async refresh() { refreshed = true },
      async list() { assert.ok(refreshed); return [{ ...employee(), employeeId: 'employee-enterprise', subscriptionId: 'sub-enterprise', name: '企业分析伙伴' }, employee()] },
    } })
    const source = awaitingEmployeeDraft()
    harness.setStored(persisted({ ...source, employeeAccessRequests: [{
      requestId: 'request-a', stepId: 'step-1', employeeId: 'employee-enterprise', subscriptionId: 'enterprise:old-subscription',
      source: 'enterprise', name: '企业分析伙伴', status: 'APPROVED', requestedCapabilities: ['客户分析'],
      createdAt: '2026-09-29T00:00:00.000Z', updatedAt: '2026-09-29T00:00:00.000Z',
    }] }))

    await harness.service.startPlanning('draft-a', 1, 'model-a')
    await eventually(() => harness.stored?.status !== 'planning')

    assert.deepEqual(received?.draft.approvedEmployeeAssignments, [{ stepId: 'step-1', employeeId: 'employee-enterprise', subscriptionId: 'sub-enterprise' }])
    assert.equal(harness.stored?.nodes.find(node => node.stepId === 'step-1')?.subscriptionId, 'sub-enterprise')
    assert.deepEqual(harness.stored?.unresolvedSteps, [])
  })

  for (const failure of ['missing', 'inactive', 'no-model', 'refresh-error', 'conflicting', 'reassigned', 'unresolved'] as const) {
    it(`does not silently replace an approved applicant when ${failure}`, async () => {
      let planningCalls = 0
      const harness = planningHarness(async () => {
        planningCalls++
        return { title: 'Approved work', nodes: failure === 'unresolved' ? [] : [{ ...plannedNode, stepId: 'step-1' }],
          unresolvedSteps: failure === 'unresolved' ? awaitingEmployeeDraft().unresolvedSteps : [] }
      }, { employees: {
        async refresh() { if (failure === 'refresh-error') throw new Error('Directory unavailable') },
        async list() { return [employee(), ...(failure === 'missing' ? [] : [{ ...employee(), employeeId: 'employee-enterprise', subscriptionId: 'sub-enterprise',
          status: failure === 'inactive' ? 'EXPIRED' : 'ACTIVE', allowedModels: failure === 'no-model' ? [] : ['model-a'] }])] },
      } })
      const request = { requestId: 'request-a', stepId: 'step-1', employeeId: 'employee-enterprise', subscriptionId: 'enterprise:old-subscription',
        source: 'enterprise' as const, name: 'Approved employee', status: 'APPROVED' as const, requestedCapabilities: ['Analysis'],
        createdAt: '2026-09-29T00:00:00.000Z', updatedAt: '2026-09-29T00:00:00.000Z' }
      harness.setStored(persisted({ ...awaitingEmployeeDraft(), employeeAccessRequests: [request,
        ...(failure === 'conflicting' ? [{ ...request, requestId: 'request-b', employeeId: 'other-employee' }] : [])] }))
      await harness.service.startPlanning('draft-a', 1, 'model-a')
      await eventually(() => harness.stored?.status !== 'planning')
      assert.equal(harness.stored?.lastPlanning?.status, 'failed')
      assert.equal(planningCalls, ['reassigned', 'unresolved'].includes(failure) ? 1 : 0)
      assert.equal(harness.stored?.unresolvedSteps?.[0]?.stepId, 'step-1')
      assert.deepEqual(harness.stored?.nodes, [])
      assert.equal(harness.taskCreates(), 0)
    })
  }

  it('starts auto planning, emits progress, and creates no Task before confirmation', async () => {
    const gate = deferred<ArrangementPlanningResult>()
    const harness = planningHarness(async () => gate.promise)

    const started = await harness.service.startPlanning('draft-a', 1, 'model-a')
    assert.equal(started.status, 'planning')
    assert.equal(harness.stored?.status, 'planning')
    assert.equal(harness.plannerCalls(), 0)
    await eventually(() => harness.plannerCalls() === 1)
    assert.equal(harness.taskCreates(), 0)
    assert.equal(harness.events.some(event => event.type === 'arrangement_planning_started'), true)

    gate.resolve({ title: 'Planned report', nodes: [plannedNode] })
    await eventually(() => harness.stored?.status === 'ready')
  })

  it('reuses an active planning attempt and exposes its current progress after reopening', async () => {
    const gate = deferred<ArrangementPlanningResult>()
    const harness = planningHarness(async input => {
      input.onProgress({ planningId: input.planningId, draftId: 'draft-a', draftRevision: 2,
        type: 'arrangement_plan_ready', occurredAt: Date.now(), data: { planSummary: 'Saved progress', planSteps: [{ id: 'n1', title: 'Research' }] } })
      return gate.promise
    })
    const first = await harness.service.startPlanning('draft-a', 1, 'model-a')
    const second = await harness.service.startPlanning('draft-a', 1, 'model-a')
    assert.equal(second.planningId, first.planningId)
    await eventually(() => harness.plannerCalls() === 1)
    const reopened = await harness.service.getPlanningRecord('draft-a')
    assert.equal(reopened.draft.status, 'planning')
    assert.equal(reopened.progress?.events.at(-1)?.data.planSummary, 'Saved progress')
    assert.equal(harness.taskCreates(), 0)
    gate.resolve({ title: 'Planned report', nodes: [plannedNode] })
    await eventually(() => harness.stored?.status === 'ready')
    assert.equal((await harness.service.listPlanningRecords())[0]?.status, 'ready')
  })

  it('loads authorized employee capability summaries into the planner catalog', async () => {
    let seenCapabilities: unknown = null
    const harness = planningHarness(async input => {
      seenCapabilities = input.employees[0]?.capabilities
      return { title: 'Planned report', nodes: [plannedNode] }
    })
    const service = new ArrangementService(serviceDeps({
      scope: { currentScope: () => scope },
      drafts: {
        async get() { return harness.stored ? structuredClone(harness.stored) : null },
        async update(_scope: TaskOwnerScope, _draftId: string, expectedRevision: number, patch: Omit<ArrangementDraft, 'id' | 'owner' | 'revision' | 'createdAt' | 'updatedAt'>) {
          return { ...patch, id: 'draft-a', owner: scope, revision: expectedRevision + 1, createdAt: 1, updatedAt: expectedRevision + 1 }
        },
      },
      employees: { async list() { return [employee()] } },
      employeeCapabilities: { async list() { return [{ id: 'cap-search', name: '联网搜索', description: '检索公开网页信息', type: 'SKILL' }] } },
      planner: { async plan(input: PlannerInput) { return (seenCapabilities = input.employees[0]?.capabilities, { title: 'Planned report', nodes: [plannedNode] }) } },
    }))

    await service.startPlanning('draft-a', 1)
    await eventually(() => Array.isArray(seenCapabilities))
    assert.deepEqual(seenCapabilities, [{ id: 'cap-search', name: '联网搜索', description: '检索公开网页信息', type: 'SKILL' }])
  })

  it('loads authorized media tool snapshots without preparing employee skills', async () => {
    let seen: ArrangementPlannerEmployee['mediaTools']
    let prepared = false
    const mediaTools = { media_generate_image: { state: 'available', reason: 'authorized-runtime' },
      video_generate: { state: 'unavailable', reason: 'host-unavailable' },
      video_from_image: { state: 'unavailable', reason: 'host-unavailable' } } as const
    const harness = planningHarness(async input => {
      seen = input.employees[0]?.mediaTools
      return { title: 'Planned report', nodes: [plannedNode] }
    }, { employees: { async list() { return [employee()] }, async authorize() { prepared = true; throw new Error('Must not prepare skills') } },
      async mediaToolAvailability(subscriptionId: string) { assert.equal(subscriptionId, 'sub-a'); return mediaTools } })
    await harness.service.startPlanning('draft-a', 1)
    await eventually(() => seen !== undefined)
    assert.deepEqual(seen, mediaTools)
    assert.equal(prepared, false)
  })

  it('keeps media tools unknown when the runtime query fails instead of reporting no tools', async () => {
    let seen: ArrangementPlannerEmployee['mediaTools']
    const harness = planningHarness(async input => {
      seen = input.employees[0]?.mediaTools
      return { title: 'Planned report', nodes: [plannedNode] }
    }, { async mediaToolAvailability() { throw new Error('Runtime temporarily unavailable') } })
    await harness.service.startPlanning('draft-a', 1)
    await eventually(() => seen !== undefined)
    assert.equal(seen!.video_generate.state, 'unknown')
  })

  it('keeps enterprise suggestions and still asks the platform model about unresolved steps', async () => {
    let calls = 0
    const intentAnalysis = {
      summary: 'search current AI news',
      steps: [{ id: 'step-1', title: 'Search news', requiredCapabilities: ['联网搜索'], requiredCapabilityIds: ['cap-search'], dependsOn: [] }],
    }
    const harness = planningHarness(async () => {
      calls += 1
      return {
        title: 'AI news', nodes: [], intentAnalysis,
        unresolvedSteps: [{ stepId: 'step-1', reason: 'missing authorized employee', requiredCapabilities: ['联网搜索'], requiredCapabilityIds: ['cap-search'] }],
      }
    })
    harness.addCandidates([{
      subscriptionId: 'sub-enterprise', employeeId: 'emp-enterprise', name: '企业检索伙伴', status: 'ACTIVE', allowedModels: [],
      source: 'enterprise', canExecute: false, canApply: true,
      capabilities: [{ id: 'cap-search', name: '联网搜索', description: '检索公开网页信息' }],
    }])
    harness.addPlatformCandidates([{
      subscriptionId: 'platform:emp-market', employeeId: 'emp-market', name: '市场检索伙伴', status: 'APPROVED', allowedModels: [],
      source: 'platform', canExecute: false, canApply: true,
      capabilities: [{ id: 'cap-search', name: '联网搜索', description: '检索公开网页信息' }],
    }])

    await harness.service.startPlanning('draft-a', 1)
    await eventually(() => harness.stored?.status === 'awaiting-employee')

    assert.equal(calls, 3)
    assert.deepEqual(harness.stored?.candidateMatches?.map(match => [match.source, match.employeeId]), [
      ['enterprise', 'emp-enterprise'], ['platform', 'emp-market'],
    ])
  })

  it('passes the entire platform catalog to the model without keyword or capability prefiltering', async () => {
    const platformEmployees: ArrangementPlannerEmployee[] = Array.from({ length: 181 }, (_, index) => ({
      subscriptionId: `platform:employee-${index}`, employeeId: `employee-${index}`,
      name: index === 180 ? '销售提案专家' : `Platform employee ${index}`,
      status: 'APPROVED', source: 'platform', canExecute: false, canApply: true, allowedModels: [],
      capabilities: [{ id: `cap-${index}`, name: 'Proposal writing', description: 'Writes persuasive proposals' }],
    }))
    const unresolvedSteps = [{ stepId: 'step-1', reason: 'Needs a proposal expert', requiredCapabilities: ['销售提案写作能力'], requiredCapabilityIds: ['not-in-catalog'] }]
    let calls = 0
    let platformLoads = 0
    const harness = planningHarness(async input => {
      calls++
      if (calls === 1) return { title: 'Sales proposal', nodes: [], unresolvedSteps }
      assert.equal(input.diagnosticContext?.round, 3)
      assert.deepEqual(input.employees, platformEmployees)
      assert.deepEqual(input.draft.unresolvedSteps, unresolvedSteps)
      const prompt = buildArrangementPlannerPrompt(input.draft, input.employees, input.planningStage)
      assert.match(prompt, /销售提案专家/)
      assert.match(prompt, /employee-180/)
      assert.match(prompt, /cap-180/)
      return {
        title: 'Sales proposal', nodes: [], unresolvedSteps,
        candidateMatches: [{ stepId: 'step-1', employeeId: 'employee-180', subscriptionId: null, source: 'platform', name: '销售提案专家', rationale: 'Best fit', canExecute: false, canApply: true }],
      }
    }, {
      candidateEmployees: {
        async listEnterprise() { return [] },
        async listPlatform(...args: unknown[]) {
          platformLoads++
          assert.deepEqual(args, [])
          return platformEmployees
        },
      },
    })
    await harness.service.startPlanning('draft-a', 1)
    await eventually(() => harness.stored?.status !== 'planning')
    assert.equal(platformLoads, 1)
    assert.equal(calls, 2)
    assert.equal(harness.stored?.status, 'awaiting-employee')
    assert.equal(harness.stored?.candidateMatches?.[0]?.employeeId, 'employee-180')
    assert.equal(harness.stored?.nodes.length, 0)
  })

  it('keeps authorized nodes and pending steps while parsing enterprise and platform recommendations', async () => {
    const intentAnalysis = {
      summary: '整理材料后接待法律客户',
      steps: [
        { id: 'step-1', title: '整理客户材料', requiredCapabilities: ['材料整理'], dependsOn: [] },
        { id: 'step-2', title: '法务客户接待', requiredCapabilities: ['法务客户接待'], dependsOn: ['step-1'] },
      ],
    }
    const unresolvedSteps = [{ stepId: 'step-2', reason: '等待伙伴授权', requiredCapabilities: ['法务客户接待'] }]
    const authorizedNode = { ...plannedNode, stepId: 'step-1' }
    const rounds: number[] = []
    const harness = planningHarness(async input => {
      const round = input.diagnosticContext?.round ?? 1
      rounds.push(round)
      assert.equal(input.planningStage, ['authorized', 'enterprise', 'platform'][round - 1])
      if (round === 1) return { title: '法务客户接待', intentAnalysis, unresolvedSteps, nodes: [authorizedNode] }
      const prompt = buildArrangementPlannerPrompt(input.draft, input.employees, input.planningStage)
      assert.match(prompt, round === 2 ? /第二阶段：企业待授权伙伴推荐/ : /第三阶段：平台待授权伙伴推荐/)
      if (round === 3) assert.deepEqual(input.draft.candidateMatches?.map(match => match.employeeId), ['emp-enterprise'])
      assert.deepEqual(input.draft.nodes, [authorizedNode])
      return parseArrangementPlannerOutput(JSON.stringify({
        title: '法务客户接待', intentAnalysis, unresolvedSteps, nodes: [],
        candidateMatches: [{ stepId: 'step-2', employeeId: input.employees[0]!.employeeId, rationale: '具备接待能力，等待申请授权' }],
      }), input.draft, input.employees)
    })
    harness.addCandidates([{
      subscriptionId: 'sub-enterprise', employeeId: 'emp-enterprise', name: '企业法务接待', status: 'ACTIVE',
      allowedModels: [], source: 'enterprise', canExecute: false, canApply: true,
    }])
    harness.addPlatformCandidates([{
      subscriptionId: 'platform:emp-platform', employeeId: 'emp-platform', name: '平台法务接待', status: 'APPROVED',
      allowedModels: [], source: 'platform', canExecute: false, canApply: true,
    }])
    await harness.service.startPlanning('draft-a', 1)
    await eventually(() => harness.stored?.status !== 'planning')
    assert.deepEqual(rounds, [1, 2, 3])
    assert.equal(harness.stored?.status, 'awaiting-employee')
    assert.deepEqual(harness.stored?.nodes, [authorizedNode])
    assert.deepEqual(harness.stored?.intentAnalysis, intentAnalysis)
    assert.deepEqual(harness.stored?.unresolvedSteps, unresolvedSteps)
    assert.deepEqual(harness.stored?.candidateMatches?.map(match => match.employeeId), ['emp-enterprise', 'emp-platform'])
  })

  it('preserves nodes from all matching passes', async () => {
    let calls = 0
    const intentAnalysis = {
      summary: 'multi-stage analysis',
      steps: [
        { id: 'step-1', title: 'authorized step', requiredCapabilities: ['basic analysis'], dependsOn: [] },
        { id: 'step-2', title: 'enterprise step', requiredCapabilities: ['industry analysis'], dependsOn: ['step-1'] },
        { id: 'step-3', title: 'platform step', requiredCapabilities: ['advanced analysis'], dependsOn: ['step-2'] },
      ],
    }
    const authorizedNode = { ...plannedNode, id: 'authorized-node', stepId: 'step-1' }
    const enterpriseNode = { ...plannedNode, id: 'enterprise-node', stepId: 'step-2', subscriptionId: 'sub-enterprise' }
    const platformNode = { ...plannedNode, id: 'platform-node', stepId: 'step-3', subscriptionId: 'sub-platform' }
    const harness = planningHarness(async input => {
      calls += 1
      assert.equal(input.modelId, 'model-a')
      if (calls === 1) {
        return {
          title: 'multi-stage analysis', nodes: [authorizedNode], intentAnalysis,
          unresolvedSteps: [
            { stepId: 'step-2', reason: 'missing enterprise employee', requiredCapabilities: ['industry analysis'] },
            { stepId: 'step-3', reason: 'missing platform employee', requiredCapabilities: ['advanced analysis'] },
          ],
        }
      }
      if (calls === 2) {
        assert.deepEqual(input.draft.nodes.map(node => node.id), ['authorized-node'])
        return {
          title: 'multi-stage analysis', nodes: [enterpriseNode], intentAnalysis,
          unresolvedSteps: [{ stepId: 'step-3', reason: 'missing platform employee', requiredCapabilities: ['advanced analysis'] }],
        }
      }
      assert.deepEqual(input.draft.nodes.map(node => node.id), ['authorized-node', 'enterprise-node'])
      return { title: 'multi-stage analysis', nodes: [platformNode], intentAnalysis, unresolvedSteps: [] }
    })
    harness.addCandidates([{ subscriptionId: 'sub-enterprise', employeeId: 'emp-enterprise', name: 'Enterprise', status: 'ACTIVE', allowedModels: [], source: 'enterprise', canExecute: false }])
    harness.addPlatformCandidates([{ subscriptionId: 'sub-platform', employeeId: 'emp-platform', name: 'Platform', status: 'APPROVED', allowedModels: [], source: 'platform', canExecute: false, canApply: true }])

    await harness.service.startPlanning('draft-a', 1, 'model-a')
    await eventually(() => harness.stored?.status === 'ready')

    assert.deepEqual(harness.stored?.nodes.map(node => node.id), ['authorized-node', 'enterprise-node', 'platform-node'])
    assert.deepEqual(harness.stored?.unresolvedSteps, [])
  })

  for (const round of [2, 3]) it(`logs round ${round} failure context and keeps diagnostics out of client events`, async () => {
    const logs: LogRecord[] = []
    const restore = setLogSink(record => logs.push(record))
    const harness = planningHarness(async input => {
      if (input.diagnosticContext?.round === round) throw new Error('private-backend-error with private-token')
      return { title: 'Partial plan', nodes: [plannedNode], unresolvedSteps: [{ stepId: 'step-missing', reason: 'Needs employee', requiredCapabilities: ['analysis'] }] }
    })
    harness.addCandidates([{ subscriptionId: 'sub-enterprise', employeeId: 'emp-enterprise', name: 'Enterprise', status: 'ACTIVE', allowedModels: [], source: 'enterprise', canExecute: false }])
    harness.addPlatformCandidates([{ subscriptionId: 'sub-platform', employeeId: 'emp-platform', name: 'Platform', status: 'ACTIVE', allowedModels: [], source: 'platform', canExecute: false }])
    try {
      const started = await harness.service.startPlanning('draft-a', 1, 'model-a')
      await eventually(() => harness.stored?.status === 'planning-failed')
      const failed = logs.find(record => record.scope === 'arrangement-service' && record.message === 'planning failed')
      assert.equal(failed?.fields.planningId, started.planningId)
      assert.equal(failed?.fields.round, round)
      assert.equal(failed?.fields.employeeScope, round === 2 ? 'enterprise' : 'platform')
      assert.equal(failed?.fields.phase, `round-${round}`)
      assert.equal(failed?.fields.completedNodeCount, 1)
      assert.equal(failed?.fields.unresolvedStepCount, 1)
      assert.deepEqual(harness.events.at(-1)?.data, { message: '自动编排失败，客户端没有取得具体原因，请重试；持续失败请联系平台管理员。' })
      assert.doesNotMatch(JSON.stringify([logs, harness.events, harness.stored]), /private-backend-error|private-token/)
    } finally { restore() }
  })

  it('logs employee loading failures before the worker runs', async () => {
    const logs: LogRecord[] = []
    const restore = setLogSink(record => logs.push(record))
    const harness = planningHarness(async () => ({ title: 'unused', nodes: [] }), {
      employees: { async list() { throw Object.assign(new Error('private-token'), { code: 'ETIMEDOUT' }) } },
    })
    try {
      await harness.service.startPlanning('draft-a', 1, 'model-a')
      await eventually(() => harness.stored?.status === 'planning-failed')
      const failed = logs.find(record => record.message === 'planning failed')
      assert.equal(failed?.fields.phase, 'employee-loading')
      assert.equal(failed?.fields.round, 1)
      assert.equal(failed?.fields.employeeScope, 'authorized')
      assert.equal(failed?.fields.causeCode, 'ETIMEDOUT')
      assert.equal(harness.plannerCalls(), 0)
      assert.doesNotMatch(JSON.stringify(logs), /private-token/)
    } finally { restore() }
  })

  it('logs the failure even when authentication cleanup removed the scope', async () => {
    const logs: LogRecord[] = []
    const restore = setLogSink(record => logs.push(record))
    const harness = planningHarness(async () => {
      harness.setScope(null)
      throw new AppError('AUTH_REQUIRED')
    })
    try {
      await harness.service.startPlanning('draft-a', 1, 'model-a')
      await eventually(() => logs.some(record => record.message === 'planning failed'))
      assert.equal(logs.find(record => record.message === 'planning failed')?.fields.reason, 'authentication-required')
      assert.equal(harness.events.some(event => event.type === 'arrangement_planning_failed'), false)
    } finally { restore() }
  })

  it('writes the auto-planning result back as a ready draft', async () => {
    const harness = planningHarness(async () => ({ title: 'Planned report', nodes: [plannedNode] }))

    const result = await harness.service.startPlanning('draft-a', 1, 'model-a')
    await eventually(() => harness.stored?.status === 'ready')

    assert.equal(harness.stored?.revision, 3)
    assert.equal(harness.stored?.title, 'Planned report')
    assert.deepEqual(harness.stored?.nodes, [plannedNode])
    assert.deepEqual(harness.events.map(event => event.type), [
      'arrangement_planning_started',
      'arrangement_planning_completed',
    ])
    assert.equal(harness.events[1]?.planningId, result.planningId)
  })

  it('binds an enterprise candidate to an execution node when it is authorized after round two', async () => {
    const unresolved = { stepId: 'step-1', reason: 'needs analysis', requiredCapabilities: ['analysis'] }
    const enterpriseCandidate = {
      subscriptionId: 'enterprise-sub', employeeId: 'employee-enterprise', name: 'Enterprise analyst', status: 'ACTIVE',
      source: 'enterprise' as const, canExecute: false, canApply: true, allowedModels: [],
      capabilities: [{ id: 'analysis', name: 'analysis', description: 'analysis' }],
    }
    const authorizedEmployee = { ...employee(), subscriptionId: 'authorized-sub', employeeId: 'employee-enterprise', name: 'Enterprise analyst' }
    let authorized = [employee()]
    let refreshes = 0
    const stages: string[] = []
    const harness = planningHarness(async input => {
      const stage = input.planningStage ?? 'authorized'
      stages.push(stage)
      if (stage === 'authorized' && stages.length === 1) return { title: 'Report', nodes: [], unresolvedSteps: [unresolved] }
      if (stage === 'enterprise') return { title: 'Report', nodes: [], unresolvedSteps: [unresolved] }
      assert.equal(stage, 'authorized')
      assert.deepEqual(input.draft.approvedEmployeeAssignments, [{ stepId: 'step-1', employeeId: 'employee-enterprise', subscriptionId: 'authorized-sub' }])
      return { title: 'Report', nodes: [{ ...plannedNode, id: 'enterprise-node', stepId: 'step-1', subscriptionId: 'authorized-sub' }], unresolvedSteps: [], candidateMatches: [] }
    }, {
      employees: {
        async list() { return authorized },
        async refresh() { refreshes += 1; authorized = [authorizedEmployee]; return authorized },
      },
    })
    harness.addCandidates([enterpriseCandidate])

    await harness.service.startPlanning('draft-a', 1, 'model-a')
    await eventually(() => harness.stored?.status !== 'planning')

    assert.deepEqual(stages, ['authorized', 'enterprise', 'authorized'])
    assert.equal(refreshes, 1)
    assert.equal(harness.stored?.status, 'ready')
    assert.equal(harness.stored?.nodes.find(node => node.stepId === 'step-1')?.subscriptionId, 'authorized-sub')
    assert.deepEqual(harness.stored?.unresolvedSteps, [])
    assert.deepEqual(harness.stored?.candidateMatches, [])
  })

  it('keeps an authorized candidate pending when the binding planner cannot produce a node', async () => {
    const unresolved = { stepId: 'step-1', reason: 'needs analysis', requiredCapabilities: ['analysis'] }
    const enterpriseCandidate = {
      subscriptionId: 'enterprise-sub', employeeId: 'employee-enterprise', name: 'Enterprise analyst', status: 'ACTIVE',
      source: 'enterprise' as const, canExecute: false, canApply: true, allowedModels: [],
      capabilities: [{ id: 'analysis', name: 'analysis', description: 'analysis' }],
    }
    const stages: string[] = []
    const harness = planningHarness(async input => {
      const stage = input.planningStage ?? 'authorized'
      stages.push(stage)
      if (stage === 'authorized' && stages.length === 1) return { title: 'Report', nodes: [], unresolvedSteps: [unresolved] }
      if (stage === 'enterprise') return { title: 'Report', nodes: [], unresolvedSteps: [unresolved] }
      throw new Error('binding planner unavailable')
    }, {
      employees: {
        async list() { return [{ ...employee(), employeeId: 'employee-enterprise', subscriptionId: 'authorized-sub', name: 'Enterprise analyst' }] },
        async refresh() { return [{ ...employee(), employeeId: 'employee-enterprise', subscriptionId: 'authorized-sub', name: 'Enterprise analyst' }] },
      },
    })
    harness.addCandidates([enterpriseCandidate])

    await harness.service.startPlanning('draft-a', 1, 'model-a')
    await eventually(() => harness.stored?.status !== 'planning')

    assert.deepEqual(stages, ['authorized', 'enterprise', 'authorized'])
    assert.equal(harness.stored?.status, 'awaiting-employee')
    assert.deepEqual(harness.stored?.unresolvedSteps, [unresolved])
    assert.equal(harness.stored?.candidateMatches?.[0]?.employeeId, 'employee-enterprise')
  })

  for (const refreshFails of [false, true]) it(`reconciles a platform candidate after round three with ${refreshFails ? 'the initial snapshot on refresh failure' : 'the refreshed subscription'}`, async () => {
    const unresolved = { stepId: 'step-1', reason: 'needs research', requiredCapabilities: ['research'] }
    const enterpriseCandidate = {
      subscriptionId: 'enterprise-sub', employeeId: 'employee-enterprise', name: 'Enterprise researcher', status: 'ACTIVE',
      source: 'enterprise' as const, canExecute: false, canApply: true, allowedModels: [],
      capabilities: [{ id: 'research', name: 'research', description: 'research' }],
    }
    const platformCandidate = {
      subscriptionId: 'platform:employee-platform', employeeId: 'employee-platform', name: 'Platform researcher', status: 'APPROVED',
      source: 'platform' as const, canExecute: false, canApply: true, allowedModels: [],
      capabilities: [{ id: 'research', name: 'research', description: 'research' }],
    }
    const authorizedEmployee = { ...employee(), subscriptionId: 'platform-authorized-sub', employeeId: 'employee-platform', name: 'Platform researcher' }
    let authorized = refreshFails ? [authorizedEmployee] : [employee()]
    let refreshes = 0
    const stages: string[] = []
    const harness = planningHarness(async input => {
      const stage = input.planningStage ?? 'authorized'
      stages.push(stage)
      if (stage === 'authorized' && stages.length === 1) return { title: 'Report', nodes: [], unresolvedSteps: [unresolved] }
      if (stage === 'enterprise') return { title: 'Report', nodes: [], unresolvedSteps: [unresolved], candidateMatches: [{ stepId: 'step-1', employeeId: 'employee-enterprise', subscriptionId: 'enterprise-sub', source: 'enterprise', name: 'Enterprise researcher', rationale: 'enterprise candidate', canExecute: false, canApply: true }] }
      if (stage === 'platform') return { title: 'Report', nodes: [], unresolvedSteps: [unresolved], candidateMatches: [{ stepId: 'step-1', employeeId: 'employee-platform', subscriptionId: 'platform:employee-platform', source: 'platform', name: 'Platform researcher', rationale: 'platform candidate', canExecute: false, canApply: true }] }
      assert.equal(stage, 'authorized')
      assert.deepEqual(input.draft.approvedEmployeeAssignments, [{ stepId: 'step-1', employeeId: 'employee-platform', subscriptionId: 'platform-authorized-sub' }])
      return { title: 'Report', nodes: [{ ...plannedNode, id: 'platform-node', stepId: 'step-1', subscriptionId: 'platform-authorized-sub' }], unresolvedSteps: [], candidateMatches: [] }
    }, {
      employees: {
        async list() { return authorized },
        async refresh() {
          refreshes += 1
          if (refreshFails) throw new Error('directory unavailable')
          if (refreshes === 2) authorized = [authorizedEmployee]
          return authorized
        },
      },
    })
    harness.addCandidates([enterpriseCandidate])
    harness.addPlatformCandidates([platformCandidate])

    await harness.service.startPlanning('draft-a', 1, 'model-a')
    await eventually(() => harness.stored?.status !== 'planning')

    assert.deepEqual(stages, ['authorized', 'enterprise', 'platform', 'authorized'])
    assert.equal(refreshes, 2)
    assert.equal(harness.stored?.status, 'ready')
    assert.equal(harness.stored?.nodes.find(node => node.stepId === 'step-1')?.subscriptionId, 'platform-authorized-sub')
    assert.deepEqual(harness.stored?.unresolvedSteps, [])
    assert.deepEqual(harness.stored?.candidateMatches, [])
  })

  for (const invalidResult of ['wrong-employee', 'unrelated-node', 'missing-dependency', 'still-unresolved'] as const) {
    it(`retains pending work instead of accepting a binding result with ${invalidResult}`, async () => {
      const source = awaitingEmployeeDraft()
      let calls = 0
      const harness = planningHarness(async () => {
        calls += 1
        if (calls < 3) return { title: 'Report', nodes: [], unresolvedSteps: source.unresolvedSteps, candidateMatches: calls === 2 ? source.candidateMatches : [] }
        return {
          title: 'Report', nodes: [{ ...plannedNode, stepId: invalidResult === 'unrelated-node' ? 'unknown-step' : 'step-1',
            subscriptionId: invalidResult === 'wrong-employee' ? 'sub-a' : 'authorized-sub',
            dependsOn: invalidResult === 'missing-dependency' ? ['missing-node'] : [] }],
          unresolvedSteps: invalidResult === 'still-unresolved' ? source.unresolvedSteps : [],
        }
      }, {
        employees: { async list() { return [employee(), { ...employee(), employeeId: 'employee-enterprise', subscriptionId: 'authorized-sub' }] },
          async refresh() { return [employee(), { ...employee(), employeeId: 'employee-enterprise', subscriptionId: 'authorized-sub' }] } },
      })
      harness.addCandidates([{ subscriptionId: 'sub-enterprise', employeeId: 'employee-enterprise', name: 'Analyst', source: 'enterprise', canExecute: false, canApply: true, status: 'ACTIVE', allowedModels: [] }])

      await harness.service.startPlanning('draft-a', 1, 'model-a')
      await eventually(() => harness.stored?.status !== 'planning')

      assert.equal(harness.stored?.status, 'awaiting-employee')
      assert.deepEqual(harness.stored?.nodes, [])
      assert.deepEqual(harness.stored?.unresolvedSteps, source.unresolvedSteps)
      assert.deepEqual(harness.stored?.candidateMatches, source.candidateMatches)
    })
  }

  it('does not overwrite a newer draft revision with a late planning result', async () => {
    const gate = deferred<ArrangementPlanningResult>()
    const harness = planningHarness(async () => gate.promise)
    await harness.service.startPlanning('draft-a', 1, 'model-a')
    await eventually(() => harness.plannerCalls() === 1)

    const newerDraft = persisted({ ...autoDraft(), title: 'User edited title', status: 'editing' }, 3)
    harness.setStored(newerDraft)
    gate.resolve({ title: 'Late generated title', nodes: [plannedNode] })
    await new Promise<void>(resolve => setImmediate(resolve))

    assert.deepEqual(harness.stored, newerDraft)
    assert.equal(harness.updates.length, 1)
    assert.equal(harness.events.some(event => event.type === 'arrangement_planning_completed'), false)
  })

  it('ignores a late planning result after the draft was deleted', async () => {
    const gate = deferred<ArrangementPlanningResult>()
    const harness = planningHarness(async () => gate.promise)
    await harness.service.startPlanning('draft-a', 1, 'model-a')
    await eventually(() => harness.plannerCalls() === 1)

    harness.setStored(null)
    gate.resolve({ title: 'Late generated title', nodes: [plannedNode] })
    await new Promise<void>(resolve => setImmediate(resolve))

    assert.equal(harness.stored, null)
    assert.equal(harness.updates.length, 1)
    assert.equal(harness.events.some(event => event.type === 'arrangement_planning_completed'), false)
  })

  it('keeps the draft editable when a cancelled planner returns late', async () => {
    const gate = deferred<ArrangementPlanningResult>()
    const harness = planningHarness(async () => gate.promise)
    const started = await harness.service.startPlanning('draft-a', 1, 'model-a')
    await eventually(() => harness.plannerCalls() === 1)

    const cancelled = await harness.service.cancelPlanning('draft-a', started.planningId)
    assert.equal(cancelled.cancelled, true)
    gate.resolve({ title: 'Late generated title', nodes: [plannedNode] })
    await eventually(() => harness.stored?.lastPlanning?.status === 'cancelled')

    assert.equal(harness.stored?.status, 'editing')
    assert.equal(harness.stored?.title, 'Initial title')
    assert.deepEqual(harness.stored?.nodes, [])
    assert.equal(harness.events.some(event => event.type === 'arrangement_planning_cancelled'), true)
    assert.equal(harness.events.some(event => event.type === 'arrangement_planning_completed'), false)
  })

  it('keeps the user input and existing draft without creating a task after failed submission', async () => {
    const harness = planningHarness(async () => { throw new AppError('PLANNING_FAILED', { details: { correctionStop: 'repeated-error' } }) })
    const before = { ...harness.stored!, nodes: [plannedNode], confirmedInputs: ['Keep my brief'] }
    harness.setStored(before)
    await harness.service.startPlanning('draft-a', 1, 'model-a')
    await eventually(() => harness.stored?.status === 'planning-failed')
    assert.equal(harness.stored?.goal, before.goal)
    assert.equal(harness.stored?.title, before.title)
    assert.deepEqual(harness.stored?.confirmedInputs, before.confirmedInputs)
    assert.deepEqual(harness.stored?.nodes, before.nodes)
    assert.equal(harness.taskCreates(), 0)
  })

  it('marks the draft as planning-failed when the planner rejects', async () => {
    const harness = planningHarness(async () => { throw new Error('provider unavailable') })

    await harness.service.startPlanning('draft-a', 1, 'model-a')
    await eventually(() => harness.stored?.status === 'planning-failed')

    assert.deepEqual(harness.stored?.lastPlanning?.status, 'failed')
    assert.equal(harness.stored?.lastPlanning?.message, '自动编排失败，客户端没有取得具体原因，请重试；持续失败请联系平台管理员。')
    assert.equal(harness.events.at(-1)?.type, 'arrangement_planning_failed')
  })

  it('passes the selected planner model to the planning runtime', async () => {
    let receivedPlannerModelId: string | undefined
    const harness = planningHarness(async input => {
      receivedPlannerModelId = input.plannerModelId
      return { title: 'Planned report', nodes: [plannedNode] }
    })

    await harness.service.startPlanning('draft-a', 1, 'deepseek-v4.1-flash')
    await eventually(() => harness.stored?.status === 'ready')

    assert.equal(receivedPlannerModelId, 'deepseek-v4.1-flash')
  })

  it('does not reject the detached planning task after authentication is invalidated', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    const harness = planningHarness(async () => {
      harness.setScope(null)
      throw new AppError('AUTH_REQUIRED')
    })
    process.on('unhandledRejection', onUnhandled)
    try {
      await harness.service.startPlanning('draft-a', 1)
      await eventually(() => harness.plannerCalls() === 1)
      await new Promise<void>(resolve => setImmediate(resolve))
      await new Promise<void>(resolve => setImmediate(resolve))

      assert.deepEqual(unhandled, [])
      assert.equal(harness.stored?.status, 'planning')
      assert.equal(harness.events.some(event => event.type === 'arrangement_planning_failed'), false)
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }
  })

  it('reports a planner tool-loop failure to the UI instead of leaving the draft planning', async () => {
    const message = '自动编排模型返回了异常工具调用，已停止规划，请重试。'
    const harness = planningHarness(async () => { throw new AppError('PLANNING_FAILED', { message }) })
    await harness.service.startPlanning('draft-a', 1, 'model-a')
    await eventually(() => harness.stored?.status === 'planning-failed')
    assert.equal(harness.stored?.lastPlanning?.message, '编排模型返回了不支持的工具调用，已停止规划，请重新编排；持续失败请联系平台管理员检查模型配置。')
    assert.equal(harness.events.at(-1)?.type, 'arrangement_planning_failed')
    assert.equal(harness.events.at(-1)?.data.message, '编排模型返回了不支持的工具调用，已停止规划，请重新编排；持续失败请联系平台管理员检查模型配置。')
    assert.equal(harness.events.some(event => event.type === 'arrangement_planning_completed'), false)
  })

  it('does not let auto-planning change a manual draft', async () => {
    const stored = persisted(draft())
    let plannerCalls = 0
    const service = new ArrangementService(serviceDeps({
      drafts: {
        async list() { return [stored] },
        async get() { return stored },
        async create() { return stored },
        async update() { throw new Error('manual draft should not be updated') },
        async delete() { return false },
      },
      employees: { async list() { return [employee()] } },
      planner: {
        async plan() { plannerCalls += 1; return { title: 'unexpected', nodes: [plannedNode] } },
      },
    }))

    await assert.rejects(
      () => service.startPlanning('draft-a', 1, 'model-a'),
      (error: unknown) => error instanceof AppError && error.code === 'INVALID_STATE',
    )
    assert.deepEqual(stored, persisted(draft()))
    assert.equal(plannerCalls, 0)
  })
})
