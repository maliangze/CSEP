import { z } from 'zod'
import type { ConnectorStore } from './connector-store'
import type { TaskOwnerScope } from './scope-path'
import { WriteChain } from './write-chain'

const schema = z.object({
  revision: z.string(),
  sender: z.string().optional(),
  modelId: z.string().optional(),
  autoPairSuppressed: z.boolean().optional(),
  taskId: z.string().optional(),
  groups: z.array(z.object({ id: z.string(), enabled: z.boolean(), taskId: z.string().optional() })).max(50),
  seen: z.array(z.string()).max(2048),
})
export type WecomChannelSettings = z.infer<typeof schema>

export class WecomChannelStore {
  private readonly writes = new WriteChain()
  constructor(private readonly store: Pick<ConnectorStore, 'read' | 'write'>) {}
  async read(scope: TaskOwnerScope, revision: string): Promise<WecomChannelSettings> {
    const value = await this.store.read(scope)
    const parsed = value == null ? undefined : schema.parse(value)
    return parsed?.revision === revision ? parsed : { revision, groups: [], seen: [] }
  }
  async update(scope: TaskOwnerScope, revision: string, valid: () => void, apply: (value: WecomChannelSettings) => boolean): Promise<WecomChannelSettings | undefined> {
    return this.writes.run(JSON.stringify(scope), async () => {
      valid()
      const value = await this.read(scope, revision)
      valid()
      if (!apply(value)) return undefined
      await this.store.write(scope, schema.parse(value))
      valid()
      return value
    })
  }
}
