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
import { bindScheduledScriptBackends, internalScheduledScriptBackends, MacDirectGrants, macScriptBackends, windowsScriptBackends } from './conversation-script-runtime'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { scheduledFilePublicationTool } from '../service/scheduled-operations'
import type { ScheduledNativeScriptPolicy } from '../../src/shared/scheduled-tasks'
import { powerShellTool, pythonTool } from '../pi/sdk/pi-coding-agent-adapter'
import { DEFAULT_SCRIPT_JOB_TIMEOUT_MS } from './script-run-limits'
import type { ScriptEngine } from './windows-script-broker'
import { registerMacProfile } from '../data/mac-direct-profiles'
import { assertPythonXlsx, mockPythonXlsx, pythonXlsxScript } from './python-xlsx-fixture'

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
  policy: ScheduledNativeScriptPolicy = realFixture && 'macResourcesPath' in realFixture ? 'mac-staged-v1' : 'windows-v1',
  { scriptDelayMs = 0, onlyEngine, xlsx = false }: { scriptDelayMs?: number; onlyEngine?: ScriptEngine; xlsx?: boolean } = {}): Promise<ScheduledNativeFixtureReceipt> {
  if (xlsx) assert.equal(onlyEngine, 'python')
  const expectedEngines: ScriptEngine[] = onlyEngine ? [onlyEngine] : ['python', 'powershell']
  const reportPath = xlsx ? 'report.xlsx' : 'report.md'
  const outputName = xlsx ? reportPath : 'result.txt'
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
  const publication = join(workspace, 'results')
  const olderReport = join(destination, 'older-report.md')
  const direct = policy === 'mac-direct-v1'
  const account = join(root, 'account')
  const filesRoot = join(root, 'direct-files')
  const original = (engine: ScriptEngine) => join(filesRoot, `${engine}.txt`)
  const python = [
    'from pathlib import Path',
    ...(direct ? [`source = Path(${JSON.stringify(original('python'))})`, `assert source.read_bytes() == b'before'`, `source.write_bytes(b'python')`] : []),
    ...(scriptDelayMs ? ['import time', `time.sleep(${scriptDelayMs / 1000})`] : []),
    `outside = Path(${JSON.stringify(olderReport)})`,
    ...(policy === 'windows-v1' ? ['assert outside.read_bytes() == b"Previous report"'] : []),
    'try:',
    '    outside.write_bytes(b"unexpected change")',
    'except PermissionError:',
    '    pass',
    'else:',
    '    raise RuntimeError("Outside write was not denied")',
    xlsx ? pythonXlsxScript : 'Path("outputs/result.txt").write_bytes(b"python")',
  ].join('\n')
  const powershell = [
    ...(direct ? [`$source = '${original('powershell').replaceAll("'", "''")}'`,
      `if ([IO.File]::ReadAllText($source) -cne 'before') { throw 'Unexpected original' }`, `[IO.File]::WriteAllText($source, 'powershell')`] : []),
    ...(scriptDelayMs ? [`Start-Sleep -Milliseconds ${scriptDelayMs}`] : []),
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
    planner: async () => ({ status: 'ready', objective: 'Produce a synthetic report', instruction: 'Create ' + reportPath, expectedOutput: 'Report',
      deliverables: [{ id: 'report', name: 'Report', format: xlsx ? 'xlsx' : 'md', path: reportPath, contentOutline: ['Result'], acceptanceCriteria: ['Result'] }] }),
    runner: {
      prepare: (run, guard) => taskRunner.prepare(run, guard),
      inspect: run => taskRunner.inspect(run),
      cancel: run => taskRunner.cancel(run),
      async launch(run, guard, remainingScheduledTime) {
        guard()
        assert.equal(runtime, undefined)
        assert.deepEqual(scope.currentScope(), owner)
        assert.match(run.taskId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
        assert.notEqual(run.taskId, run.definitionId)
        const planHash = `${run.id}:${run.revision}`
        assert.equal((await workPlans.get(owner, run.taskId))?.planHash, planHash)
        assert.equal(run.nativeScriptPolicy, policy)
        const grants = direct && realFixture && 'macResourcesPath' in realFixture
          ? new MacDirectGrants(tasks, data, realFixture.macResourcesPath, account) : undefined
        await grants?.authorize('scheduled', filesRoot)
        const scheduledScriptBackends = realFixture ? 'macResourcesPath' in realFixture ? macScriptBackends(tasks, realFixture.macResourcesPath,
          undefined, grants).scheduled
          : 'standardWindows' in realFixture ? windowsScriptBackends({ ...realFixture.standardWindows,
            systemRoot: process.env.SystemRoot, userDataDir: data }, tasks, true).scheduled
          : internalScheduledScriptBackends({ ...realFixture, optIn: '1', platform: process.platform, arch: process.arch,
            systemRoot: process.env.SystemRoot, userDataDir: data }, true, tasks)
          : bindScheduledScriptBackends(tasks, async (engine, _code, layout, _assert, _signal, access, timeout) => {
            assert.equal(access, direct ? 'full-local' : 'staged')
            if (direct) {
              assert.equal(await readFile(original(engine), 'utf8'), 'before')
              await writeFile(original(engine), engine)
            }
            assert.equal(timeout, DEFAULT_SCRIPT_JOB_TIMEOUT_MS)
            await writeFile(join(layout.outputs, outputName), xlsx ? await mockPythonXlsx() : engine)
            return { state: 'reaped', execution: { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false } }
          })
        assert.ok(scheduledScriptBackends)
        runtime = new TaskRuntime({ taskManager: tasks, taskRunStore: runs, workPlanStore: workPlans, arrangementCheckpointStore: checkpoints,
          getRefreshToken: () => 'test-only', onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() { assert.fail('Unexpected approval') },
          resolveEmployee: () => employee, authorizeScheduledEmployee: authorize, authorizeScheduledModel: authorize,
          scheduledScriptBackends: onlyEngine ? { [onlyEngine]: scheduledScriptBackends[onlyEngine] } : scheduledScriptBackends,
          createWorker: options => ({ async run() {
            const context = options.context
            assert.equal(!!context.executePython, expectedEngines.includes('python'))
            assert.equal(!!context.executePowerShell, expectedEngines.includes('powershell'))
            const config = { ...context, getAccessToken: async () => '', async authorizeTool(): Promise<boolean> { assert.fail('Unexpected script approval') } }
            const results: string[] = []
            for (const engine of expectedEngines) {
              const [tool, code] = engine === 'python' ? [pythonTool(config, '', context.executePython!), python] as const
                : [powerShellTool(config, context.executePowerShell!), powershell] as const
              engines.push(engine)
              const response = await tool.execute(engine, { purpose: 'Produce fixture output', code,
                output: { name: outputName, path: xlsx ? reportPath : engine + '.txt' } }, undefined, undefined, {} as never)
              if (response.details.isError) {
                executionFailure = `${engine}: ${JSON.stringify(response.content)}`
                assert.fail(executionFailure)
              }
              if (!xlsx) results.push(await readFile(join(context.workspaceDir, engine + '.txt'), 'utf8'))
            }
            if (!xlsx) await writeFile(join(context.workspaceDir, reportPath), results.join('\n'))
            await options.onResponseSettled?.({ text: JSON.stringify({ nodeId: 'employee-work', summary: 'Ready', finalDeliverables: [{ id: 'report', path: reportPath }] }), stopReason: 'stop' })
          }, async abort() {}, async dispose() {} }),
        })
        admitted.push(run.taskId)
        await taskRunner.launch(run, guard, remainingScheduledTime)
      },
    },
  })
  try {
    await mkdir(root, { recursive: true })
    await Promise.all([mkdir(publication, { recursive: true }), mkdir(destination)])
    await writeFile(olderReport, 'Previous report')
    if (direct) {
      await mkdir(filesRoot)
      for (const engine of expectedEngines) await writeFile(original(engine), 'before')
    }
    await tasks.initialize(); await tasks.setCurrentUser(owner.memberId, owner.enterpriseId)
    if (direct && realFixture && 'macResourcesPath' in realFixture) await registerMacProfile(data, account)
    const draft = await service.create('22222222-2222-4222-8222-222222222222', { name: 'Native schedule fixture', goal: `Create a synthetic report. Save the report to "${publication}".`,
      mode: 'general', modelId: 'model', workDir: workspace, scheduledAt: 2000, timezone: 'UTC', recurrence: { frequency: 'once', interval: 1 },
      permissions: direct ? { preset: 'full-local', approvalMode: 'auto-approve', unattendedFileAccess: true }
        : { preset: 'workspace-edit', approvalMode: 'auto-approve' } })
    const planned = await service.plan(draft.id, draft.revision)
    const definition = await service.confirm(planned.id, planned.revision)
    assert.equal(definition.nativeScriptPolicy, policy)
    now = 2000
    await service.scan()
    const [occurrence] = (await service.list()).occurrences
    assert.ok(occurrence)
    assert.equal(occurrence.definitionId, definition.id)
    assert.deepEqual(admitted, [occurrence.taskId])
    const deadline = Date.now() + (realFixture ? 190_000 + 2 * scriptDelayMs : xlsx ? 60_000 : 10_000)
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
      [[scheduledFilePublicationTool, reportPath, 'succeeded']])
    assert.equal((await service.list()).definitions[0]?.enabled, false)
    assert.deepEqual(admitted, [occurrence.taskId])
    assert.deepEqual(engines, expectedEngines)
    if (direct) for (const engine of expectedEngines) assert.equal(await readFile(original(engine), 'utf8'), engine)
    const plan = await workPlans.get(owner, occurrence.taskId)
    assert.ok(plan?.workspace.path)
    const saved = await readFile(join(publication, reportPath))
    assert.deepEqual(saved, await readFile(join(plan.workspace.path, reportPath)))
    if (xlsx) await assertPythonXlsx(saved)
    else assert.equal(saved.toString(), expectedEngines.join('\n'))
    assert.deepEqual(await readdir(publication), [reportPath])
    assert.equal(await readFile(olderReport, 'utf8'), 'Previous report')
    assert.deepEqual(await readdir(destination), ['older-report.md'])
    return { occurrenceId: occurrence.id, taskId: occurrence.taskId, revision: occurrence.revision,
      status: 'completed', attempts: settled[0]!.attempts.length, engines, published: reportPath, previousReportUnchanged: true }
  } finally {
    service.stop()
    await runtime?.stopAll()
  }
}
