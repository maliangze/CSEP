import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import type { ConnectorId } from '../../src/shared/connectors'
import { scheduledConnectorCatalogSchema, type ScheduledConnectorCatalog, type ScheduledConnectorEntry, type ScheduledConnectorTool } from '../../src/shared/scheduled-tasks'
import type { TaskOwnerScope } from '../data/scope-path'
import { connectorCommandMinArgs, SCHEDULED_CONNECTOR_PREPARE_MS, ScheduledConnectorError, type ConnectorBinding, type ConnectorCatalogSnapshot, type ConnectorRegistryPort, type ConnectorRuntimePort } from '../domain/connectors'
import { waitWithSignal } from '../common/with-timeout'
import { mcpToolName, scheduledMcpServerName } from '../common/mcp-tool-name'

/** Providers load independently so an unavailable integration cannot disable another. */
export class ConnectorRegistry implements ConnectorRegistryPort {
  private readonly loaded = new Map<ConnectorId, Promise<ConnectorRuntimePort>>()
  private readonly active = new Set<ConnectorRuntimePort>()
  private readonly directories = new Map<string, { key: string; tools: ScheduledConnectorTool[] }>()
  private readonly fetching = new Map<string, Promise<ScheduledConnectorTool[]>>()
  private readonly warm = new Map<string, Promise<void>>()
  private lifetime = new AbortController()
  private generation = 0
  constructor(private readonly factories: Record<ConnectorId, () => Promise<ConnectorRuntimePort>>) {}
  provider(id: ConnectorId): Promise<ConnectorRuntimePort> {
    let pending = this.loaded.get(id)
    if (!pending) {
      const generation = this.generation
      pending = this.factories[id]().then(runtime => {
        if (generation !== this.generation) runtime.cancel()
        this.active.add(runtime)
        return runtime
      }).catch(error => { this.loaded.delete(id); throw error })
      this.loaded.set(id, pending)
    }
    return pending
  }
  async bindingFor(id: ConnectorId, scope: TaskOwnerScope): Promise<ConnectorBinding | undefined> {
    return (await this.provider(id)).binding(scope)
  }
  async bindings(scope: TaskOwnerScope): Promise<Partial<Record<ConnectorId, ConnectorBinding>>> {
    const results = await Promise.allSettled((Object.keys(this.factories) as ConnectorId[]).sort().map(async id => [id, await this.bindingFor(id, scope)] as const))
    return Object.fromEntries(results.flatMap(result => result.status === 'fulfilled' && result.value[1] ? [[result.value[0], result.value[1]]] : [])) as Partial<Record<ConnectorId, ConnectorBinding>>
  }
  private async localEntry(scope: TaskOwnerScope, id: ConnectorId, provider: ConnectorRuntimePort): Promise<ScheduledConnectorEntry | undefined> {
      const local = await provider.localAuthorization?.(scope)
      if (!local) return
      const tools: ScheduledConnectorTool[] = []
      for (const command of local.command ? [local.command] : []) {
        if (command.id !== id) throw new Error('Connector command owner does not match its binding.')
        for (const commandKind of ['reference', 'schema', 'execute'] as const) {
          const field = commandKind === 'execute' ? 'args' : 'path'
          tools.push({ connectorId: id, kind: 'command', name: `${id.replaceAll('-', '_')}_${commandKind}`,
            label: `${command.name}：${commandKind}`, description: command.instructions[commandKind], promptSnippet: command.instructions[commandKind],
            commandKind, parameters: { type: 'object', properties: { [field]: commandKind === 'execute'
              ? { type: 'array', minItems: connectorCommandMinArgs(id), maxItems: 128, items: { type: 'string', maxLength: 64000 } }
              : { type: 'string', maxLength: 256 } }, required: [field], additionalProperties: false } })
        }
      }
      const account = createHash('sha256').update(JSON.stringify([scope.enterpriseId, scope.memberId, id, local.account ?? local.revision])).digest('hex')
      const remoteToolNames = local.remoteTools?.flatMap(({ serverName, names }) =>
        names.map(name => mcpToolName(scheduledMcpServerName(id, serverName), name)))
      return { id, revision: local.revision, authorization: { account, remote: local.remote === true }, tools,
        ...(remoteToolNames ? { remoteToolNames } : {}) }
  }
  async scheduledCatalog(scope: TaskOwnerScope, _workspaceDir: string): Promise<ConnectorCatalogSnapshot> {
    const results = await Promise.allSettled((Object.keys(this.factories) as ConnectorId[]).sort().map(async id =>
      this.localEntry(scope, id, await this.provider(id))))
    const connectors = results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : [])
    const catalog = scheduledConnectorCatalogSchema.parse({ version: 1, connectors })
    const revision = connectors.length ? createHash('sha256').update(JSON.stringify(connectors.map(({ id, revision: value, authorization }) => [id, authorization?.account, value]))).digest('hex') : null
    return { revision, catalog }
  }
  private slot(scope: TaskOwnerScope, id: ConnectorId): string { return JSON.stringify([scope.enterpriseId, scope.memberId, id]) }
  private key(scope: TaskOwnerScope, entry: ScheduledConnectorEntry): string {
    return JSON.stringify([this.slot(scope, entry.id), entry.revision, entry.authorization?.account])
  }
  private cached(scope: TaskOwnerScope, entry: ScheduledConnectorEntry): ScheduledConnectorTool[] | undefined {
    const found = this.directories.get(this.slot(scope, entry.id))
    return entry.authorization?.remote && found?.key === this.key(scope, entry) ? found.tools : undefined
  }
  withCachedTools(scope: TaskOwnerScope, catalog: ScheduledConnectorCatalog): ScheduledConnectorCatalog {
    return { version: 1, connectors: catalog.connectors.filter(entry => entry.authorization).map(entry => ({ ...entry,
      tools: [...entry.tools.filter(tool => tool.kind === 'command'), ...structuredClone(this.cached(scope, entry) ?? [])] })) }
  }
  invalidateCatalog(id: ConnectorId, scope: TaskOwnerScope): void {
    const slot = this.slot(scope, id)
    this.directories.delete(slot)
    for (const key of this.fetching.keys()) {
      if ((JSON.parse(key) as string[])[0] === slot) this.fetching.delete(key)
    }
  }
  async scheduledBinding(scope: TaskOwnerScope, entry: ScheduledConnectorEntry, signal: AbortSignal): Promise<ConnectorBinding> {
    const lifetime = this.lifetime.signal
    const preparation = AbortSignal.any([signal, lifetime, AbortSignal.timeout(SCHEDULED_CONNECTOR_PREPARE_MS)])
    const assertNotCancelled = () => {
      if (lifetime.aborted) throw new ScheduledConnectorError('authorization-changed')
      if (signal.aborted) throw new ScheduledConnectorError(signal.reason?.name === 'TimeoutError' ? 'unavailable' : 'cancelled')
    }
    assertNotCancelled()
    try {
      const provider = await waitWithSignal(this.provider(entry.id), preparation)
      const assertCurrent = async (isBindingCurrent?: ConnectorBinding['isAuthorizationCurrent']) => {
        const current = await this.localEntry(scope, entry.id, provider)
        if (lifetime.aborted || isBindingCurrent?.() === false || !entry.authorization || current?.authorization?.account !== entry.authorization.account ||
          current?.authorization?.remote !== entry.authorization.remote || current?.revision !== entry.revision ||
          provider.authorizationInvalid?.(scope, entry.revision, entry.authorization.remote)) throw new ScheduledConnectorError('authorization-changed')
      }
      await waitWithSignal(assertCurrent(), preparation)
      const recovery = provider.pendingRecovery?.(scope, entry.authorization?.remote)
      if (recovery) await waitWithSignal(recovery.catch(() => undefined), preparation)
      await waitWithSignal(assertCurrent(), preparation)
      const binding = await waitWithSignal(provider.binding(scope, preparation), preparation)
      const assertBindingCurrent = () => assertCurrent(binding?.isAuthorizationCurrent)
      await waitWithSignal(assertBindingCurrent(), preparation)
      preparation.throwIfAborted()
      if (!binding) throw new ScheduledConnectorError('unavailable')
      if (binding.revision !== entry.revision) throw new ScheduledConnectorError('authorization-changed')
      return { ...binding, scheduled: { assertCurrent: assertBindingCurrent, directory: source => this.directory(scope, entry, binding, assertBindingCurrent, source) } }
    } catch (error) {
      assertNotCancelled()
      throw error instanceof ScheduledConnectorError ? error : new ScheduledConnectorError('unavailable')
    }
  }
  warmCatalog(id: ConnectorId, scope: TaskOwnerScope): void {
    const slot = this.slot(scope, id)
    if (this.warm.has(slot)) return
    const lifetime = this.lifetime.signal
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(SCHEDULED_CONNECTOR_PREPARE_MS)])
    const work = (async () => {
      const entry = await this.localEntry(scope, id, await this.provider(id))
      if (!entry?.authorization?.remote || this.cached(scope, entry) || signal.aborted) return
      const binding = await this.scheduledBinding(scope, entry, signal)
      await binding.scheduled!.directory(signal)
    })().catch(() => { /* Discovery can be retried by the next use. */ }).finally(() => {
      if (this.warm.get(slot) === work) this.warm.delete(slot)
    })
    this.warm.set(slot, work)
  }
  private async directory(scope: TaskOwnerScope, entry: ScheduledConnectorEntry, binding: ConnectorBinding,
    assertCurrent: () => Promise<void>, signal: AbortSignal): Promise<ScheduledConnectorTool[]> {
    signal.throwIfAborted()
    if (!entry.authorization?.remote) throw new ScheduledConnectorError('authorization-changed')
    await waitWithSignal(assertCurrent(), signal)
    signal.throwIfAborted()
    const cached = this.cached(scope, entry)
    if (cached) return cached
    const key = this.key(scope, entry)
    let pending = this.fetching.get(key)
    if (!pending) {
      const preparation = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(SCHEDULED_CONNECTOR_PREPARE_MS)])
      pending = (async () => {
        const { createMcpRuntime } = await import('../pi/sdk/pi-mcp-client')
        const toolNamespace = (serverName: string) => scheduledMcpServerName(entry.id, serverName)
        const sources = new Map<string, { serverName: string; originalToolName: string }>()
        binding.servers.forEach(server => server.enabledTools.forEach(originalToolName => {
          const name = mcpToolName(toolNamespace(server.name), originalToolName)
          if (sources.has(name)) throw new Error('Ambiguous connector MCP tool name.')
          sources.set(name, { serverName: server.name, originalToolName })
        }))
        const runtime = await createMcpRuntime(binding.servers, tmpdir(), new Map(binding.servers.map(server => [server.name, binding])),
          undefined, { signal: preparation, toolNamespace })
        try {
          const tools = runtime.tools.map((tool): ScheduledConnectorTool => {
            const source = sources.get(tool.name)
            if (!source) throw new Error('MCP tool source could not be verified.')
            return { connectorId: entry.id, kind: 'mcp', name: tool.name, label: tool.label, description: tool.description,
              promptSnippet: tool.promptSnippet, parameters: JSON.parse(JSON.stringify(tool.parameters)), ...source,
              readOnly: binding.remoteReadOnlyTools?.[source.serverName]?.includes(source.originalToolName) === true }
          })
          await assertCurrent()
          preparation.throwIfAborted()
          if (this.fetching.get(key) !== pending) throw new ScheduledConnectorError('authorization-changed')
          const parsed = scheduledConnectorCatalogSchema.parse({ version: 1, connectors: [{ ...entry, tools }] }).connectors[0]!.tools
          this.directories.set(this.slot(scope, entry.id), { key, tools: parsed })
          return parsed
        } finally { await runtime.dispose() }
      })().finally(() => { if (this.fetching.get(key) === pending) this.fetching.delete(key) })
      this.fetching.set(key, pending)
    }
    return waitWithSignal(pending, signal)
  }
  async binding(scope: TaskOwnerScope): Promise<ConnectorBinding | undefined> {
    const bindings = await this.bindings(scope)
    const connected = (Object.keys(bindings) as ConnectorId[]).sort().map(id => ({ id, binding: bindings[id]! }))
    if (!connected.length) return undefined
    const endpoints = new Map<string, ConnectorBinding>()
    for (const { binding } of connected) for (const server of binding.servers) {
      const endpoint = new URL(server.transport.url).href
      if (endpoints.has(endpoint)) throw new Error('Ambiguous connector endpoint.')
      endpoints.set(endpoint, binding)
    }
    return {
      revision: JSON.stringify(connected.map(({ id, binding }) => [id, binding.revision])),
      servers: connected.flatMap(({ binding }) => binding.servers),
      remoteReadOnlyTools: Object.fromEntries(connected.flatMap(({ binding }) => Object.entries(binding.remoteReadOnlyTools ?? {}))),
      remoteToolErrors: Object.fromEntries(connected.flatMap(({ binding }) => Object.entries(binding.remoteToolErrors ?? {}))),
      remotePlainHttpEndpoints: Object.fromEntries(connected.flatMap(({ binding }) => Object.entries(binding.remotePlainHttpEndpoints ?? {}))),
      remoteDeliveryReceipts: Object.fromEntries(connected.flatMap(({ binding }) => Object.entries(binding.remoteDeliveryReceipts ?? {}))),
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input)).href
        const binding = endpoints.get(url)
        if (!binding) throw new Error('Unknown connector endpoint.')
        return binding.fetch(input, init)
      },
      commands: connected.flatMap(({ binding }) => binding.commands ?? []),
    }
  }
  cancel(): void {
    this.generation++; this.lifetime.abort(); this.lifetime = new AbortController()
    this.directories.clear(); this.fetching.clear(); this.warm.clear()
    for (const runtime of this.active) runtime.cancel()
  }
}
