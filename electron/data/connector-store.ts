import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { ConnectorId } from '../../src/shared/connectors'
import { ConnectorStorageError } from '../errors/connector-storage-error'
import { ScopePath, type TaskOwnerScope } from './scope-path'
import { writeJsonAtomic } from './atomic-file'

export interface ConnectorEncryption {
  available(): boolean
  encrypt(value: string): string
  decrypt(value: string): string
}

const envelopeSchema = z.object({ version: z.literal(1), encrypted: z.string().min(1) })

export class ConnectorStore {
  private readonly paths: ScopePath
  constructor(userDataDir: string, private readonly encryption: ConnectorEncryption, private readonly name: ConnectorId | `${ConnectorId}-workspace` | 'wechat-inbox' | 'wechat-binding' | 'wecom-channel' = 'dingtalk') { this.paths = new ScopePath(userDataDir) }
  async read(scope: TaskOwnerScope): Promise<unknown> {
    if (!this.encryption.available()) throw new ConnectorStorageError('unavailable')
    const path = this.path(scope)
    let contents: string
    try {
      contents = await readFile(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw new ConnectorStorageError('read')
    }
    let envelope: z.infer<typeof envelopeSchema>
    try { envelope = envelopeSchema.parse(JSON.parse(contents)) }
    catch { throw new ConnectorStorageError('envelope') }
    let plaintext: string
    try { plaintext = this.encryption.decrypt(envelope.encrypted) }
    catch { throw new ConnectorStorageError('decrypt') }
    try { return JSON.parse(plaintext) }
    catch { throw new ConnectorStorageError('payload') }
  }
  async write(scope: TaskOwnerScope, value: unknown): Promise<void> {
    if (!this.encryption.available()) throw new ConnectorStorageError('unavailable')
    const path = this.path(scope)
    let encrypted: string
    try { encrypted = this.encryption.encrypt(JSON.stringify(value)) }
    catch { throw new ConnectorStorageError('encrypt') }
    try { await writeJsonAtomic(path, { version: 1, encrypted }, { backup: false, durable: true }) }
    catch { throw new ConnectorStorageError('write') }
  }
  private path(scope: TaskOwnerScope): string { return join(this.paths.ownerRoot(scope), 'connectors', `${this.name}.json`) }
}
