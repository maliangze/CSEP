/**
 * electron/controller/routes/task.routes.ts — 13 条任务路由
 *
 * 每条只做三件事：schema 声明入参、调服务、把成功值组成响应。
 * scope 校验、员工授权、NOT_FOUND / INVALID_STATE 的判定全在 `service/`。
 */
import { z } from 'zod'
import { arrangementInputReplySchema } from '../../../src/shared/arrangement-input'
import type { TaskRunRecord } from '../../data/task-run-store'
import { INVOKE_CHANNELS } from '../channels'
import { NO_INPUT, route } from '../router'
import { attachmentImportLimits, attachmentRefSchema } from '../../../src/shared/attachment-contracts'
import { knowledgeSelectionSchema } from '../../../src/shared/knowledge-selection'
import { conversationStopTokenSchema } from '../../../src/shared/conversation-queue'

/** 任务 ID：非空字符串。原 handler 逐个写的 `typeof x !== 'string' || !x` 就是它。 */
const taskId = z.string().min(1)
const TASK_ID_INVALID = '需要有效的任务 ID。'

/** run 查询的两个 ID。 */
const runIds = z.object({ taskId, runId: z.string().min(1) })
const RUN_IDS_INVALID = '需要有效的任务与执行记录 ID。'

/** 建任务的入参。`task:create` 与 `conversation:create` 共用。 */
export const createTaskInput = z.object({
  title: z.string().trim().min(1),
  prompt: z.string().trim().min(1),
  workDir: z.string().trim().min(1).optional(),
  subscriptionId: z.string(),
  attachmentSessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  attachmentRefs: z.array(attachmentRefSchema).max(attachmentImportLimits.maxFiles).optional(),
  knowledge: knowledgeSelectionSchema.optional(),
})
export const CREATE_TASK_INVALID = '任务请求参数不合法。'

/** 渲染进程既可能只传 taskId，也可能传 `{ taskId }`——两种都收，收成同一个形状。 */
const executeInput = z.union([taskId, z.object({ taskId })]).transform(
  value => (typeof value === 'string' ? value : value.taskId),
)
const cancelInput = z.union([taskId, z.object({ taskId, reason: z.string().trim().max(2000).optional(), confirmationToken: conversationStopTokenSchema.nullable().optional() })])
  .transform(value => typeof value === 'string' ? { taskId: value, reason: undefined, confirmationToken: undefined } : value)
const retryInput = z.union([
  taskId,
  z.object({ taskId, nodeId: z.string().min(1).optional(), inputReply: arrangementInputReplySchema.omit({ referenceMaterials: true }).optional() }).strict()
    .refine(value => !value.inputReply || !!value.nodeId),
]).transform(value => typeof value === 'string' ? { taskId: value, nodeId: undefined, inputReply: undefined } : value)
const rerunInput = z.object({
  taskId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  inputStrategy: z.enum(['current', 'snapshot']).optional(),
}).strict()
const deleteInput = z.union([taskId, z.object({ taskId, includeExecutions: z.literal(true) }).strict()])
const updateTaskDetailsInput = z.object({
  taskId,
  title: z.string().trim().min(1).max(100).refine(value => !Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)).optional(),
  pinned: z.boolean().optional(),
}).strict().refine(value => value.title !== undefined || value.pinned !== undefined)
const discussionSendInput = z.object({ taskId, message: z.string().trim().min(1).max(4000), requestId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }).strict()

/** run 记录投影：只把渲染进程契约里声明的字段送出去。 */
function toClientTaskRun(record: TaskRunRecord) {
  return {
    id: record.id,
    taskId: record.taskId,
    subscriptionId: record.subscriptionId,
    modelId: record.modelId,
    runtimeKey: record.runtimeKey,
    outcome: record.outcome,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    sessionId: record.sessionId,
    error: record.error,
    ...(record.knowledge ? { knowledge: structuredClone(record.knowledge) } : {}),
  }
}

export const taskRoutes = [
  route(INVOKE_CHANNELS.TASK_CREATE, createTaskInput, async (ctx, input) => ({
    success: true,
    // 渲染进程的对话编辑器用的是 task:create，所以这里也按对话任务初始化，
    // 首轮运行才会走任务级共享 Pi 会话。两个 channel 都是同一个服务方法的薄入口。
    task: await ctx.conversations.create(input),
  }), { invalidMessage: CREATE_TASK_INVALID }),

  route(INVOKE_CHANNELS.TASK_EXECUTE, executeInput, async (ctx, id) => {
    await ctx.tasks.execute(id)
    return { success: true }
  }, { invalidMessage: TASK_ID_INVALID }),

  route(INVOKE_CHANNELS.TASK_RETRY, retryInput, async (ctx, input) => {
    await ctx.tasks.retry(input.taskId, input.nodeId, input.inputReply)
    return { success: true }
  }, { invalidMessage: TASK_ID_INVALID }),

  route(INVOKE_CHANNELS.TASK_RERUN, rerunInput, async (ctx, input) => ({
    success: true,
    ...await ctx.tasks.rerun(input.taskId, input.requestId, input.inputStrategy),
  }), { invalidMessage: '重新执行参数不合法。', trustedMainFrame: true }),

  route(INVOKE_CHANNELS.ARRANGEMENT_DISCUSSION_GET, taskId, async (ctx, id) => ({
    success: true, discussion: await ctx.tasks.arrangementDiscussion(id),
  }), { invalidMessage: TASK_ID_INVALID }),

  route(INVOKE_CHANNELS.ARRANGEMENT_DISCUSSION_SEND, discussionSendInput, async (ctx, input) => ({
    success: true, discussion: await ctx.tasks.discussArrangement(input),
  }), { invalidMessage: '编排会话消息不合法。', trustedMainFrame: true }),

  route(INVOKE_CHANNELS.TASK_PAUSE, taskId, async (ctx, id) => {
    await ctx.tasks.pause(id)
    return { success: true }
  }, { invalidMessage: TASK_ID_INVALID }),

  route(INVOKE_CHANNELS.TASK_CANCEL, cancelInput, async (ctx, input) => {
    const confirmation = await ctx.tasks.cancel(input.taskId, input.reason, input.confirmationToken)
    return { success: true, ...(confirmation && { confirmation }) }
  }, { invalidMessage: TASK_ID_INVALID }),

  route(INVOKE_CHANNELS.TASK_DELETE, deleteInput, async (ctx, input) => {
    if (typeof input === 'string') await ctx.tasks.delete(input)
    else await ctx.tasks.deleteExecutionGroup(input.taskId)
    return { success: true }
  }, { invalidMessage: TASK_ID_INVALID }),

  route(INVOKE_CHANNELS.TASK_UPDATE_DETAILS, updateTaskDetailsInput, async (ctx, input) => ({
    success: true,
    task: await ctx.tasks.updateDetails(input.taskId, {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
    }),
  }), { invalidMessage: '工作详情参数不合法。' }),

  route(INVOKE_CHANNELS.TASK_GET, taskId, async (ctx, id) => ({
    success: true,
    task: await ctx.tasks.get(id),
  }), { invalidMessage: TASK_ID_INVALID }),

  route(INVOKE_CHANNELS.TASK_GET_ALL, NO_INPUT, async ctx => ({
    success: true,
    tasks: await ctx.tasks.list(),
  })),

  route(INVOKE_CHANNELS.SCRIPT_JOB_LIST, NO_INPUT, async ctx => ({ success: true, jobs: await ctx.tasks.scriptJobs() }), { trustedMainFrame: true }),
  route(INVOKE_CHANNELS.SCRIPT_JOB_CONTROL, z.strictObject({ taskId: taskId.max(128), jobId: z.uuid(), action: z.enum(['promote', 'stop']) }),
    async (ctx, input) => ({ success: true, accepted: await ctx.tasks.controlScriptJob(input) }), { trustedMainFrame: true }),

  route(INVOKE_CHANNELS.TASK_GET_STATS, NO_INPUT, async ctx => ({
    success: true,
    stats: await ctx.tasks.stats(),
  })),

  route(INVOKE_CHANNELS.TASK_GET_MESSAGES, taskId, async (ctx, id) => ({
    success: true,
    messages: await ctx.tasks.messages(id),
  }), { invalidMessage: TASK_ID_INVALID }),

  route(INVOKE_CHANNELS.TASK_LIST_RUNS, taskId, async (ctx, id) => ({
    success: true,
    runs: (await ctx.tasks.listRuns(id)).map(toClientTaskRun),
  }), { invalidMessage: TASK_ID_INVALID }),

  route(INVOKE_CHANNELS.TASK_CONTEXT_USAGE, taskId, async (ctx, id) => ({
    success: true,
    usage: await ctx.tasks.contextUsage(id),
  }), { invalidMessage: TASK_ID_INVALID }),

  route(INVOKE_CHANNELS.TASK_GET_RUN, runIds, async (ctx, input) => ({
    success: true,
    run: toClientTaskRun(await ctx.tasks.getRun(input.taskId, input.runId)),
  }), { invalidMessage: RUN_IDS_INVALID }),

  route(INVOKE_CHANNELS.TASK_GET_TIMELINE, runIds, async (ctx, input) => ({
    success: true,
    events: await ctx.tasks.timeline(input.taskId, input.runId),
  }), { invalidMessage: RUN_IDS_INVALID }),
]


