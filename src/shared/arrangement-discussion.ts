import { z } from 'zod'
import { attachmentImportLimits, attachmentRefSchema } from './attachment-contracts'
import { knowledgeSelectionSchema } from './knowledge-selection'

export const arrangementDiscussionSendSchema = z.strictObject({
  taskId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  message: z.string().trim().min(1).max(4000),
  // The stored reply and its rerun request append "-reply" to this ID.
  requestId: z.string().regex(/^[A-Za-z0-9_-]{1,122}$/),
  subscriptionId: z.string().trim().min(1).max(256).nullable().optional(),
  modelId: z.string().trim().min(1).max(512).optional(),
  knowledge: knowledgeSelectionSchema.optional(),
  attachmentSessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  attachmentRefs: z.array(attachmentRefSchema).min(1).max(attachmentImportLimits.maxFiles).optional(),
}).refine(value => !!value.attachmentSessionId === !!value.attachmentRefs &&
  (value.subscriptionId !== undefined) === (value.modelId !== undefined))

export type ArrangementDiscussionSend = z.infer<typeof arrangementDiscussionSendSchema>

export const arrangementDiscussionIntentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('answer'), response: z.string().trim().min(1).max(4000) }).strict(),
  z.object({ kind: z.literal('rerun'), input: z.enum(['current', 'snapshot', 'unspecified']), response: z.string().trim().min(1).max(1200) }).strict(),
  z.object({ kind: z.literal('retry-failed'), nodeId: z.string().max(128).optional(), response: z.string().trim().min(1).max(1200) }).strict(),
  z.object({ kind: z.literal('edit-plan'), response: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ kind: z.literal('edit-result'), response: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ kind: z.literal('edit-schedule'), response: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ kind: z.literal('compare-runs'), response: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ kind: z.literal('follow-up'), response: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ kind: z.literal('clarify'), question: z.string().trim().min(1).max(1200) }).strict(),
])

export type ArrangementDiscussionIntent = z.infer<typeof arrangementDiscussionIntentSchema>

export const arrangementDiscussionMessageSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1).max(8000),
  createdAt: z.number().int().nonnegative(),
  action: arrangementDiscussionIntentSchema.optional(),
})

export type ArrangementDiscussionMessage = z.infer<typeof arrangementDiscussionMessageSchema>

export const arrangementDiscussionViewSchema = z.object({
  taskId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  messages: z.array(arrangementDiscussionMessageSchema).max(200),
})

export type ArrangementDiscussionView = z.infer<typeof arrangementDiscussionViewSchema>
