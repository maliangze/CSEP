import { afterEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArrangementExecutor, type ArrangementExecutionOptions } from './arrangement-executor'
import { TaskManager } from './task-manager'
import { createArrangementExecutionState } from '../domain/arrangement-execution'
import type { WorkPlan } from '../domain/arrangement-plan'
import { ArrangementCheckpointStore, type ArrangementCheckpoint } from '../data/arrangement-checkpoint-store'
import { TaskRunStore } from '../data/task-run-store'
import type { PiTaskWorkerOptions } from '../pi/sdk/pi-task-worker'
import type { TaskExecutionEvent } from '../../src/shared/types'
import { DeliveryExecutionError } from '../domain/arrangement-delivery'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
async function fixture(onSubmit: (id: string, iteration: number, root: string) => Promise<{ text: string; stopReason?: string; afterAccept?: () => Promise<void> }>, onAuthorize?: (id: string) => Promise<void>, media?: ArrangementExecutionOptions['media'], onEvent?: (event: TaskExecutionEvent) => void | Promise<void>, onWorkerAbort?: (id: string) => void) {
  const root = await mkdtemp(join(tmpdir(), 'sep-node-delivery-'))
  roots.push(root)
  await mkdir(join(root, 'deliverables'))
  const plan: WorkPlan = { id: 'task', schemaVersion: 1, sourceDraftId: 'draft', sourceDraftRevision: 1,
    owner: { memberId: 'member', enterpriseId: 'enterprise' }, mode: 'auto', title: 'Plan', goal: 'Research then plan', conversation: null,
    knowledge: { mode: 'auto', knowledgeBaseIds: ['kb'] },
    nodes: ['a', 'b'].map((id, index) => ({ id, title: id, subscriptionId: 'employee', modelId: id, knowledgeQuery: `Internal guidance for ${id}`,
      objective: 'Complete '+id, instruction: 'Do '+id, expectedOutput: id+' file', dependsOn: index ? ['a'] : [], skillIds: [], requiresUserConfirmation: false,
      deliverables: [{ id: 'report', name: id+' report', format: 'txt', path: `deliverables/${id}.txt`, contentOutline: ['Findings'], acceptanceCriteria: ['Contains findings'] }] })),
    workspace: { mode: 'shared', path: root }, permissions: { preset: 'workspace-edit', allowedTools: ['read', 'write'], allowedPaths: [], deniedPaths: [], requireApprovalFor: [], commandPolicy: 'disabled' },
    confirmedInputs: [], planHash: 'hash', createdAt: Date.now(),
  }
  const contexts: PiTaskWorkerOptions['context'][] = []
  const workers: PiTaskWorkerOptions[] = []
  const prompts: string[] = []
  const events: TaskExecutionEvent[] = []
  let saved: ArrangementCheckpoint | null = null
  const runs = new TaskRunStore(root)
  const checkpoints = new ArrangementCheckpointStore(root)
  const executor = new ArrangementExecutor({ scope: plan.owner, taskManager: new TaskManager(root), taskRunStore: runs,
    checkpointStore: { get: (scope, taskId) => checkpoints.get(scope, taskId), async save(scope, value) {
      await checkpoints.save(scope, value)
      saved = structuredClone(value)
    } }, workspaceRoot: root, arrangementSubscriptionId: 'employee',
    getRefreshToken: () => 'mock', onAuthenticationRequired() {}, async onApprovalRequest() { return true }, media,
    async authorizeEmployee(_id, modelId) { await onAuthorize?.(modelId!); return { subscriptionId: 'employee', modelId: modelId!, gatewayUrl: 'http://invalid', employeeProfile: { name: 'Researcher' }, additionalSkillPaths: [join(root, 'skills')] } },
    async onEvent(event) {
      if (event.type === 'arrangement_node_completed') assert.equal(saved?.state.nodes.find(node => node.nodeId === (event.data as { nodeId: string }).nodeId)?.status, 'completed')
      events.push(event)
      await onEvent?.(event)
    },
    createWorker: options => {
      workers.push(options)
      contexts.push(options.context)
      return { async run(initial) {
        let prompt = initial
        for (let iteration = 1; iteration <= 12; iteration++) {
          prompts.push(prompt)
          const progress = await options.onModelRequest?.('execution')
          assert.equal(saved?.state.nodes.find(node => node.nodeId === options.context.arrangementNodeId)?.modelRequestProgress?.executionRounds, progress?.executionRounds)
          const response = await onSubmit(options.context.modelId, iteration, root)
          const correction = await options.onResponseSettled?.({ text: response.text, stopReason: response.stopReason ?? 'stop' })
          if (!correction) { await response.afterAccept?.(); return }
          prompt = correction.continueWith
        }
        throw new Error('Delivery loop exceeded limit')
      }, async abort() { onWorkerAbort?.(options.context.modelId) }, async dispose() {} }
    },
  })
  return { root, plan, executor, contexts, workers, prompts, events, runs, checkpoints, checkpoint: () => saved }
}
function submission(id: string): string { return JSON.stringify({ nodeId: id, summary: 'private summary '+id, finalDeliverables: [{ id: 'report', path: `deliverables/${id}.txt` }] }) }

describe('automatic arrangement final file handover', () => {
  it('quiesces old parallel consumers before owner repair and rejects their stale completion', async () => {
    let releaseOld!: () => void, enteredOld!: () => void
    const held = new Promise<void>(resolve => { releaseOld = resolve })
    const entered = new Promise<void>(resolve => { enteredOld = resolve })
    const counts = new Map<string, number>()
    let aborts = 0
    const f = await fixture(async (id, _iteration, root) => {
      counts.set(id, (counts.get(id) ?? 0) + 1)
      await writeFile(join(root, 'deliverables/' + id + '.txt'), 'Findings ' + id + ' version ' + counts.get(id))
      if (id === 'b' && counts.get(id) === 1) {
        const file = f.checkpoint()!.state.nodes[0]!.delivery!.finalFiles[0]!
        await rm(join(f.root, 'deliverables/a.txt'))
        await rm(join(f.runs.getTaskDir(f.plan.owner, 'task'), 'delivery-snapshots', file.snapshot!.sha256 + '.txt'))
        enteredOld()
        await held
      }
      if (id === 'd') await entered
      return { text: submission(id) }
    }, undefined, undefined, undefined, id => { if (id === 'b') { aborts++; releaseOld() } })
    f.plan.nodes.push({ ...f.plan.nodes[1]!, id: 'd', modelId: 'd', title: 'd', dependsOn: [],
      deliverables: [{ ...f.plan.nodes[1]!.deliverables![0]!, path: 'deliverables/d.txt' }] })
    f.plan.nodes.push({ ...f.plan.nodes[1]!, id: 'c', modelId: 'c', title: 'c', dependsOn: ['a', 'd'],
      deliverables: [{ ...f.plan.nodes[1]!.deliverables![0]!, path: 'deliverables/c.txt' }] })
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'completed')
    assert.equal(aborts, 1)
    assert.equal(counts.get('a'), 2)
    assert.equal(counts.get('b'), 2)
    assert.equal(counts.get('c'), 1)
    assert.ok(f.prompts.some(prompt => prompt.includes('PREDECESSOR_REPAIRED')))
    assert.equal(f.events.filter(event => event.type === 'arrangement_node_completed' && (event.data as { nodeId: string }).nodeId === 'b').length, 1)
  })
  it('repairs a missing predecessor in its own employee before starting the downstream worker', async () => {
    const worked: string[] = []
    const f = await fixture(async (id, _iteration, root) => {
      worked.push(id)
      await writeFile(join(root, 'deliverables/' + id + '.txt'), 'Restored findings ' + id)
      return { text: submission(id), afterAccept: id === 'a' && worked.length === 1 ? async () => {
        await rm(join(root, 'deliverables/a.txt'))
        const file = f.checkpoint()!.state.nodes[0]!.delivery!.finalFiles[0]!
        await rm(join(f.runs.getTaskDir(f.plan.owner, 'task'), 'delivery-snapshots', file.snapshot!.sha256 + '.txt'))
      } : undefined }
    })
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'completed')
    assert.deepEqual(worked, ['a', 'a', 'b'])
    assert.ok(f.prompts.some(prompt => prompt.includes('FILE_MISSING')))
    assert.equal(f.events.filter(event => event.type === 'arrangement_node_failed').length, 0)
  })
  it('keeps the current node data in the native system and sends only start or actual correction in user messages', async () => {
    const f = await fixture(async (id, iteration, root) => {
      const prompt = f.prompts.at(-1)!
      const node = f.plan.nodes.find(item => item.id === id)!
      const context = f.contexts.at(-1)!
      const system = context.fixedSystemPrompt!
      for (const value of [node.objective!, node.instruction, node.expectedOutput, JSON.stringify(node.deliverables, null, 2)]) {
        assert.ok(system.includes(value), `System must contain ${value}`)
        assert.ok(!prompt.includes(value), `User message must not repeat ${value}`)
      }
      assert.ok(system.includes(`当前节点：${node.title}（${id}）`))
      assert.match(system, /伙伴资料：[\s\S]*"name": "Researcher"/)
      assert.ok(system.includes('当前角色："宇彤枢云的硅基伙伴「Researcher」"'))
      assert.ok(system.includes(`当前模型名称："${id}"`))
      assert.match(system, /## 四、执行原则/)
      assert.match(system, new RegExp(`检索问题：Internal guidance for ${id}`))
      assert.match(system, /知识库检索本次不可用/)
      assert.equal(context.useNativeSystemPrompt, true)
      assert.equal(context.modelRequestAwareness, false)
      assert.equal(context.systemPrompt, undefined)
      assert.match(context.transformSystemPrompt?.('You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.') ?? '', /^你运行在 Pi 中。你通过读取文件/)
      if (id === 'b') {
        assert.match(system, /deliverables\/a.txt/)
        assert.match(system, /读取快照：/)
        assert.match(system, /不得修改前置最终成果或指定快照/)
        assert.doesNotMatch(system, /执行指令：Do a|private summary a/)
      }
      if (iteration > 1) {
        assert.match(prompt, /你的最终回复不是合法的 JSON[\s\S]*保留已有工作和有效成果[\s\S]*如果实际工作尚未完成，先完成剩余工作/)
        assert.ok(prompt.includes(JSON.stringify(node.id)))
        assert.ok(prompt.includes(JSON.stringify(node.deliverables![0]!.path)))
      }
      else assert.equal(prompt, '开始你的工作。')
      if (iteration === 1) return { text: '' }
      await writeFile(join(root, `deliverables/${id}.txt`), 'Final findings '+id)
      return { text: submission(id) }
    })
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'completed')
    assert.equal(f.prompts.length, 4)
    assert.ok(f.contexts.every(context => context.fixedSystemPrompt?.includes('## 四、执行原则')))
  })

  it('switches from submission correction to file correction and retains actual issues in the checkpoint', async () => {
    const f = await fixture(async (id, iteration, root) => {
      if (id === 'a' && iteration === 1) return { text: 'not JSON' }
      if (id === 'a' && iteration === 2) {
        assert.match(f.prompts.at(-1)!, /^你的最终回复不是合法的 JSON/)
        assert.match(f.prompts.at(-1)!, /不要因此重复研究、生成图片或视频、下载或者修改已有有效文件/)
        assert.equal(f.checkpoint()?.state.nodes[0]?.delivery?.issues[0]?.code, 'INVALID_SUBMISSION')
        return { text: submission(id) }
      }
      if (id === 'a') {
        assert.match(f.prompts.at(-1)!, /^当前交付记录或实际文件未通过校验/)
        assert.match(f.prompts.at(-1)!, /FILE_MISSING/)
        assert.doesNotMatch(f.prompts.at(-1)!, /本次尚未检查实际文件|第 \d+ 次/)
        assert.equal(f.checkpoint()?.state.nodes[0]?.delivery?.issues[0]?.code, 'FILE_MISSING')
      }
      await writeFile(join(root, `deliverables/${id}.txt`), 'Final findings '+id)
      return { text: submission(id) }
    })
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'completed')
    assert.deepEqual(result.state.nodes.map(node => node.delivery?.validationAttempts), [3, 1])
    const checked = f.events.filter(event => event.type === 'arrangement_delivery_checked').map(event => event.data as { issues: { code: string }[] })
    assert.equal(checked[0]?.issues[0]?.code, 'INVALID_SUBMISSION')
    assert.equal(checked[1]?.issues[0]?.code, 'FILE_MISSING')
  })

  it('accepts a complete long final reply and hands its validated file to the next node', async () => {
    const summary = 'Detailed findings. '.repeat(200).trim()
    const f = await fixture(async (id, _iteration, root) => {
      const files = f.plan.nodes.find(node => node.id === id)!.deliverables!
      for (const file of files) await writeFile(join(root, file.path), 'Final findings '+id)
      const text = JSON.stringify({ nodeId: id, summary, finalDeliverables: files.map(({ id, path }) => ({ id, path })) })
      assert.ok(text.length > 8192)
      return { text }
    })
    for (const node of f.plan.nodes) node.deliverables = Array.from({ length: 24 }, (_, index) => ({
      ...node.deliverables![0]!, id: `report-${index}`, path: `deliverables/${node.id}-${index}-${'p'.repeat(160)}.txt`,
    }))
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'completed')
    assert.deepEqual(result.state.nodes.map(node => node.delivery?.validationAttempts), [1, 1])
    assert.equal(result.state.nodes[0]?.delivery?.summary, summary)
    assert.ok(f.contexts[1]?.fixedSystemPrompt?.includes(f.plan.nodes[0]!.deliverables![0]!.path))
  })

  it('feeds empty JSON diagnostics back once and stops before starting a dependent node if the same error repeats', async () => {
    const f = await fixture(async (id, iteration) => {
      assert.equal(id, 'a')
      assert.ok(iteration <= 2)
      if (iteration === 2) assert.match(f.prompts.at(-1)!, /^你的最终回复不是合法的 JSON/)
      return { text: '' }
    })
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'failed')
    assert.equal(f.contexts.length, 1)
    assert.equal(result.state.nodes[0]?.delivery?.validationAttempts, 2)
    assert.equal(result.state.nodes[0]?.delivery?.firstIssue?.submissionStage, 'json')
    assert.equal(result.state.nodes[0]?.delivery?.correctionStopped, true)
    assert.notEqual(result.state.nodes[1]?.status, 'completed')
  })

  it('accepts a valid submission after the first JSON diagnostic and runs the dependent node', async () => {
    const f = await fixture(async (id, iteration, root) => {
      await writeFile(join(root, `deliverables/${id}.txt`), 'Existing findings')
      if (id === 'a' && iteration === 1) return { text: '' }
      if (id === 'a') assert.match(f.prompts.at(-1)!, /^你的最终回复不是合法的 JSON/)
      return { text: submission(id) }
    })
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'completed')
    assert.deepEqual(result.state.nodes.map(node => node.delivery?.validationAttempts), [2, 1])
    assert.deepEqual(result.state.nodes[0]?.delivery?.issues, [])
    assert.equal(result.state.nodes[1]?.status, 'completed')
  })

  for (const scenario of [
    { text: '', stopReason: 'length', issue: 'OUTPUT_TRUNCATED' },
    { text: submission('a'), stopReason: 'length', issue: 'OUTPUT_TRUNCATED' },
  ]) {
    it(`continues correcting ${scenario.stopReason} with ${scenario.text ? 'valid JSON' : 'empty body'} beyond five validations`, async () => {
      const f = await fixture(async (id, iteration, root) => {
        await writeFile(join(root, `deliverables/${id}.txt`), 'Existing findings')
        if (id === 'b' || iteration === 8) return { text: submission(id) }
        if (iteration > 1) {
          assert.equal(f.checkpoint()?.state.nodes[0]?.delivery?.issues[0]?.code, scenario.issue)
          assert.match(f.prompts.at(-1)!, /^当前节点尚未通过最终交付校验/)
          assert.equal(f.contexts.length, 1)
        }
        return scenario
      })
      const result = await f.executor.execute(f.plan, 'task', 'run')
      assert.equal(result.status, 'completed')
      assert.deepEqual(result.state.nodes[0]?.delivery?.issues, [])
      assert.equal(result.state.nodes[0]?.delivery?.validationAttempts, 8)
      assert.equal(result.state.nodes[1]?.status, 'completed')
      assert.equal(f.events.some(event => event.type === 'arrangement_node_failed'), false)
    })
  }

  it('waits for pending media outputs before validating final delivery', async () => {
    const nodesByRun = new Map<string, string>()
    const savedRuns = new Set<string>()
    const mediaTools = { names: ['media_get_capabilities'] as const, async execute() { return {} } }
    let stops = 0
    const f = await fixture(async id => ({ text: submission(id) }), undefined, {
      async prepareRun(input) {
        nodesByRun.set(input.runId, input.employee.modelId)
        return mediaTools
      },
      async waitForRun(taskId, runId) {
        assert.equal(taskId, 'task')
        if (savedRuns.has(runId)) return
        const nodeId = nodesByRun.get(runId)!
        const progress = f.checkpoint()!.state.nodes.find(node => node.nodeId === nodeId)!
        assert.equal(progress.status, 'running')
        assert.equal(progress.delivery?.validationAttempts ?? 0, 0)
        await writeFile(join(f.root, `deliverables/${nodeId}.txt`), 'Saved media output '+nodeId)
        savedRuns.add(runId)
      },
      async stopTask() { stops++ },
    })
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'completed')
    assert.equal(savedRuns.size, 2)
    assert.equal(stops, 0)
    assert.deepEqual(result.state.nodes.map(node => node.delivery?.validationAttempts), [1, 1])
    assert.ok(f.contexts.every(context => context.mediaTools === mediaTools))
  })

  it('keeps the node and run running during four corrections and accepts the fifth submission', async () => {
    const f = await fixture(async (id, iteration, root) => {
      if (id === 'a') {
        const state = f.checkpoint()!.state
        assert.equal(state.status, 'running')
        assert.equal(state.nodes[0]?.status, 'running')
        assert.equal(state.nodes[1]?.status, 'pending')
        assert.equal(state.nodes[0]?.delivery?.validationAttempts ?? 0, iteration - 1)
        assert.equal(f.contexts.length, 1)
        assert.equal(f.events.filter(event => ['arrangement_node_completed', 'arrangement_node_failed'].includes(event.type)).length, 0)
        const run = await f.runs.get(f.plan.owner, 'task', f.contexts[0]!.runId)
        assert.equal(run?.outcome, 'running')
        if (iteration > 1) {
          assert.match(f.prompts.at(-1)!, /^当前交付记录或实际文件未通过校验/)
          assert.match(f.prompts.at(-1)!, /FILE_MISSING/)
          assert.doesNotMatch(f.prompts.at(-1)!, /第 \d+ 次/)
        }
      } else {
        assert.equal(f.checkpoint()?.state.nodes[0]?.status, 'completed')
        assert.equal(f.checkpoint()?.state.nodes[0]?.delivery?.validationAttempts, 5)
      }
      if (id === 'b' || iteration === 5) await writeFile(join(root, `deliverables/${id}.txt`), 'Final findings '+id)
      return { text: submission(id) }
    })
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'completed')
    assert.deepEqual(result.state.nodes.map(node => node.status), ['completed', 'completed'])
    assert.equal(f.contexts.length, 2)
    assert.equal(f.prompts.length, 6)
    assert.deepEqual(result.state.nodes.map(node => node.modelRequestProgress?.executionRounds), [5, 1])
    assert.equal(f.events.filter(event => event.type === 'arrangement_node_failed').length, 0)
    const checked = f.events.filter(event => event.type === 'arrangement_delivery_checked').map(event => event.data as { nodeId: string; accepted: boolean })
    assert.deepEqual(checked.filter(event => event.nodeId === 'a').map(event => event.accepted), [false, false, false, false, true])
  })
  it('repairs three failures then hands only confirmed paths to the independent next node', async () => {
    const f = await fixture(async (id, iteration, root) => {
      if (id === 'b' || iteration === 4) await writeFile(join(root, `deliverables/${id}.txt`), 'Final findings '+id)
      return { text: submission(id) }
    })
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'completed')
    assert.equal(result.state.nodes[0]?.delivery?.validationAttempts, 4)
    assert.equal(result.state.nodes[1]?.delivery?.validationAttempts, 1)
    assert.equal(f.contexts.length, 2)
    assert.equal(f.contexts[0]?.employeeProfile?.name, 'Researcher')
    assert.match(f.contexts[0]?.fixedSystemPrompt ?? '', /存在与当前工作相关的 Skill 时，必须读取其 SKILL.md/)
    assert.match(f.contexts[1]?.fixedSystemPrompt ?? '', /deliverables\/a.txt/)
    assert.doesNotMatch(f.contexts[1]?.fixedSystemPrompt ?? '', /private summary a/)
    assert.match(f.prompts[1]!, /^当前交付记录或实际文件未通过校验/)
    assert.equal(f.events.filter(event => event.type === 'arrangement_node_completed').length, 2)
  })
  it('keeps correcting missing files beyond five validations before starting the dependent node', async () => {
    const f = await fixture(async (id, iteration, root) => {
      if (id === 'b' || iteration === 8) await writeFile(join(root, `deliverables/${id}.txt`), 'Final findings '+id)
      else assert.equal(f.contexts.length, 1)
      return { text: submission(id) }
    })
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'completed')
    assert.equal(result.state.nodes[0]?.status, 'completed')
    assert.equal(result.state.nodes[0]?.delivery?.validationAttempts, 8)
    assert.equal(result.state.nodes[1]?.status, 'completed')
    assert.equal(f.prompts.length, 9)
    assert.equal(f.contexts.length, 2)
    assert.equal(f.events.filter(event => event.type === 'arrangement_node_completed').length, 2)
    assert.equal(f.events.filter(event => event.type === 'arrangement_node_failed').length, 0)
    const states = f.events.filter(event => event.type === 'arrangement_state_changed').map(event => event.data as { status: string })
    assert.ok(states.every(state => state.status !== 'waiting-user' && state.status !== 'failed'))
    assert.equal(states.at(-1)?.status, 'completed')
    assert.ok((await f.runs.list(f.plan.owner, 'task')).every(run => run.outcome === 'completed'))
  })
  it('preserves high validation counts after interruption and continues correcting', async () => {
    const f = await fixture(async (id, iteration, root) => {
      if (id === 'b' || iteration === 3) await writeFile(join(root, `deliverables/${id}.txt`), 'Final findings '+id)
      return { text: submission(id) }
    })
    const state = createArrangementExecutionState(f.plan.nodes)
    state.status = 'interrupted'
    state.nodes[0]!.status = 'interrupted'
    state.nodes[0]!.delivery = { validationAttempts: 20, issues: [{ code: 'FILE_MISSING', message: 'missing' }], finalFiles: [] }
    const result = await f.executor.execute(f.plan, 'task', 'resume', state)
    assert.equal(result.status, 'completed')
    assert.equal(f.prompts.length, 4)
    assert.match(f.prompts[0]!, /当前交付记录或实际文件未通过校验/)
    assert.doesNotMatch(f.prompts[0]!, /第 20 次|最多/)
    assert.equal(result.state.nodes[0]?.delivery?.validationAttempts, 23)
  })
  it('continues persisted execution counts and never treats high counts as a completion limit', async () => {
    const f = await fixture(async (id, _iteration, root) => {
      await writeFile(join(root, `deliverables/${id}.txt`), 'Final findings '+id)
      return { text: submission(id) }
    })
    const state = createArrangementExecutionState(f.plan.nodes)
    state.status = 'interrupted'
    state.nodes[0]!.status = 'interrupted'
    state.nodes[0]!.modelRequestProgress = { executionRounds: 10_000, requestAttempts: 10_003, executionRetries: 2, compactionAttempts: 1 }
    await f.checkpoints.save(f.plan.owner, { version: 1, taskId: 'task', owner: f.plan.owner, planHash: f.plan.planHash,
      activeRunId: null, state, updatedAt: Date.now() })
    const result = await f.executor.execute(f.plan, 'task', 'resume')
    assert.equal(result.status, 'completed')
    assert.deepEqual(result.state.nodes.map(node => node.modelRequestProgress?.executionRounds), [10_001, 1])
    assert.equal(result.state.nodes[0]?.modelRequestProgress?.requestAttempts, 10_004)
    assert.equal(result.state.nodes[0]?.delivery?.validationAttempts, 1)
    assert.deepEqual((await new ArrangementCheckpointStore(f.root).get(f.plan.owner, 'task'))?.state.nodes.map(node => node.modelRequestProgress?.executionRounds), [10_001, 1])
  })
  it('persists independent counts without losing parallel node updates', async () => {
    const f = await fixture(async (id, iteration, root) => {
      if (iteration === 3) await writeFile(join(root, `deliverables/${id}.txt`), 'Final findings '+id)
      return { text: submission(id) }
    })
    f.plan.nodes[1]!.dependsOn = []
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'completed')
    assert.deepEqual(result.state.nodes.map(node => node.modelRequestProgress?.executionRounds), [3, 3])
    assert.deepEqual(f.checkpoint()?.state.nodes.map(node => node.modelRequestProgress?.requestAttempts), [3, 3])
  })
  it('persists the first automatic retry and overflow recovery from the latest node counts', async () => {
    const f = await fixture(async (id, _iteration, root) => {
      const request = f.workers.find(worker => worker.context.modelId === id)!.onModelRequest!
      assert.deepEqual(await request('retry'), {
        executionRounds: 1, requestAttempts: 2, executionRetries: 1, compactionAttempts: 0,
      })
      await request('compaction')
      const recovered = await request('recovery')
      assert.deepEqual(recovered, {
        executionRounds: 1, requestAttempts: 4, executionRetries: 2, compactionAttempts: 1,
      })
      assert.deepEqual(f.checkpoint()?.state.nodes.find(node => node.nodeId === id)?.modelRequestProgress, recovered)
      await writeFile(join(root, `deliverables/${id}.txt`), 'Final findings '+id)
      return { text: submission(id) }
    })
    f.plan.nodes[1]!.dependsOn = []
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'completed')
    assert.deepEqual(result.state.nodes.map(node => node.modelRequestProgress?.requestAttempts), [4, 4])
  })
  it('continues the node when saving its request count fails', async () => {
    let retried = false
    let saveAttempted = false
    const f = await fixture(async (id, _iteration, root) => {
      await f.workers.find(worker => worker.context.modelId === id)!.onModelRequest!('retry')
      retried = true
      await writeFile(join(root, `deliverables/${id}.txt`), 'Findings '+id)
      return { text: submission(id) }
    })
    const save = f.checkpoints.save.bind(f.checkpoints)
    f.checkpoints.save = async (scope, value) => {
      if (!saveAttempted && value.state.nodes[0]?.modelRequestProgress?.requestAttempts === 2) {
        saveAttempted = true
        throw new Error('ENOSPC')
      }
      await save(scope, value)
    }
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'completed')
    assert.equal(saveAttempted, true)
    assert.equal(retried, true)
    assert.ok((result.state.nodes[0]?.modelRequestProgress?.requestAttempts ?? 0) >= 2)
  })
  it('resets an invalid request count and continues the node', async () => {
    const f = await fixture(async (id, _iteration, root) => {
      await writeFile(join(root, `deliverables/${id}.txt`), 'Findings '+id)
      return { text: submission(id) }
    })
    const state = createArrangementExecutionState(f.plan.nodes)
    state.nodes[0] = { ...state.nodes[0]!, modelRequestProgress: {
      executionRounds: -1, requestAttempts: 0, executionRetries: 0, compactionAttempts: 0,
    } }
    const result = await f.executor.execute(f.plan, 'task', 'run', state)
    assert.equal(result.status, 'completed')
    assert.equal(result.state.nodes[0]?.modelRequestProgress?.executionRounds, 1)
  })
  it('rejects retries from cancelled node workers without allocating another request', async () => {
    const f = await fixture(async id => {
      await f.executor.abort()
      await assert.rejects(f.workers.find(worker => worker.context.modelId === id)!.onModelRequest!('retry'))
      assert.equal(f.checkpoint()?.state.nodes[0]?.modelRequestProgress?.requestAttempts, 1)
      return { text: submission(id) }
    })
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'interrupted')
    assert.equal(result.state.nodes[0]?.modelRequestProgress?.requestAttempts, 1)
  })
  it('rejects a completed predecessor worker trying to allocate another request', async () => {
    const f = await fixture(async (id, _iteration, root) => {
      if (id === 'b') {
        await assert.rejects(f.workers[0]!.onModelRequest!('retry'), { code: 'INVALID_STATE' })
        assert.equal(f.checkpoint()?.state.nodes[0]?.modelRequestProgress?.requestAttempts, 1)
      }
      await writeFile(join(root, `deliverables/${id}.txt`), 'Final findings '+id)
      return { text: submission(id) }
    })
    assert.equal((await f.executor.execute(f.plan, 'task', 'run')).status, 'completed')
  })
  it('does not release a persisted request snapshot after cancellation during saving', async () => {
    const f = await fixture(async id => {
      await assert.rejects(f.workers.find(worker => worker.context.modelId === id)!.onModelRequest!('retry'))
      return { text: submission(id) }
    })
    const save = f.checkpoints.save.bind(f.checkpoints)
    f.checkpoints.save = async (scope, value) => {
      await save(scope, value)
      if (value.state.nodes[0]?.modelRequestProgress?.requestAttempts === 2) await f.executor.abort()
    }
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'interrupted')
    assert.equal(result.state.nodes[0]?.modelRequestProgress?.requestAttempts, 2)
    assert.equal(f.checkpoint()?.state.nodes[0]?.modelRequestProgress?.requestAttempts, 2)
  })
  it('marks missing legacy counts only for recovered sessions and preserves that origin on later resumes', async () => {
    const f = await fixture(async (id, _iteration, root) => {
      await writeFile(join(root, `deliverables/${id}.txt`), 'Final findings '+id)
      return { text: submission(id) }
    })
    const oldRunId = 'old-node-run'
    const paths = f.runs.getPaths(f.plan.owner, 'task', oldRunId)
    await mkdir(paths.sessionDir, { recursive: true })
    const sessionFile = join(paths.sessionDir, 'history.jsonl')
    await writeFile(sessionFile, JSON.stringify({ type: 'session', id: oldRunId })+'\n')
    await f.runs.create(f.plan.owner, { taskId: 'task', runId: oldRunId, subscriptionId: 'employee', modelId: 'a',
      runtimeKey: 'employee:a', workspaceDir: f.root, prompt: 'Earlier work', arrangementNodeId: 'a' })
    await f.runs.setSession(f.plan.owner, 'task', oldRunId, { sessionId: oldRunId, sessionFile })
    const state = createArrangementExecutionState(f.plan.nodes)
    state.status = 'interrupted'
    state.nodes[0] = { ...state.nodes[0]!, status: 'interrupted', attempt: 1, sessionRunId: oldRunId }
    await f.checkpoints.save(f.plan.owner, { version: 1, taskId: 'task', owner: f.plan.owner, planHash: f.plan.planHash,
      activeRunId: null, state, updatedAt: Date.now() })
    const first = await f.executor.execute(f.plan, 'task', 'resume')
    assert.equal(first.status, 'completed')
    assert.deepEqual(first.state.nodes[0]?.modelRequestProgress, {
      executionRounds: 1, requestAttempts: 1, executionRetries: 0, compactionAttempts: 0, countingScope: 'since-resume',
    })
    assert.equal(first.state.nodes[1]?.modelRequestProgress?.countingScope, undefined)
    const resumed = structuredClone(first.state)
    resumed.status = 'interrupted'
    resumed.nodes[0] = { ...resumed.nodes[0]!, status: 'interrupted', delivery: undefined }
    await f.checkpoints.save(f.plan.owner, { version: 1, taskId: 'task', owner: f.plan.owner, planHash: f.plan.planHash,
      activeRunId: null, state: resumed, updatedAt: Date.now() })
    const second = await f.executor.execute(f.plan, 'task', 'resume-again')
    assert.equal(second.status, 'completed')
    assert.equal(second.state.nodes[0]?.modelRequestProgress?.executionRounds, 2)
    assert.equal(second.state.nodes[0]?.modelRequestProgress?.countingScope, 'since-resume')
    assert.equal((await new ArrangementCheckpointStore(f.root).get(f.plan.owner, 'task'))?.state.nodes[0]?.modelRequestProgress?.countingScope, 'since-resume')
  })
  it('lets an independent sibling finish after another node hits a delivery storage error', { timeout: 5_000 }, async () => {
    let release!: () => void
    let terminalFailureObserved = false
    const gate = new Promise<void>(resolve => { release = resolve })
    const f = await fixture(async (id, _iteration, root) => {
      if (id === 'a') throw new DeliveryExecutionError('Final delivery storage is unavailable.')
      if (id === 'b') await writeFile(join(root, 'deliverables/b.txt'), 'Independent final result')
      return { text: submission(id) }
    }, async id => {
      if (id === 'b') {
        await gate
        assert.ok(terminalFailureObserved)
      }
    }, undefined, event => {
      if (event.type === 'arrangement_node_failed' && (event.data as { nodeId?: string }).nodeId === 'a') {
        terminalFailureObserved = true
        release()
      }
    })
    f.plan.nodes[1]!.dependsOn = []
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'failed')
    assert.ok(terminalFailureObserved)
    assert.equal(f.contexts.length, 2)
    assert.deepEqual(result.state.nodes.map(node => node.status), ['failed', 'completed'])
    assert.equal(result.state.nodes[1]?.delivery?.validationAttempts, 1)
    assert.equal(result.state.nodes[1]?.delivery?.finalFiles.length, 1)
  })
  it('preserves completed nodes when rejecting an incomplete legacy plan on resume', async () => {
    const f = await fixture(async id => ({ text: submission(id) }))
    f.plan.nodes[1]!.deliverables = undefined
    const state = createArrangementExecutionState(f.plan.nodes)
    state.nodes[0]!.status = 'completed'
    state.nodes[0]!.output = 'completed findings'
    state.nodes[1]!.status = 'ready'
    const result = await f.executor.execute(f.plan, 'task', 'resume', state)
    assert.equal(result.status, 'failed')
    assert.equal(result.state.nodes[0]?.status, 'completed')
    assert.equal(result.state.nodes[0]?.output, 'completed findings')
    assert.equal(f.contexts.length, 0)
  })
  it('honors cancellation during settlement without starting a correction or downstream node', async () => {
    const f = await fixture(async id => {
      await f.executor.abort()
      return { text: submission(id) }
    })
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'interrupted')
    assert.equal(f.contexts.length, 1)
    assert.equal(f.prompts.length, 1)
    assert.equal(result.state.nodes[0]?.delivery?.validationAttempts ?? 0, 0)
  })
  it('records accepted delivery recovery without running the employee again or rewriting the original run', async () => {
    const f = await fixture(async (id, _iteration, root) => {
      await writeFile(join(root, `deliverables/${id}.txt`), 'Final findings '+id)
      return { text: submission(id) }
    })
    const first = await f.executor.execute(f.plan, 'task', 'run')
    const originalRunId = first.state.nodes[0]!.delivery!.finalFiles[0]!.nodeRunId
    const original = await f.runs.get(f.plan.owner, 'task', originalRunId)
    const state = structuredClone(first.state)
    state.status = 'interrupted'
    state.nodes[0]!.status = 'interrupted'
    const resumed = await f.executor.execute(f.plan, 'task', 'resume', state)
    assert.equal(resumed.status, 'completed')
    assert.equal(f.contexts.length, 2)
    const completion = f.events.filter(event => event.type === 'arrangement_node_completed').at(-1)!.data as { nodeRunId: string }
    assert.notEqual(completion.nodeRunId, originalRunId)
    const receipt = await f.runs.get(f.plan.owner, 'task', completion.nodeRunId)
    assert.equal(receipt?.resumedFromRunId, originalRunId)
    assert.equal(receipt?.outcome, 'completed')
    assert.deepEqual(await f.runs.get(f.plan.owner, 'task', originalRunId), original)
  })
  it('does not accept prose as completion and repairs invalid JSON automatically', async () => {
    const f = await fixture(async (id, iteration, root) => {
      await writeFile(join(root, `deliverables/${id}.txt`), 'Findings')
      return { text: iteration === 1 ? 'I have completed the work.' : submission(id) }
    })
    assert.equal((await f.executor.execute(f.plan, 'task', 'run')).status, 'completed')
    assert.match(f.prompts[1]!, /^你的最终回复不是合法的 JSON/)
  })
  it('hands over the frozen predecessor even if a later tool overwrites the workspace original', async () => {
    const f = await fixture(async (id, _iteration, root) => {
      await writeFile(join(root, `deliverables/${id}.txt`), 'Original')
      return { text: submission(id), afterAccept: id === 'a' ? () => writeFile(join(root, 'deliverables/a.txt'), 'mutated') : undefined }
    })
    const result = await f.executor.execute(f.plan, 'task', 'run')
    assert.equal(result.status, 'completed')
    assert.equal(f.contexts.length, 2)
    const prompt = f.contexts[1]!.fixedSystemPrompt!
    const path = prompt.match(/读取快照：([^\n]+)/)?.[1]
    assert.ok(path)
    assert.equal(await readFile(path, 'utf8'), 'Original')
    assert.equal(await readFile(join(f.root, 'deliverables/a.txt'), 'utf8'), 'mutated')
    assert.match(prompt, /需要补充公式、缓存值、格式或其他内容时，先复制到本节点自己的文件路径/)
  })

  it('recovers an updated legacy predecessor without rerunning its completed node and persists the recovery version', async () => {
    const f = await fixture(async (id, _iteration, root) => {
      assert.equal(id, 'b')
      await writeFile(join(root, 'deliverables/b.txt'), 'B findings')
      return { text: submission(id) }
    })
    const { createHash } = await import('node:crypto')
    const state = createArrangementExecutionState(f.plan.nodes)
    state.nodes[0] = { ...state.nodes[0]!, status: 'completed', output: 'Original summary', delivery: {
      validationAttempts: 1, issues: [], finalFiles: [{ id: 'report', path: 'deliverables/a.txt', format: 'txt',
        size: 8, sha256: createHash('sha256').update('Original').digest('hex'), nodeRunId: 'old-a', validatedAt: Date.now() }],
    } }
    state.nodes[1]!.status = 'ready'
    await writeFile(join(f.root, 'deliverables/a.txt'), 'Current valid findings')
    const result = await f.executor.execute(f.plan, 'task', 'resume', state)
    assert.equal(result.status, 'completed')
    assert.deepEqual(f.contexts.map(context => context.modelId), ['b'])
    assert.equal(result.state.nodes[0]?.output, 'Original summary')
    assert.equal(result.state.nodes[0]?.delivery?.finalFiles[0]?.snapshot?.source, 'workspace-recovery')
    assert.equal(f.checkpoint()?.state.nodes[0]?.delivery?.finalFiles[0]?.snapshot?.source, 'workspace-recovery')
    assert.match(f.contexts[0]!.fixedSystemPrompt!, /历史任务恢复版本/)
  })

  it('still refuses legacy automatic plans without delivery contracts', async () => {
    const old = await fixture(async id => ({ text: submission(id) }))
    old.plan.nodes[0]!.deliverables = undefined
    assert.equal((await old.executor.execute(old.plan, 'task', 'run')).status, 'failed')
    assert.equal(old.contexts.length, 0)
  })
})
