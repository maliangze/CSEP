import * as assert from 'node:assert/strict'
import { TaskManager } from './task-manager'
import { TaskRuntime } from './task-runtime'
import { TaskRunStore } from '../data/task-run-store'
import { WorkPlanStore } from '../data/work-plan-store'
import { TaskMetadataStore } from '../data/task-metadata-store'
import { ArrangementCheckpointStore } from '../data/arrangement-checkpoint-store'
import { ScheduledTaskStore } from '../data/scheduled-task-store'
import { ScheduledTaskRunner } from '../service/scheduled-task-runner'
import { ScheduledTaskService } from '../service/scheduled-task-service'
import { bindScheduledScriptBackends, internalScheduledScriptBackends, macScriptBackends, windowsScriptBackends } from './conversation-script-runtime'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { scheduledFilePublicationTool } from '../service/scheduled-operations'
import type { ScheduledNativeScriptPolicy } from '../../src/shared/scheduled-tasks'

type NativeImages = Pick<Parameters<typeof internalScheduledScriptBackends>[0], 'packaged' | 'resourcesPath' | 'imagePins'>
type NativeFixture = NativeImages | { macResourcesPath: string } | { standardWindows: { resourcesPath: string; imagePins: unknown } }

export interface ScheduledNativeFixtureReceipt {
  occurrenceId: string
  taskId: string
  revision: number
  status: 'completed'
  attempts: number
  engines: string[]
  published: string
  previousReportUnchanged: true
}

/** The caller owns a new isolated root; no platform auth or connector port is used. */
export async function runScheduledNativeFixture(root: string, realFixture?: NativeFixture,
  policy: ScheduledNativeScriptPolicy = realFixture && 'macResourcesPath' in realFixture ? 'mac-staged-v1' : 'windows-v1'): Promise<ScheduledNativeFixtureReceipt> {
  const data = join(root, 'app-data'), workspace = join(root, 'workspace'), destination = join(root, 'published')
  const runs = new TaskRunStore(data), tasks = new TaskManager(data, null, undefined, runs)
  const workPlans = new WorkPlanStore(data), metadata = new TaskMetadataStore(data), checkpoints = new ArrangementCheckpointStore(data)
  const storage = new ScheduledTaskStore(data)
  const owner = { memberId: 'fixture-member', enterpriseId: 'fixture-enterprise' }
  const scope = { currentScope: () => tasks.getCurrentUserScope() }
  const employee = { subscriptionId: 'sub', modelId: 'model', gatewayUrl: 'http://gateway.invalid' }
  const authorize = async () => employee
  const engines: string[] = [], admitted: string[] = []
  let executionFailure: string | undefined
  const olderReport = join(destination, 'older-report.md')
  const python = [
    'from pathlib import Path',
    `outside = Path(${JSON.stringify(olderReport)})`,
    ...(policy === 'windows-v1' ? ['assert outside.read_bytes() == b"Previous report"'] : []),
    'try:',
    '    outside.write_bytes(b"unexpected change")',
    'except PermissionError:',
    '    Path("outputs/result.txt").write_bytes(b"python")',
    'else:',
    '    raise RuntimeError("Outside write was not denied")',
  ].join('\n')
  const powershell = [
    `$outside = '${olderReport.replaceAll("'", "''")}'`,
    ...(policy === 'windows-v1' ? [`if ([IO.File]::ReadAllText($outside) -cne 'Previous report') { throw 'Unexpected old report' }`] : []),
    `$denied = $false`,
    `try { [IO.File]::WriteAllText($outside, 'unexpected change') } catch [UnauthorizedAccessException] { $denied = $true }`,
    `if (!$denied) { throw 'Outside write was not denied' }`,
    `[IO.File]::WriteAllText([IO.Path]::Combine($PWD.Path, 'outputs', 'result.txt'), 'powershell')`,
  ].join('\n')
  let now = 1000
  let runtime: TaskRuntime | undefined
  const taskRunner = new ScheduledTaskRunner({ scope, tasks, workPlans, metadata, checkpoints, runs, storage, authorize,
    nativeScriptPolicy: async () => policy,
    authorizeModel: authorize, execution: async () => { assert.ok(runtime); return runtime } })
  const service = new ScheduledTaskService({ scope, repository: storage, employee: authorize, authorizeModel: authorize, now: () => now,
    nativeScriptsForNewDefinitions: async () => policy,
    planner: async () => ({ status: 'ready', objective: 'Produce a synthetic report', instruction: 'Create report.md', expectedOutput: 'Report',
      deliverables: [{ id: 'report', name: 'Report', format: 'md', path: 'report.md', contentOutline: ['Result'], acceptanceCriteria: ['Result'] }] }),
    runner: {
      prepare: (run, guard) => taskRunner.prepare(run, guard),
      inspect: run => taskRunner.inspect(run),
      cancel: run => taskRunner.cancel(run),
      async launch(run, guard) {
        guard()
        assert.equal(runtime, undefined)
        assert.deepEqual(scope.currentScope(), owner)
        assert.match(run.taskId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
        assert.notEqual(run.taskId, run.definitionId)
        const planHash = `${run.id}:${run.revision}`
        assert.equal((await workPlans.get(owner, run.taskId))?.planHash, planHash)
        assert.equal(run.nativeScriptPolicy, policy)
        const scheduledScriptBackends = realFixture ? 'macResourcesPath' in realFixture ? macScriptBackends(tasks, realFixture.macResourcesPath).scheduled
          : 'standardWindows' in realFixture ? windowsScriptBackends({ ...realFixture.standardWindows,
            systemRoot: process.env.SystemRoot, userDataDir: data }, tasks, true).scheduled
          : internalScheduledScriptBackends({ ...realFixture, optIn: '1', platform: process.platform, arch: process.arch,
            systemRoot: process.env.SystemRoot, userDataDir: data }, true, tasks)
          : bindScheduledScriptBackends(tasks, async (engine, _code, layout, _assert, _signal, access) => {
            assert.equal(access, 'staged')
            await writeFile(join(layout.outputs, 'result.txt'), engine)
            return { state: 'reaped', execution: { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false } }
          })
        assert.ok(scheduledScriptBackends)
        runtime = new TaskRuntime({ taskManager: tasks, taskRunStore: runs, workPlanStore: workPlans, arrangementCheckpointStore: checkpoints,
          getRefreshToken: () => 'test-only', onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() { assert.fail('Unexpected approval') },
          resolveEmployee: () => employee, authorizeScheduledEmployee: authorize, authorizeScheduledModel: authorize,
          scheduledScriptBackends,
          createWorker: options => ({ async run() {
            const context = options.context
            assert.ok(context.executePython && context.executePowerShell)
            const results: string[] = []
            for (const [engine, execute, code] of [['python', context.executePython, python], ['powershell', context.executePowerShell, powershell]] as const) {
              engines.push(engine)
              const execution = await execute('', code, undefined, { visitOutputs: async directory => {
                results.push(await readFile(join(directory, 'result.txt'), 'utf8'))
              } })
              if (execution.status !== 'finished' || execution.exitCode !== 0) {
                executionFailure = `${engine}: ${execution.status}, exit=${execution.exitCode}, signal=${execution.terminationSignal ?? 'none'}`
                assert.fail(executionFailure)
              }
            }
            await writeFile(join(context.workspaceDir, 'report.md'), results.join('\n'))
            await options.onResponseSettled?.({ text: JSON.stringify({ nodeId: 'employee-work', summary: 'Ready', finalDeliverables: [{ id: 'report', path: 'report.md' }] }), stopReason: 'stop' })
          }, async abort() {}, async dispose() {} }),
        })
        admitted.push(run.taskId)
        await taskRunner.launch(run, guard)
      },
    },
  })
  try {
    await Promise.all([mkdir(workspace), mkdir(destination)])
    await writeFile(olderReport, 'Previous report')
    await tasks.initialize(); await tasks.setCurrentUser(owner.memberId, owner.enterpriseId)
    const draft = await service.create('22222222-2222-4222-8222-222222222222', { name: 'Native schedule fixture', goal: 'Create a synthetic report',
      mode: 'general', modelId: 'model', workDir: workspace, scheduledAt: 2000, timezone: 'UTC', recurrence: { frequency: 'once', interval: 1 },
      outputDirectory: { path: destination }, permissions: { preset: 'workspace-edit', approvalMode: 'auto-approve' } }, undefined, async () => destination)
    const planned = await service.plan(draft.id, draft.revision)
    const definition = await service.confirm(planned.id, planned.revision)
    assert.equal(definition.nativeScriptPolicy, policy)
    now = 2000
    await service.scan()
    const [occurrence] = (await service.list()).occurrences
    assert.ok(occurrence)
    assert.equal(occurrence.definitionId, definition.id)
    assert.deepEqual(admitted, [occurrence.taskId])
    const deadline = Date.now() + (realFixture ? 190_000 : 10_000)
    while ((await tasks.getTask(occurrence.taskId))?.activeRunId && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 15))
    await service.scan(); await service.recover(); await service.scan()
    const settled = (await service.list()).occurrences
    if (realFixture && settled[0]?.status !== 'completed') {
      assert.equal(settled.length, 1)
      assert.equal(settled[0]?.attempts.length, 1)
      assert.deepEqual(admitted, [occurrence.taskId])
      assert.deepEqual(await readdir(destination), ['older-report.md'])
      assert.equal(await readFile(olderReport, 'utf8'), 'Previous report')
      assert.fail(`Real broker fixture did not complete: ${settled[0]?.error?.code ?? settled[0]?.status ?? 'missing'}; ${executionFailure ?? engines.at(-1) ?? 'before launch'}`)
    }
    assert.deepEqual(settled.map(run => [run.id, run.status, run.attempts.length]), [[occurrence.id, 'completed', 1]])
    assert.deepEqual(settled[0]?.operations?.map(operation => [operation.tool, operation.target, operation.status]),
      [[scheduledFilePublicationTool, 'report.md', 'succeeded']])
    assert.equal((await service.list()).definitions[0]?.enabled, false)
    assert.deepEqual(admitted, [occurrence.taskId])
    assert.deepEqual(engines, ['python', 'powershell'])
    const plan = await workPlans.get(owner, occurrence.taskId)
    assert.ok(plan?.workspace.path)
    assert.equal(await readFile(join(plan.workspace.path, 'report.md'), 'utf8'), 'python\npowershell')
    assert.equal(await readFile(join(destination, 'report.md'), 'utf8'), 'python\npowershell')
    assert.equal(await readFile(olderReport, 'utf8'), 'Previous report')
    assert.deepEqual((await readdir(destination)).sort(), ['older-report.md', 'report.md'])
    return { occurrenceId: occurrence.id, taskId: occurrence.taskId, revision: occurrence.revision,
      status: 'completed', attempts: settled[0]!.attempts.length, engines, published: 'report.md', previousReportUnchanged: true }
  } finally {
    service.stop()
    await runtime?.stopAll()
  }
}
