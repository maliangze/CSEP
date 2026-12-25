/**
 * electron/controller/routes/conversation.routes.ts — 3 条对话路由
 *
 * `conversation:create` 与 `task:create` 是同一个服务方法的两个薄入口
 * （渲染进程两个都在用：useWorkspaceDemo 用后者、useEnterpriseWorkspace 用前者）。
 */
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { INVOKE_CHANNELS } from '../channels'
import { route } from '../router'
import { CREATE_TASK_INVALID, createTaskInput } from './task'
import { attachmentImportLimits, attachmentRefSchema } from '../../../src/shared/attachment-contracts'
import { knowledgeSelectionSchema } from '../../../src/shared/knowledge-selection'
import { conversationQueueInputSchema } from '../../../src/shared/conversation-queue'
import { conversationScheduleDraftActionSchema, conversationScheduleDraftActionText } from '../../../src/shared/scheduled-creation'

/** 三种会话恢复模式，与服务层的 SessionRecoveryMode 同集合。 */
const recoveryMode = z.enum(['strict', 'confirm_rebuild', 'auto_rebuild_from_task_history'])

const continueInput = z.object({
  messageId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  taskId: z.string().min(1),
  prompt: z.string().trim(),
  recoveryMode: recoveryMode.optional(),
  confirmRecovery: z.boolean().optional(),
  approveConversationFullFileAccess: z.literal(true).optional(),
  attachmentSessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  attachmentRefs: z.array(attachmentRefSchema).max(attachmentImportLimits.maxFiles).optional(),
  knowledge: knowledgeSelectionSchema.optional(),
  scheduleDraftAction: conversationScheduleDraftActionSchema.optional(),
}).refine(input => input.attachmentRefs?.length ? !!input.attachmentSessionId : !!input.prompt)
  .refine(input => !input.scheduleDraftAction || (!input.attachmentRefs?.length && input.prompt === conversationScheduleDraftActionText(input.scheduleDraftAction)))

const switchEmployeeInput = z.union([
  z.object({ taskId: z.string().min(1), kind: z.literal('general'), modelId: z.string().trim().min(1) }).strict(),
  z.object({ taskId: z.string().min(1), kind: z.literal('employee').optional(), subscriptionId: z.string().min(1) }).strict(),
])

const switchModelInput = z.object({
  taskId: z.string().min(1),
  modelId: z.string().trim().min(1),
}).strict()

export const conversationRoutes = [
  route(INVOKE_CHANNELS.CONVERSATION_CREATE, createTaskInput, async (ctx, input) => ({
    success: true,
    task: await ctx.conversations.create(input),
  }), { invalidMessage: CREATE_TASK_INVALID }),

  route(INVOKE_CHANNELS.TASK_CONTINUE, continueInput, async (ctx, input) => {
    const result = await ctx.conversations.continue({
      messageId: input.messageId ?? randomUUID(),
      taskId: input.taskId,
      prompt: input.prompt,
      attachmentSessionId: input.attachmentSessionId,
      attachmentRefs: input.attachmentRefs,
      recoveryMode: input.recoveryMode,
      confirmRecovery: input.confirmRecovery === true,
      ...(input.approveConversationFullFileAccess ? { approveConversationFullFileAccess: true as const } : {}),
      ...(input.scheduleDraftAction ? { scheduleDraftAction: input.scheduleDraftAction } : {}),
      ...(input.knowledge ? { knowledge: input.knowledge } : {}),
      ...(input.attachmentSessionId ? { attachmentSessionId: input.attachmentSessionId } : {}),
      ...(input.attachmentRefs ? { attachmentRefs: input.attachmentRefs } : {}),
    })
    return { success: true, queued: result.queued }
  }, { trustedMainFrame: true, invalidMessage: '需要有效的任务与消息内容。' }),

  route(INVOKE_CHANNELS.CONVERSATION_QUEUE, conversationQueueInputSchema, async (ctx, input) => ({
    success: true, queue: await ctx.conversations.queue(input),
  })),

  route(INVOKE_CHANNELS.TASK_SWITCH_EMPLOYEE, switchEmployeeInput, async (ctx, input) => {
    const target = input.kind === 'general' ? { kind: input.kind, modelId: input.modelId } : input.subscriptionId
    const plan = await ctx.conversations.switchEmployee(input.taskId, target)
    return { success: true, ...(plan ? { plan } : {}) }
  }, { invalidMessage: '需要有效的任务与硅基伙伴。' }),

  route(INVOKE_CHANNELS.TASK_SWITCH_MODEL, switchModelInput, async (ctx, input) => {
    const plan = await ctx.conversations.switchModel(input.taskId, input.modelId)
    return { success: true, ...(plan ? { plan } : {}) }
  }, { invalidMessage: '请选择有效的会话与模型。' }),
]


