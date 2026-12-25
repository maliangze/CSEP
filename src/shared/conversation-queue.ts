import { z } from 'zod'

export const CONVERSATION_QUEUE_LIMIT = 10
const skipToken = z.string().regex(/^[a-f0-9]{64}$/)
const queueEntryIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
export const conversationStopTokenSchema = skipToken
export type ConversationStopConfirmation = { token: string; count: number }
export const conversationQueueItemSchema = z.object({
  id: queueEntryIdSchema,
  prompt: z.string().trim(),
  createdAt: z.number().finite(),
  attachmentNames: z.array(z.string()),
  recoveryConfirmationRequired: z.boolean().optional(),
  editable: z.boolean().optional(),
})
export const conversationQueueInputSchema = z.discriminatedUnion('action', [
  z.object({ taskId: z.string().min(1), action: z.literal('get') }).strict(),
  z.object({ taskId: z.string().min(1), action: z.literal('resume') }).strict(),
  z.object({ taskId: z.string().min(1), action: z.literal('skip'), skipToken }).strict(),
  z.object({ taskId: z.string().min(1), action: z.literal('prioritize'), entryId: queueEntryIdSchema }).strict(),
  z.object({ taskId: z.string().min(1), action: z.literal('remove'), entryId: queueEntryIdSchema }).strict(),
  z.object({ taskId: z.string().min(1), action: z.literal('update'), entryId: queueEntryIdSchema, prompt: z.string().trim().max(50_000) }).strict(),
  z.object({
    taskId: z.string().min(1), action: z.literal('reorder'),
    entryId: queueEntryIdSchema, toIndex: z.number().int().min(0).max(CONVERSATION_QUEUE_LIMIT - 1),
  }).strict(),
  z.object({
    taskId: z.string().min(1), action: z.literal('recover'),
    messageId: queueEntryIdSchema, confirmRecovery: z.literal(true),
  }).strict(),
])
export type ConversationQueueInput = z.infer<typeof conversationQueueInputSchema>
export const conversationQueueViewSchema = z.object({
  preparing: z.boolean().optional(),
  switching: z.boolean().optional(),
  paused: z.boolean(),
  skipToken: skipToken.optional(),
  skipped: z.boolean().optional(),
  items: z.array(conversationQueueItemSchema),
  failed: conversationQueueItemSchema.nullable(),
})
export type ConversationQueueView = z.infer<typeof conversationQueueViewSchema>
