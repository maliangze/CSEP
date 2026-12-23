import { z } from 'zod'

export const storageKinds = ['workspace', 'archive', 'attachments', 'temp'] as const
export type StorageKind = typeof storageKinds[number]
export const storageLabels = { workspace: '工作空间', archive: '生成文件', attachments: '附件副本', temp: '临时文件' } as const
export const fileStorageCommand = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['get', 'usage', 'choose', 'open', 'reset', 'clean-temp', 'migrate', 'prepare-downgrade']) }).strict(),
  z.object({ action: z.enum(['customize', 'follow']), kind: z.enum(storageKinds) }).strict(),
  z.object({ action: z.literal('apply'), token: z.uuid(), keepCustom: z.boolean() }).strict(),
])
export type FileStorageCommand = z.infer<typeof fileStorageCommand>
export interface FileStorageState {
  root?: string
  paths?: Record<StorageKind, string>
  custom: StorageKind[]
  preview?: { token: string; root: string; free: number; unavailable?: StorageKind[] }
  usage?: Record<StorageKind, number | null>
  incompleteUsage?: Record<'workspace' | 'archive', number>
  message?: string
}
