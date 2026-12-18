import { z } from 'zod'

export const windowsWechatShareProgressSchema = z.union([
  z.object({ phase: z.enum(['checking', 'signing', 'checking-trust', 'installing', 'registering', 'disabling', 'opening-certificate', 'canceling']) }).strict(),
  z.object({
    phase: z.literal('downloading'),
    receivedBytes: z.number().int().nonnegative(),
    totalBytes: z.number().int().positive(),
    retrying: z.literal(true).optional(),
  }).strict().refine(progress => progress.receivedBytes <= progress.totalBytes),
])
export type WindowsWechatShareProgress = z.infer<typeof windowsWechatShareProgressSchema>

export const windowsWechatShareStatusSchema = z.object({
  status: z.enum(['enabled', 'disabled', 'unavailable', 'external', 'repair', 'update', 'busy', 'error', 'untrusted', 'conflict']),
  installed: z.boolean(),
  certificateAvailable: z.boolean(),
  localSigning: z.literal(true).optional(),
  message: z.string().min(1).max(240),
  packageVersion: z.string().max(32).optional(),
  progress: windowsWechatShareProgressSchema.optional(),
}).strict()
export type WindowsWechatShareStatus = z.infer<typeof windowsWechatShareStatusSchema>
