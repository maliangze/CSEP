import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { yutongCredentialsSchema, type ConnectorCredentials, type ConnectorState } from '../../src/shared/connectors'
import type { ConnectorStore } from '../data/connector-store'
import type { TaskOwnerScope } from '../data/scope-path'
import { WriteChain } from '../data/write-chain'
import { ConnectorInputError, type ConnectorBinding, type ConnectorRuntimePort, type LocalConnectorAuthorization } from '../domain/connectors'
import { ConnectorStorageError, connectorStorageMessage } from '../errors/connector-storage-error'
import { discoverYutongTools, yutongHttpFailure, yutongMcpFetch, yutongServer, yutongToolError, yutongToolNamesSchema } from './yutong-api'

const recordSchema = z.object({ revision: z.uuid(), connectedAt: z.number(), credentials: yutongCredentialsSchema, tools: yutongToolNamesSchema.optional() })
const key = (scope: TaskOwnerScope): string => JSON.stringify([scope.enterpriseId, scope.memberId])

export class YutongWorkspaceRuntime implements ConnectorRuntimePort {
  private readonly attempts = new Map<string, AbortController>()
  private readonly versions = new Map<string, string>()
  private readonly leases = new Map<string, AbortController>()
  private readonly writes = new WriteChain()
  private epoch = 0
  constructor(private readonly options: { store: Pick<ConnectorStore, 'read' | 'write'>; currentScope(): TaskOwnerScope | null; request?: typeof fetch }) {}
  private current(scope: TaskOwnerScope): boolean { const owner = this.options.currentScope(); return !!owner && key(owner) === key(scope) }
  private async read(scope: TaskOwnerScope) { const value = await this.options.store.read(scope); return value == null ? undefined : recordSchema.parse(value) }
  private invalidate(scope: TaskOwnerScope): void { this.leases.get(key(scope))?.abort(); this.leases.delete(key(scope)); this.versions.set(key(scope), randomUUID()) }
  async state(scope: TaskOwnerScope): Promise<ConnectorState> {
    const epoch = this.epoch
    if (!this.current(scope)) return { id: 'yutong', status: 'disconnected' }
    if (this.attempts.has(key(scope))) return { id: 'yutong', status: 'authorizing', phase: 'authorization', notice: '正在验证宇彤云连接。' }
    try {
      const record = await this.read(scope)
      if (!record || !this.current(scope) || epoch !== this.epoch) return { id: 'yutong', status: 'disconnected' }
      if (this.versions.has(key(scope)) && this.versions.get(key(scope)) !== record.revision) return { id: 'yutong', status: 'error', error: '宇彤云连接已失效，请重新连接。' }
      return { id: 'yutong', status: 'connected', coverage: 'workspace', connectedAt: record.connectedAt }
    } catch (error) { return { id: 'yutong', status: 'error', error: connectorStorageMessage(error, '本地宇彤云连接数据格式异常，请重新连接。') } }
  }
  async connect(scope: TaskOwnerScope, credentials?: ConnectorCredentials): Promise<void> {
    const parsed = yutongCredentialsSchema.safeParse(credentials)
    if (!parsed.success) throw new ConnectorInputError('请输入有效的宇彤云 API Key。')
    if (!this.current(scope)) throw new ConnectorInputError('登录身份已变化，请重新连接宇彤云。')
    if (this.attempts.has(key(scope))) throw new ConnectorInputError('正在验证宇彤云，请稍候。')
    const controller = new AbortController(); const epoch = this.epoch
    this.attempts.set(key(scope), controller)
    const valid = (): boolean => !controller.signal.aborted && epoch === this.epoch && this.current(scope) && this.attempts.get(key(scope)) === controller
    try {
      await this.writes.run(key(scope), async () => {
        if (!valid()) throw new ConnectorInputError('宇彤云连接已取消。')
        const previous = await this.read(scope).catch(error => {
          if (error instanceof z.ZodError || (error instanceof ConnectorStorageError && ['decrypt', 'envelope', 'payload'].includes(error.reason))) return undefined
          throw error
        })
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)])
        const authenticated = yutongMcpFetch(parsed.data, signal, (input, init) => {
          if (!valid()) throw new ConnectorInputError('宇彤云连接已取消。')
          return (this.options.request ?? fetch)(input, init)
        })
        const tools = await discoverYutongTools(authenticated, signal)
        signal.throwIfAborted()
        if (!valid()) throw new ConnectorInputError('宇彤云连接已取消。')
        const revision = randomUUID()
        await this.options.store.write(scope, { revision, connectedAt: Date.now(), credentials: parsed.data, tools })
        if (!valid()) { await this.options.store.write(scope, previous ?? null); throw new ConnectorInputError('宇彤云连接已取消。') }
        this.invalidate(scope); this.versions.set(key(scope), revision)
      })
    } catch (error) { throw error instanceof ConnectorInputError ? error : new ConnectorInputError(connectorStorageMessage(error, '宇彤云连接未完成，请检查网络和系统安全存储后重试。')) }
    finally { if (this.attempts.get(key(scope)) === controller) this.attempts.delete(key(scope)) }
  }
  async disconnect(scope: TaskOwnerScope): Promise<void> {
    this.attempts.get(key(scope))?.abort(); this.attempts.delete(key(scope)); this.invalidate(scope)
    await this.writes.run(key(scope), () => this.options.store.write(scope, null))
  }
  cancel(): void {
    this.epoch++
    for (const controller of this.attempts.values()) controller.abort()
    for (const controller of this.leases.values()) controller.abort()
    this.attempts.clear(); this.leases.clear(); this.versions.clear()
  }
  private async authorizedRecord(scope: TaskOwnerScope) {
    const epoch = this.epoch
    if (!this.current(scope)) return undefined
    const record = await this.read(scope)
    if (!record || epoch !== this.epoch || !this.current(scope) || this.attempts.has(key(scope))) return undefined
    const revision = this.versions.get(key(scope))
    return revision === undefined || revision === record.revision ? record : undefined
  }

  async localAuthorization(scope: TaskOwnerScope): Promise<LocalConnectorAuthorization | undefined> {
    const record = await this.authorizedRecord(scope)
    return record ? { revision: record.revision, remote: true } : undefined
  }

  async binding(scope: TaskOwnerScope, preparation?: AbortSignal): Promise<ConnectorBinding | undefined> {
    const epoch = this.epoch
    const record = await this.authorizedRecord(scope)
    if (!record || epoch !== this.epoch || !this.current(scope) || this.attempts.has(key(scope))) return undefined
    if (!this.versions.has(key(scope))) this.versions.set(key(scope), record.revision)
    if (this.versions.get(key(scope)) !== record.revision) return undefined
    let lease = this.leases.get(key(scope))
    if (!lease) { lease = new AbortController(); this.leases.set(key(scope), lease) }
    const signal = lease.signal
    const valid = (): boolean => !signal.aborted && epoch === this.epoch && this.current(scope) && this.versions.get(key(scope)) === record.revision && !this.attempts.has(key(scope))
    const request = yutongMcpFetch(record.credentials, signal, this.options.request ?? fetch)
    const fetchForBinding: typeof fetch = async (input, init) => {
      if (!valid()) throw new ConnectorInputError('宇彤云连接不可用，请重新连接。')
      const response = await request(input, init)
      if (!valid()) { await response.body?.cancel(); throw new ConnectorInputError('宇彤云连接不可用，请重新连接。') }
      if (response.status === 401) {
        this.invalidate(scope)
        await response.body?.cancel().catch(() => undefined)
        await this.writes.run(key(scope), async () => {
          if ((await this.read(scope))?.revision === record.revision) await this.options.store.write(scope, null)
        }).catch(() => undefined)
        throw yutongHttpFailure(401)
      }
      return response
    }
    // Versions created before discovery stored only the Key. They can still use the remote directory.
    const tools = record.tools ?? await discoverYutongTools(fetchForBinding, AbortSignal.any([signal, preparation ?? AbortSignal.timeout(60000)]))
    if (!valid()) return undefined
    const server = yutongServer(tools)
    return {
      revision: record.revision, servers: [server],
      // Scheduled read-only privileges are host-reviewed. The remote list controls availability.
      remoteReadOnlyTools: { yutong: tools.filter(name => name === 'queryDepartments') },
      remoteToolErrors: { yutong: yutongToolError },
      remotePlainHttpEndpoints: { yutong: server.transport.url },
      fetch: fetchForBinding,
    }
  }
}
