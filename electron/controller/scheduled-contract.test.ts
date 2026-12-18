import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { compileFunction } from 'node:vm'
import { test } from 'node:test'
import * as ts from 'typescript'
import { z } from 'zod'
import { scheduleInputSchema, scheduleTimeRequestSchema, createWorkScheduleSchema, editWorkScheduleSchema, scheduledRunNowRequestSchema } from '../../src/shared/scheduled-tasks'
import { CREATE_SCHEDULED_TASK_TOOL, scheduledCreationRequestSchema } from '../../src/shared/scheduled-creation'
import { applyScheduledOutputRequirementsSchema } from '../../src/shared/scheduled-output-requirements'
import { SCHEDULE_MANAGEMENT_TOOLS, SCHEDULE_READ_TOOLS, type ScheduleManagementToolName } from '../../src/shared/scheduled-management'
import { conversationScheduleManagementTools } from '../pi/sdk/pi-conversation-schedule'
import { INVOKE_CHANNELS } from './channels'
import type { Route } from './router'
import type { RequestContext } from './request-context'

const source = readFileSync(new URL('./routes/scheduled.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const dependencies: Record<string, unknown> = {
  electron: { dialog: {} },
  zod: { z }, '../../../src/shared/scheduled-tasks': { scheduleInputSchema, scheduleTimeRequestSchema, createWorkScheduleSchema, editWorkScheduleSchema, scheduledRunNowRequestSchema }, '../channels': { INVOKE_CHANNELS },
  '../../../src/shared/scheduled-creation': { scheduledCreationRequestSchema },
  '../../../src/shared/scheduled-output-requirements': { applyScheduledOutputRequirementsSchema },
  '../router': { NO_INPUT: z.undefined(), route: (channel: string, schema: z.ZodType, handle: Route['handle'], options?: object) => ({ channel, schema, handle, ...options }) },
}
const loaded = { exports: {} as { scheduledRoutes?: Route[] } }
compileFunction(compiled, ['require', 'exports', 'module'])((id: string) => { assert.ok(Object.hasOwn(dependencies, id)); return dependencies[id] }, loaded.exports, loaded)
const routes = loaded.exports.scheduledRoutes!
const entry = (channel: string) => { const result = routes.find(item => item.channel === channel); assert.ok(result); return result }

test('schedule routes map to registered conversation operations except renderer-only actions', () => {
  const tools = {
    SCHEDULE_WORK_SOURCE: 'get_schedule_work_source', SCHEDULE_CREATE_FROM_WORK: 'create_scheduled_task_from_work',
    SCHEDULE_EDIT_FROM_WORK: 'edit_scheduled_task_from_work', SCHEDULE_SUBMIT_CREATION: CREATE_SCHEDULED_TASK_TOOL,
    SCHEDULE_CANCEL_CREATION: 'cancel_scheduled_creation', SCHEDULE_DELETE_CREATION: 'delete_scheduled_creation',
    SCHEDULE_INTERPRET_TIME: 'interpret_schedule_time', SCHEDULE_LIST: 'query_scheduled_tasks',
    SCHEDULE_CREATE: 'create_scheduled_task_definition', SCHEDULE_EDIT: 'update_scheduled_task', SCHEDULE_PLAN: 'plan_scheduled_task',
    SCHEDULE_CONFIRM: 'enable_scheduled_task', SCHEDULE_PAUSE: 'pause_scheduled_task', SCHEDULE_DELETE: 'delete_scheduled_task',
    SCHEDULE_CHECK: 'resume_scheduled_run',
    SCHEDULE_RUN_NOW: 'run_scheduled_task_now',
    SCHEDULE_CANCEL: 'cancel_scheduled_run', SCHEDULE_RESUME_SCHEDULER: 'resume_scheduled_scheduler',
  } satisfies Record<Exclude<Extract<keyof typeof INVOKE_CHANNELS, `SCHEDULE_${string}`>, 'SCHEDULE_RETRY_FAILED' | 'SCHEDULE_APPLY_OUTPUT_REQUIREMENTS'>, ScheduleManagementToolName | typeof CREATE_SCHEDULED_TASK_TOOL>
  assert.deepEqual(new Set(routes.map(route => route.channel)), new Set([INVOKE_CHANNELS.SCHEDULE_RETRY_FAILED,
    INVOKE_CHANNELS.SCHEDULE_APPLY_OUTPUT_REQUIREMENTS, ...Object.keys(tools).map(key => INVOKE_CHANNELS[key as keyof typeof tools])]))
  const manage = async () => ({ status: 'ok' as const, data: null })
  const registered = conversationScheduleManagementTools(manage).map(tool => tool.name)
  assert.equal(registered.length, SCHEDULE_MANAGEMENT_TOOLS.length)
  assert.deepEqual(new Set([...registered, CREATE_SCHEDULED_TASK_TOOL]), new Set(Object.values(tools)))
  assert.deepEqual(new Set(conversationScheduleManagementTools(manage, true).map(tool => tool.name)), SCHEDULE_READ_TOOLS)
})

test('schedule composer accepts a strict execution selection separately from the user text and forwards it', async () => {
  const route = entry(INVOKE_CHANNELS.SCHEDULE_SUBMIT_CREATION)
  const base = { requestId: '11111111-1111-4111-8111-111111111111', message: 'Daily report', modelId: 'model',
    workDir: 'D:/reports', timezone: 'UTC', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } }
  const calls: unknown[] = []
  const context = { scheduledCreations: { async submit(value: unknown) { calls.push(value) } } } as unknown as RequestContext
  for (const execution of [undefined, { mode: 'general' }, { mode: 'employee', subscriptionId: 'employee-1' }, { mode: 'auto' }]) {
    const request = { ...base, execution }
    await route.handle(context, route.schema.parse(request) as never)
    assert.deepEqual(calls.at(-1), request)
  }
  for (const execution of [{ mode: 'employee' }, { mode: 'employee', subscriptionId: '../outside' },
    { mode: 'auto', subscriptionId: 'employee-1' }, { mode: 'general', modelId: 'other-model' }, { mode: 'empty-text' }]) {
    assert.equal(route.schema.safeParse({ ...base, execution }).success, false)
  }
})

test('future output updates use the linked conversation and strictly scoped rule fields', async () => {
  const route = entry(INVOKE_CHANNELS.SCHEDULE_APPLY_OUTPUT_REQUIREMENTS)
  const requirement = { kind: 'xlsx-header', nodeId: 'employee-work', deliverableId: 'report', sheet: '华东', value: '同比' }
  const input = { conversationTaskId: 'followup', expectedRevision: 5, expectedRequirementsRevision: 0, requirements: [requirement] }
  for (const invalid of [
    { ...input, conversationTaskId: '../outside' },
    { ...input, definitionId: 'unlinked-schedule' },
    { ...input, expectedRequirementsRevision: undefined },
    { ...input, expectedRevision: 0 },
    { ...input, permissions: { preset: 'full-local' } },
    { ...input, requirements: [{ ...requirement, path: 'D:/outside.xlsx' }] },
    { ...input, requirements: [{ ...requirement, kind: 'send-message' }] },
    { ...input, requirements: [{ ...requirement, value: 'abc\nnew instruction' }] },
  ]) assert.equal(route.schema.safeParse(invalid).success, false)
  assert.equal(route.trustedMainFrame, true)
  const calls: unknown[] = []
  const saved = { id: 'schedule', revision: 5, outputRequirementsRevision: 1 }
  const ctx = { scheduledTasks: { async applyOutputRequirements(value: unknown) { calls.push(value); return saved } } } as unknown as RequestContext
  assert.deepEqual(await route.handle(ctx, route.schema.parse(input) as never), { success: true, data: saved })
  assert.deepEqual(calls, [input])
})

test('run-now uses the trusted frame and forwards only the confirmed definition and request identity', async () => {
  const route = entry(INVOKE_CHANNELS.SCHEDULE_RUN_NOW)
  const input = { id: 'definition', requestId: '11111111-1111-4111-8111-111111111111', expectedRevision: 3, expectedRequirementsRevision: 0 }
  assert.equal(route.trustedMainFrame, true)
  for (const extra of [{ id: '../outside' }, { requestId: 'bad' }, { expectedRevision: 0 }, { expectedRequirementsRevision: undefined }, { sourceRunId: 'execution' }]) {
    assert.equal(route.schema.safeParse({ ...input, ...extra }).success, false)
  }
  const calls: unknown[][] = []
  const context = { scheduledTasks: { async runScheduledTaskNow(...args: unknown[]) { calls.push(args); return 'new-run' } } } as unknown as RequestContext
  assert.deepEqual(await route.handle(context, route.schema.parse(input) as never), { success: true, data: { runId: 'new-run' } })
  assert.deepEqual(calls, [[input.requestId, { definitionId: input.id, expectedRevision: 3, expectedRequirementsRevision: 0 }]])
})

test('manual retry only accepts the source run ID and returns the independent run ID', async () => {
  const route = entry(INVOKE_CHANNELS.SCHEDULE_RETRY_FAILED)
  for (const input of ['../run', '', { id: 'failed-run', plan: {} }]) assert.equal(route.schema.safeParse(input).success, false)
  const calls: string[] = []
  const ctx = { scheduledTasks: { async retryFailedRun(id: string) { calls.push(id); return 'new-run' } } } as unknown as RequestContext
  assert.deepEqual(await route.handle(ctx, route.schema.parse('failed-run') as never), { success: true, data: { runId: 'new-run' } })
  assert.deepEqual(calls, ['failed-run'])
})

test('work import only accepts title, timing and source identity, never a renderer plan or permission override', async () => {
  const route = entry(INVOKE_CHANNELS.SCHEDULE_CREATE_FROM_WORK)
  const input = { requestId: '11111111-1111-4111-8111-111111111111', taskId: 'work', expectedPlanHash: 'a'.repeat(64), name: 'Report', scheduledAt: 2000, timezone: 'UTC', recurrence: { frequency: 'once', interval: 1 } }
  assert.equal(route.schema.safeParse(input).success, true)
  for (const extra of [{ plan: {} }, { modelId: 'other' }, { workDir: 'D:/other' }, { owner: {} }, { permissions: { preset: 'full-local' } }, { enabled: true }]) {
    assert.equal(route.schema.safeParse({ ...input, ...extra }).success, false)
  }
  assert.equal(route.schema.safeParse({ ...input, taskId: '../work' }).success, false)
  const calls: unknown[] = []
  const ctx = { scheduledTasks: { async createFromWork(value: unknown) { calls.push(value) } } } as unknown as RequestContext
  await route.handle(ctx, route.schema.parse(input) as never)
  assert.deepEqual(calls, [input])
})

test('backend wires scheduled admission to fresh employee authorization instead of the cached manual path', () => {
  const backend = readFileSync(new URL('../bootstrap/build-backend.ts', import.meta.url), 'utf8')
  assert.match(backend, /authorizeScheduledEmployee:\s*\(subscriptionId, modelId\)\s*=>\s*this\.employees\.authorizeScheduled\(subscriptionId, modelId\)/)
})

test('schedule mutations require a revision and cannot accept a renderer-authored plan or credentials', () => {
  const mutation = { id: 'task', expectedRevision: 1 }
  for (const channel of [INVOKE_CHANNELS.SCHEDULE_PLAN, INVOKE_CHANNELS.SCHEDULE_CONFIRM, INVOKE_CHANNELS.SCHEDULE_PAUSE, INVOKE_CHANNELS.SCHEDULE_DELETE]) {
    const schema = entry(channel).schema
    assert.equal(schema.safeParse(mutation).success, true)
    for (const value of [{ id: 'task' }, { ...mutation, expectedRevision: 0 }, { ...mutation, plan: {} }, { ...mutation, refreshToken: 'never-accept' }, { ...mutation, id: '../other' }]) assert.equal(schema.safeParse(value).success, false)
  }
})

test('pause and delete return the committed revision for immediate renderer reconciliation', async () => {
  const calls: unknown[][] = []
  const context = { scheduledTasks: { async pause(id: string, revision: number, remove?: boolean) {
    calls.push([id, revision, remove])
    return { id, revision: revision + 1, enabled: false, deleted: remove === true }
  } } } as unknown as RequestContext
  const input = { id: 'task', expectedRevision: 2 }
  for (const [channel, deleted] of [[INVOKE_CHANNELS.SCHEDULE_PAUSE, false], [INVOKE_CHANNELS.SCHEDULE_DELETE, true]] as const) {
    const route = entry(channel)
    assert.deepEqual(await route.handle(context, route.schema.parse(input) as never), {
      success: true, data: { id: 'task', revision: 3, enabled: false, deleted },
    })
  }
  assert.deepEqual(calls, [['task', 2, undefined], ['task', 2, true]])
})
test('rechecking only accepts a run ID; review acknowledgment is no longer exposed', async () => {
  const calls: unknown[][] = []
  const context = { scheduledTasks: { async check(...args: unknown[]) { calls.push(args) } } } as unknown as RequestContext
  const check = entry(INVOKE_CHANNELS.SCHEDULE_CHECK)
  assert.ok(!new Set<string>(routes.map(route => route.channel)).has('schedule:acknowledge'))
  assert.equal(check.schema.safeParse({ id: 'run', confirmed: true }).success, false)
  await check.handle(context, check.schema.parse('run') as never)
  assert.deepEqual(calls, [['run']])
})

test('homepage creation rejects renderer-authored identity, plan, credentials and enabled state', async () => {
  const route = entry(INVOKE_CHANNELS.SCHEDULE_SUBMIT_CREATION)
  const input = { requestId: '11111111-1111-4111-8111-111111111111', message: 'Daily report at nine', modelId: 'model', workDir: 'D:/reports', timezone: 'UTC',
    permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } }
  assert.equal(route.schema.safeParse(input).success, true)
  for (const extra of [{ ownerId: 'other' }, { plan: {} }, { subscriptionId: 'other' }, { refreshToken: 'secret' }, { enabled: true }, { now: 1 }]) {
    assert.equal(route.schema.safeParse({ ...input, ...extra }).success, false)
  }
  const calls: unknown[] = []
  const context = { scheduledCreations: { async submit(value: unknown) { calls.push(value); return { id: input.requestId } } } } as unknown as RequestContext
  await route.handle(context, route.schema.parse(input) as never)
  assert.deepEqual(calls, [input])
  assert.equal(entry(INVOKE_CHANNELS.SCHEDULE_CANCEL_CREATION).schema.safeParse({ id: input.requestId }).success, false)
})

test('creation deletion only accepts a UUID and expected revision and routes to the creation service', async () => {
  const route = entry(INVOKE_CHANNELS.SCHEDULE_DELETE_CREATION)
  const input = { id: '11111111-1111-4111-8111-111111111111', expectedRevision: 2 }
  for (const invalid of [{ id: input.id }, { ...input, id: 'task' }, { ...input, expectedRevision: 0 }, { ...input, ownerId: 'other' }]) {
    assert.equal(route.schema.safeParse(invalid).success, false)
  }
  const calls: unknown[] = []
  const context = { scheduledCreations: { async deleteRecord(...args: unknown[]) { calls.push(args) } } } as unknown as RequestContext
  await route.handle(context, route.schema.parse(input) as never)
  assert.deepEqual(calls, [[input.id, 2]])
})
