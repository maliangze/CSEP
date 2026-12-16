import { z } from 'zod'
import { dialog } from 'electron'
import { scheduleInputSchema, scheduleTimeRequestSchema, createWorkScheduleSchema, editWorkScheduleSchema, scheduledRunNowRequestSchema } from '../../../src/shared/scheduled-tasks'
import { scheduledCreationRequestSchema } from '../../../src/shared/scheduled-creation'
import { applyScheduledOutputRequirementsSchema } from '../../../src/shared/scheduled-output-requirements'
import { INVOKE_CHANNELS } from '../channels'
import { NO_INPUT, route } from '../router'
import type { RequestContext } from '../request-context'

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const mutation = z.object({ id, expectedRevision: z.number().int().positive() }).strict()
const creationMutation = mutation.extend({ id: z.string().uuid() })
const selectOutputDirectory = (ctx: RequestContext) => async (path: string) => {
  const window = ctx.window()
  if (!window) return null
  const result = await dialog.showOpenDialog(window, { title: '授权定时任务的产出目录（同名时先备份再覆盖）', defaultPath: path, properties: ['openDirectory'] })
  return result.canceled ? null : result.filePaths[0] ?? null
}
export const scheduledRoutes = [
  route(INVOKE_CHANNELS.SCHEDULE_WORK_SOURCE, id, async (ctx, value) => ({ success: true, data: await ctx.scheduledTasks.workSource(value) })),
  route(INVOKE_CHANNELS.SCHEDULE_CREATE_FROM_WORK, createWorkScheduleSchema, async (ctx, value) => ({ success: true, data: await ctx.scheduledTasks.createFromWork(value) }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.SCHEDULE_EDIT_FROM_WORK, editWorkScheduleSchema, async (ctx, value) => ({ success: true, data: await ctx.scheduledTasks.editFromWork(value) }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.SCHEDULE_SUBMIT_CREATION, scheduledCreationRequestSchema, async (ctx, value) => ({ success: true, data: await ctx.scheduledCreations.submit(value) })),
  route(INVOKE_CHANNELS.SCHEDULE_CANCEL_CREATION, creationMutation, async (ctx, value) => ({ success: true, data: await ctx.scheduledCreations.cancel(value.id, value.expectedRevision) })),
  route(INVOKE_CHANNELS.SCHEDULE_DELETE_CREATION, creationMutation, async (ctx, value) => ({ success: true, data: await ctx.scheduledCreations.deleteRecord(value.id, value.expectedRevision) })),
  route(INVOKE_CHANNELS.SCHEDULE_INTERPRET_TIME, scheduleTimeRequestSchema, async (ctx, value) => ({ success: true, data: await ctx.scheduledTasks.interpretTime(value) })),
  route(INVOKE_CHANNELS.SCHEDULE_LIST, NO_INPUT, async ctx => ({ success: true, data: await ctx.scheduledTasks.list() })),
  route(INVOKE_CHANNELS.SCHEDULE_CREATE, z.object({ requestId: id, input: scheduleInputSchema }).strict(), async (ctx, value) => ({ success: true, data: await ctx.scheduledTasks.create(value.requestId, value.input, undefined, selectOutputDirectory(ctx)) }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.SCHEDULE_EDIT, mutation.extend({ input: scheduleInputSchema }), async (ctx, value) => ({ success: true, data: await ctx.scheduledTasks.edit(value.id, value.expectedRevision, value.input, undefined, selectOutputDirectory(ctx)) }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.SCHEDULE_APPLY_OUTPUT_REQUIREMENTS, applyScheduledOutputRequirementsSchema, async (ctx, value) => ({
    success: true, data: await ctx.scheduledTasks.applyOutputRequirements(value),
  }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.SCHEDULE_PLAN, mutation, async (ctx, value) => ({ success: true, data: await ctx.scheduledTasks.plan(value.id, value.expectedRevision) })),
  route(INVOKE_CHANNELS.SCHEDULE_CONFIRM, mutation, async (ctx, value) => ({ success: true, data: await ctx.scheduledTasks.confirm(value.id, value.expectedRevision) }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.SCHEDULE_PAUSE, mutation, async (ctx, value) => ({ success: true, data: await ctx.scheduledTasks.pause(value.id, value.expectedRevision) })),
  route(INVOKE_CHANNELS.SCHEDULE_DELETE, mutation, async (ctx, value) => ({ success: true, data: await ctx.scheduledTasks.pause(value.id, value.expectedRevision, true) })),
  route(INVOKE_CHANNELS.SCHEDULE_CHECK, id, async (ctx, value) => { await ctx.scheduledTasks.check(value); return { success: true } }),
  route(INVOKE_CHANNELS.SCHEDULE_RETRY_FAILED, id, async (ctx, value) => ({ success: true, data: { runId: await ctx.scheduledTasks.retryFailedRun(value) } }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.SCHEDULE_RUN_NOW, scheduledRunNowRequestSchema, async (ctx, { id, requestId, expectedRevision, expectedRequirementsRevision }) => ({
    success: true, data: { runId: await ctx.scheduledTasks.runScheduledTaskNow(requestId, { definitionId: id, expectedRevision, expectedRequirementsRevision }) },
  }), { trustedMainFrame: true, invalidMessage: '立即执行参数不合法。' }),
  route(INVOKE_CHANNELS.SCHEDULE_CANCEL, id, async (ctx, value) => { await ctx.scheduledTasks.cancel(value); return { success: true } }),
  route(INVOKE_CHANNELS.SCHEDULE_RESUME_SCHEDULER, NO_INPUT, async ctx => { await ctx.scheduledTasks.resume(); return { success: true } }),
]
