import { z } from 'zod'

const id = z.string().trim().min(1).max(256).regex(/^[^\s\p{Cc}\p{Bidi_Control}]+$/u)
export const wecomChannelActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('credentials'), secret: z.string().trim().min(1).max(4096) }).strict(),
  z.object({ action: z.literal('receive'), enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('freeze'), enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('pair'), modelId: id }).strict(),
  z.object({ action: z.literal('confirm'), challenge: id }).strict(),
  z.object({ action: z.literal('test') }).strict(),
  z.object({ action: z.literal('unpair') }).strict(),
  z.object({ action: z.literal('group'), chatId: id, enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('send'), chatId: id, content: z.string().trim().min(1).max(4000) }).strict(),
])
export type WecomChannelAction = z.infer<typeof wecomChannelActionSchema>
export const wecomChannelStateSchema = z.object({
  status: z.enum(['offline', 'needs-credentials', 'paused', 'connecting', 'online', 'retrying', 'conflict', 'error']),
  paired: z.boolean(),
  frozen: z.boolean().optional(),
  personalChatId: id.optional(),
  taskId: id.optional(),
  lastReceivedAt: z.number().optional(),
  lastRepliedAt: z.number().optional(),
  groups: z.array(z.object({ id, enabled: z.boolean() })).optional(),
  challenge: z.object({ id, text: z.string(), modelId: id.optional(), sender: id.optional(), awaitingConfirmation: z.boolean(), expiresAt: z.number() }).optional(),
  test: z.object({ text: z.string(), state: z.enum(['waiting', 'received', 'replied', 'failed']), expiresAt: z.number() }).optional(),
})
export type WecomChannelState = z.infer<typeof wecomChannelStateSchema>
