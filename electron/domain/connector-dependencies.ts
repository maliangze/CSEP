import { z } from 'zod'

const fileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const relativeFile = z.string().min(1).max(300).refine(value =>
  !value.includes('\\') && !value.includes(':') && !value.includes('\0') &&
  value.split('/').every(part => part.length > 0 && part !== '.' && part !== '..'))
export const connectorDependencySchema = z.object({
  id: z.enum(['dingtalk', 'feishu', 'wecom', 'cad-toolbox', 'database']),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  platform: z.enum(['win32', 'darwin', 'linux']),
  arch: z.enum(['x64', 'arm64']),
  archive: fileName,
  sha256: digest,
  bytes: z.number().int().positive().max(512 * 1024 * 1024),
  binary: fileName,
  files: z.array(z.object({
    name: relativeFile, sha256: digest, bytes: z.number().int().nonnegative().max(256 * 1024 * 1024),
    archivePath: z.string().max(300).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/).optional(),
    executable: z.boolean().optional(),
  })).min(1).max(20000),
}).superRefine((item, ctx) => {
  const names = item.files.map(file => file.name)
  if (new Set(names).size !== names.length || !names.includes(item.binary) || item.id !== 'database' && !names.includes('LICENSE') || item.id === 'dingtalk' && !names.includes('dws-skills.zip')) {
    ctx.addIssue({ code: 'custom', message: 'Incomplete connector dependency' })
  }
  const cad = item.id === 'cad-toolbox'
  if (!cad && (item.bytes > 128 * 1024 * 1024 || item.files.length > 12 || item.files.some(file => file.bytes === 0) ||
      names.some(name => !fileName.safeParse(name).success))) {
    ctx.addIssue({ code: 'custom', message: 'Invalid CLI dependency layout' })
  }
  if (cad && (!names.some(name => name.startsWith('python/')) || !names.some(name => name.startsWith('wheels/')))) {
    ctx.addIssue({ code: 'custom', message: 'Incomplete CAD environment' })
  }
  if (item.files.reduce((sum, file) => sum + file.bytes, 0) > (cad ? 2 * 1024 * 1024 * 1024 : 512 * 1024 * 1024)) ctx.addIssue({ code: 'custom', message: 'Connector dependency too large' })
})
export const connectorDependenciesSchema = z.object({ schemaVersion: z.literal(1), components: z.array(connectorDependencySchema).min(3).max(5) }).superRefine((manifest, ctx) => {
  const ids = new Set(manifest.components.map(item => item.id))
  const required = ['dingtalk', 'feishu', 'wecom'] as const
  if (ids.size !== manifest.components.length || !required.every(id => ids.has(id)) || new Set(manifest.components.map(item => `${item.platform}-${item.arch}`)).size !== 1) {
    ctx.addIssue({ code: 'custom', message: 'Invalid connector component set' })
  }
})
export type ConnectorDependency = z.infer<typeof connectorDependencySchema>
export interface DependencyProgress { phase: 'downloading' | 'verifying'; received: number; total: number }
export interface ConnectorDependencyPort {
  ensure(signal: AbortSignal, progress: (value: DependencyProgress) => void): Promise<void>
}
