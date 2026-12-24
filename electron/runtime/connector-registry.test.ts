import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { ConnectorRegistry } from './connector-registry'
import type { ConnectorRuntimePort } from '../domain/connectors'
import { connectorIdSchema, type ConnectorId } from '../../src/shared/connectors'
import { attachConnectorTools } from '../pi/sdk/pi-connector-tools'
import { CadgenWorkspaceRuntime } from './cadgen-workspace'
import { DatabaseWorkspaceRuntime } from './database-workspace'
import { ConnectorInputError } from '../domain/connectors'

test('CAD connector replaces a legacy enablement only after checking the fixed upstream version', async () => {
  const scope = { enterpriseId: 'e', memberId: 'm' }
  const executable = process.execPath
  let record: unknown = { revision: '90ca85c4-419c-46f7-bb0d-2bcf9200ccda', connectedAt: 1 }
  const legacyRecord = record
  let phase: 'prepare' | 'probe' | 'ready' = 'prepare'
  let probes = 0
  const runtime = new CadgenWorkspaceRuntime({ read: async () => record, write: async (_scope, value) => { record = value } },
    () => scope, async () => executable, async (config, _directory, version) => {
      probes++
      assert.equal(version, '0.7.21')
      assert.equal(config.transport.type, 'stdio')
      assert.equal(config.transport.command, executable)
      assert.deepEqual(config.enabledTools, ['cad_show'])
      assert.deepEqual(config.transport.args?.slice(-4), ['--from', 'cadgen==0.7.21', 'cadgen', 'mcp'])
      if (phase === 'probe') throw new Error('Runtime unavailable')
    }, undefined, async command => {
      assert.equal(command, executable)
      if (phase === 'prepare') throw new ConnectorInputError('无法准备 CAD 环境')
    })
  assert.equal((await runtime.state(scope)).status, 'disconnected')
  assert.equal(await runtime.binding(scope), undefined)
  await assert.rejects(runtime.connect(scope), /无法准备 CAD 环境/)
  assert.equal(probes, 0)
  assert.equal(record, legacyRecord)
  phase = 'probe'
  await assert.rejects(runtime.connect(scope), /cadgen MCP 0.7.21 启动或校验失败/)
  assert.equal(record, legacyRecord)
  assert.equal(await runtime.binding(scope), undefined)
  phase = 'ready'
  await runtime.connect(scope)
  const binding = await runtime.binding(scope)
  assert.equal((await runtime.state(scope)).status, 'connected')
  assert.deepEqual(binding?.servers, [])
  assert.equal(binding?.commands?.[0]?.id, 'cad-toolbox')
  const factories = Object.fromEntries(connectorIdSchema.options.map(id => [id, async (): Promise<ConnectorRuntimePort> => {
    if (id === 'cad-toolbox') return runtime
    throw new Error('not installed')
  }])) as Record<ConnectorId, () => Promise<ConnectorRuntimePort>>
  const registry = new ConnectorRegistry(factories)
  const catalog = await registry.scheduledCatalog(scope, '.')
  assert.deepEqual(catalog.catalog.connectors.map(connector => connector.id), ['cad-toolbox'])
  assert.deepEqual(catalog.catalog.connectors[0]?.tools.map(tool => tool.name), ['cad_toolbox_reference', 'cad_toolbox_schema', 'cad_toolbox_execute'])
  await runtime.disconnect(scope)
  assert.equal(await runtime.binding(scope), undefined)
  assert.deepEqual((await registry.scheduledCatalog(scope, '.')).catalog.connectors, [])
})

test('registry dispatches independent providers and refreshes a deterministic aggregate revision', async () => {
  const connected = new Set<ConnectorId>(['dingtalk'])
  const cancelled: string[] = []
  const provider = (id: ConnectorId): ConnectorRuntimePort => ({ state: async () => ({ id, status: connected.has(id) ? 'connected' : 'disconnected' }), connect: async () => { connected.add(id) }, disconnect: async () => { connected.delete(id) }, cancel: () => { cancelled.push(id) }, binding: async () => connected.has(id) ? ({ revision: `${id}-1`, servers: [], fetch, commands: [{ id, name: id, instructions: { reference: '', schema: '', execute: '' }, reference: async () => '', schema: async () => ({ text: '', isError: false }), execute: async () => ({ text: '', isError: false }) }] }) : undefined })
  const registry = new ConnectorRegistry({ dingtalk: async () => provider('dingtalk'), feishu: async () => provider('feishu'), wecom: async () => provider('wecom'), douyin: async () => provider('douyin'), tmeet: async () => provider('tmeet'), qqmail: async () => provider('qqmail'), 'mail-assistant': async () => provider('mail-assistant'), kdocs: async () => provider('kdocs'), github: async () => provider('github'), yutong: async () => provider('yutong'), wangdiantong: async () => provider('wangdiantong'), 'cad-toolbox': async () => provider('cad-toolbox'), database: async () => provider('database') })
  const owner = { enterpriseId: 'e', memberId: 'm' }
  const before = await registry.binding(owner)
  await (await registry.provider('feishu')).connect(owner)
  const both = await registry.binding(owner)
  assert.deepEqual(both?.commands?.map(command => command.id), ['dingtalk', 'feishu'])
  assert.notEqual(both?.revision, before?.revision)
  assert.equal((await registry.binding(owner))?.revision, both?.revision)
  await (await registry.provider('dingtalk')).disconnect(owner)
  assert.deepEqual((await registry.binding(owner))?.commands?.map(command => command.id), ['feishu'])
  await (await registry.provider('wecom')).connect(owner)
  assert.deepEqual((await registry.binding(owner))?.commands?.map(command => command.id), ['feishu', 'wecom'])
  await (await registry.provider('qqmail')).connect(owner)
  assert.deepEqual((await registry.binding(owner))?.commands?.map(command => command.id), ['feishu', 'qqmail', 'wecom'])
  await (await registry.provider('kdocs')).connect(owner)
  assert.deepEqual((await registry.binding(owner))?.commands?.map(command => command.id), ['feishu', 'kdocs', 'qqmail', 'wecom'])
  await (await registry.provider('github')).connect(owner)
  assert.deepEqual((await registry.binding(owner))?.commands?.map(command => command.id), ['feishu', 'github', 'kdocs', 'qqmail', 'wecom'])
  await (await registry.provider('mail-assistant')).connect(owner)
  assert.deepEqual((await registry.binding(owner))?.commands?.map(command => command.id), ['feishu', 'github', 'kdocs', 'mail-assistant', 'qqmail', 'wecom'])
  await (await registry.provider('mail-assistant')).disconnect(owner)
  assert.equal((await (await registry.provider('qqmail')).state(owner)).status, 'connected')
  await (await registry.provider('douyin')).connect(owner)
  assert.deepEqual((await registry.binding(owner))?.commands?.map(command => command.id), ['douyin', 'feishu', 'github', 'kdocs', 'qqmail', 'wecom'])
  registry.cancel(); assert.deepEqual(cancelled.sort(), ['cad-toolbox', 'database', 'dingtalk', 'douyin', 'feishu', 'github', 'kdocs', 'mail-assistant', 'qqmail', 'tmeet', 'wangdiantong', 'wecom', 'yutong'])
})

test('an unavailable provider does not hide another provider binding and can retry loading', async () => {
  let loads = 0
  const runtime: ConnectorRuntimePort = { state: async () => ({ id: 'dingtalk', status: 'connected' }), connect: async () => {}, disconnect: async () => {}, cancel: () => {}, binding: async () => ({ revision: 'legacy', servers: [], fetch }) }
  const registry = new ConnectorRegistry({ dingtalk: async () => runtime, feishu: async () => { loads++; throw new Error('missing runtime') }, wecom: async () => { throw new Error('missing WeCom runtime') }, douyin: async () => { throw new Error('missing Douyin runtime') }, tmeet: async () => { throw new Error('missing Tencent Meeting runtime') }, qqmail: async () => { throw new Error('missing QQ Mail runtime') }, 'mail-assistant': async () => runtime, kdocs: async () => { throw new Error('missing Kdocs runtime') }, yutong: async () => runtime, wangdiantong: async () => runtime, github: async () => { throw new Error('missing GitHub runtime') }, 'cad-toolbox': async () => { throw new Error('missing CAD runtime') }, database: async () => runtime })
  const scope = { enterpriseId: 'e', memberId: 'm' }
  assert.ok(await registry.binding(scope)); assert.ok(await registry.binding(scope)); assert.equal(loads, 2)
})

test('aggregate MCP fetch routes credentials only to the provider owning that endpoint', async () => {
  const routed: string[] = []
  const provider = (id: ConnectorId): ConnectorRuntimePort => ({ state: async () => ({ id, status: 'connected' }), connect: async () => {}, disconnect: async () => {}, cancel: () => {},
    binding: async () => ({ revision: id, servers: [{ name: id, transport: { type: 'streamable-http', url: `https://${id}.example/mcp` }, enabledTools: [] }], fetch: async () => { routed.push(id); return new Response('ok') } }),
  })
  const registry = new ConnectorRegistry({ dingtalk: async () => provider('dingtalk'), feishu: async () => provider('feishu'), wecom: async () => provider('wecom'), douyin: async () => provider('douyin'), tmeet: async () => provider('tmeet'), qqmail: async () => provider('qqmail'), 'mail-assistant': async () => provider('mail-assistant'), kdocs: async () => provider('kdocs'), github: async () => provider('github'), yutong: async () => provider('yutong'), wangdiantong: async () => provider('wangdiantong'), 'cad-toolbox': async () => provider('cad-toolbox'), database: async () => provider('database') })
  const binding = await registry.binding({ enterpriseId: 'e', memberId: 'm' })
  assert.ok(binding)
  await binding.fetch('https://feishu.example/mcp')
  await binding.fetch(new Request('https://dingtalk.example/mcp'))
  await binding.fetch('https://github.example/mcp')
  await assert.rejects(binding.fetch('https://foreign.example/mcp'))
  assert.deepEqual(routed, ['feishu', 'dingtalk', 'github'])
})

test('scheduled connector catalog snapshots per-provider revisions and command contracts', async () => {
  const connected = new Set<ConnectorId>(['dingtalk'])
  const provider = (id: ConnectorId): ConnectorRuntimePort => ({
    state: async () => ({ id, status: connected.has(id) ? 'connected' : 'disconnected' }),
    connect: async () => { connected.add(id) }, disconnect: async () => { connected.delete(id) }, cancel() {},
    localAuthorization: async () => connected.has(id) ? ({ revision: `${id}-revision`, account: `${id}-account`, command: { id, name: id,
      instructions: { reference: 'ref', schema: 'schema', execute: 'exec' } } }) : undefined,
    binding: async () => connected.has(id) ? ({ revision: `${id}-revision`, servers: [], fetch, commands: [{ id, name: id,
      instructions: { reference: 'ref', schema: 'schema', execute: 'exec' }, reference: async () => '',
      schema: async () => ({ text: '', isError: false }), execute: async () => ({ text: '', isError: false }) }] }) : undefined,
  })
  const registry = new ConnectorRegistry({ dingtalk: async () => provider('dingtalk'), feishu: async () => provider('feishu'),
    wecom: async () => provider('wecom'), douyin: async () => provider('douyin'), tmeet: async () => provider('tmeet'),
    qqmail: async () => provider('qqmail'), 'mail-assistant': async () => provider('mail-assistant'), kdocs: async () => provider('kdocs'),
    github: async () => provider('github'), yutong: async () => provider('yutong'), wangdiantong: async () => provider('wangdiantong'), 'cad-toolbox': async () => provider('cad-toolbox'), database: async () => provider('database') })
  const scope = { enterpriseId: 'e', memberId: 'm' }
  const first = await registry.scheduledCatalog(scope, '.')
  assert.equal(first.revision?.length, 64)
  assert.deepEqual(first.catalog.connectors.map(connector => connector.id), ['dingtalk'])
  assert.deepEqual(first.catalog.connectors[0]?.tools.map(tool => tool.name), ['dingtalk_reference', 'dingtalk_schema', 'dingtalk_execute'])
  await (await registry.provider('feishu')).connect(scope)
  const second = await registry.scheduledCatalog(scope, '.')
  assert.equal(second.catalog.connectors.find(connector => connector.id === 'dingtalk')?.revision, 'dingtalk-revision')
  assert.deepEqual(second.catalog.connectors.map(connector => connector.id), ['dingtalk', 'feishu'])
})

test('scheduled catalog accepts every connector and binds the saved database authorization', async () => {
  const owner = { enterpriseId: 'e', memberId: 'm' }
  const revision = '90ca85c4-419c-46f7-bb0d-2bcf9200ccda'
  let record: unknown = { revision, connectedAt: 1, credentials: {
    type: 'postgres', host: 'db.example', port: 5432, database: 'inventory', user: 'test', password: 'fixture', readOnly: false,
  } }
  const database = new DatabaseWorkspaceRuntime({ read: async () => record, write: async (_scope, value) => { record = value } },
    { run: async () => assert.fail('Catalog or rejected write started the database process') }, () => owner, process.execPath)
  const provider = (id: ConnectorId): ConnectorRuntimePort => ({
    state: async () => ({ id, status: 'connected' }),
    connect: async () => {}, disconnect: async () => {}, cancel() {},
    localAuthorization: async () => ({ revision: `${id}-revision` }),
    binding: async () => undefined,
  })
  const ids = connectorIdSchema.options
  const registry = new ConnectorRegistry(Object.fromEntries(ids.map(id => [id, async () => id === 'database' ? database : provider(id)])) as Record<ConnectorId, () => Promise<ConnectorRuntimePort>>)
  const snapshot = await registry.scheduledCatalog(owner, '.')
  assert.deepEqual(snapshot.catalog.connectors.map(entry => entry.id), [...ids].sort())
  const entry = snapshot.catalog.connectors.find(item => item.id === 'database')!
  assert.equal(entry.revision, revision)
  assert.equal(entry.authorization?.remote, false)
  assert.deepEqual(entry.tools.map(tool => tool.name), ['database_reference', 'database_schema', 'database_execute'])
  assert.match(entry.tools.find(tool => tool.commandKind === 'execute')!.description, /只读访问/)
  assert.equal(await database.localAuthorization({ ...owner, memberId: 'other' }), undefined)

  const signal = new AbortController().signal
  const binding = await registry.scheduledBinding(owner, entry, signal)
  const command = binding.commands![0]!
  assert.equal(command.evaluateCommand?.(['query', 'SELECT 1'])?.kind, 'read')
  await assert.rejects(command.execute(['execute', 'DELETE FROM ledger'], '.', signal, true), /只读/)
  await database.disconnect(owner)
  await assert.rejects(binding.scheduled!.assertCurrent(), /授权.*变化/)
  const after = await registry.scheduledCatalog(owner, '.')
  assert.equal(after.catalog.connectors.some(item => item.id === 'database'), false)
})

test('scheduled snapshot reads local authorization only and cached directories are connector-scoped', async () => {
  let bindings = 0
  let connects = 0
  const scope = { enterpriseId: 'e', memberId: 'm' }
  const provider = (id: ConnectorId): ConnectorRuntimePort => ({
    state: async () => ({ id, status: 'disconnected' }), connect: async () => { connects++ }, disconnect: async () => {}, cancel() {},
    localAuthorization: async () => id === 'github' ? { revision: 'v1', account: 'acct', remote: true } : undefined,
    binding: async () => { bindings++; return undefined },
  })
  const ids: ConnectorId[] = ['dingtalk', 'feishu', 'wecom', 'douyin', 'tmeet', 'qqmail', 'mail-assistant', 'kdocs', 'github']
  const registry = new ConnectorRegistry(Object.fromEntries(ids.map(id => [id, async () => provider(id)])) as Record<ConnectorId, () => Promise<ConnectorRuntimePort>>)
  const snapshot = await registry.scheduledCatalog(scope, '.')
  assert.deepEqual(snapshot.catalog.connectors.map(entry => entry.id), ['github'])
  assert.equal(bindings, 0)
  assert.equal(connects, 0)
  const entry = snapshot.catalog.connectors[0]!
  assert.deepEqual(registry.withCachedTools(scope, snapshot.catalog).connectors[0]?.tools, [])
  assert.equal(registry.withCachedTools({ ...scope, memberId: 'other' }, snapshot.catalog).connectors[0]?.tools.length, 0)
  await assert.rejects(registry.scheduledBinding(scope, entry, AbortSignal.timeout(10)), error => (error as Error).message.includes('暂时不可用'))
})

test('scheduled binding waits only for the target connector recovery and is cancellable', async () => {
  let finishRecovery!: () => void
  const recovery = new Promise<void>(resolve => { finishRecovery = resolve })
  let bindings = 0
  let otherChecks = 0
  const owner = { enterpriseId: 'e', memberId: 'm' }
  const runtime = (id: ConnectorId): ConnectorRuntimePort => ({
    state: async () => ({ id, status: 'connected' }), connect: async () => {}, disconnect: async () => {}, cancel() {},
    localAuthorization: async () => ({ revision: 'v1', account: `${id}-account` }),
    pendingRecovery: id === 'github' ? () => recovery : () => { otherChecks++; return undefined },
    binding: async () => { bindings++; return { revision: 'v1', servers: [], fetch } },
  })
  const ids: ConnectorId[] = ['dingtalk', 'feishu', 'wecom', 'douyin', 'tmeet', 'qqmail', 'mail-assistant', 'kdocs', 'github']
  const registry = new ConnectorRegistry(Object.fromEntries(ids.map(id => [id, async () => runtime(id)])) as Record<ConnectorId, () => Promise<ConnectorRuntimePort>>)
  const entry = (await registry.scheduledCatalog(owner, '.')).catalog.connectors.find(item => item.id === 'github')!
  const controller = new AbortController()
  const waiting = registry.scheduledBinding(owner, entry, controller.signal)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(bindings, 0)
  assert.equal(otherChecks, 0)
  finishRecovery()
  const binding = await waiting
  assert.equal(bindings, 1)
  assert.ok(binding.scheduled)
  await binding.scheduled.assertCurrent()

  let finishBlocked!: () => void
  const blockedRecovery = new Promise<void>(resolve => { finishBlocked = resolve })
  const cancelRuntime = runtime('dingtalk')
  cancelRuntime.pendingRecovery = () => blockedRecovery
  const cancelRegistry = new ConnectorRegistry(Object.fromEntries(ids.map(id => [id, async () => id === 'dingtalk' ? cancelRuntime : runtime(id)])) as Record<ConnectorId, () => Promise<ConnectorRuntimePort>>)
  const cancelEntry = (await cancelRegistry.scheduledCatalog(owner, '.')).catalog.connectors.find(item => item.id === 'dingtalk')!
  const cancelled = new AbortController()
  const attempt = cancelRegistry.scheduledBinding(owner, cancelEntry, cancelled.signal)
  cancelled.abort()
  await assert.rejects(attempt, error => error instanceof Error && error.message.includes('已停止'))
  finishBlocked()
})

test('remote MCP catalog cache fills on demand and then hits without another tools/list', async () => {
  let listCalls = 0
  let businessCalls = 0
  const server = createServer(async (request, response) => {
    if (request.method === 'DELETE') { response.writeHead(200).end(); return }
    if (request.method !== 'POST') { response.writeHead(405).end(); return }
    let body = ''
    for await (const chunk of request) body += String(chunk)
    const rpc = JSON.parse(body) as { id?: number; method: string }
    if (rpc.id === undefined) { response.writeHead(202).end(); return }
    const result = rpc.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }
      : rpc.method === 'tools/list' ? (listCalls++, { tools: [{ name: 'search', inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } }] })
        : (businessCalls++, { content: [{ type: 'text', text: 'ok' }] })
    response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'cache-test' })
    response.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const owner = { enterpriseId: 'e', memberId: 'm' }
  const provider: ConnectorRuntimePort = {
    state: async () => ({ id: 'github', status: 'connected' }), connect: async () => {}, disconnect: async () => {}, cancel() {},
    localAuthorization: async () => ({ revision: 'v1', account: 'account', remote: true }),
    binding: async () => ({ revision: 'v1', servers: [{ name: 'github', transport: { type: 'streamable-http', url: `http://127.0.0.1:${address.port}/mcp` }, enabledTools: ['search'] }], fetch }),
  }
  const unrelated = async () => ({ ...provider, localAuthorization: async () => undefined })
  const registry = new ConnectorRegistry({ dingtalk: unrelated, feishu: unrelated, wecom: unrelated, douyin: unrelated, tmeet: unrelated,
    qqmail: unrelated, 'mail-assistant': unrelated, kdocs: unrelated, github: async () => provider, yutong: unrelated, wangdiantong: unrelated, 'cad-toolbox': unrelated, database: unrelated })
  try {
    const initial = (await registry.scheduledCatalog(owner, '.')).catalog
    assert.equal(registry.withCachedTools(owner, initial).connectors[0]?.tools.length, 0)
    const entry = initial.connectors[0]!
    const runtime = attachConnectorTools({ tools: [], permissions: new Map(), dispose: async () => {} }, undefined, '.', {
      issue: async () => undefined, submit: async (_tool, _identity, _signal, invoke) => invoke(),
    }, undefined, initial, (id, signal) => {
      assert.equal(id, 'github')
      return registry.scheduledBinding(owner, entry, signal!)
    })
    try {
      assert.equal(listCalls, 0, 'creating the tool runtime does not load the remote directory')
      const discover = runtime.tools.find(tool => tool.name === 'github_discover')!
      const call = runtime.tools.find(tool => tool.name === 'github_call')!
      const listed = await discover.execute('discover', {}, undefined)
      assert.equal(listed.details.isError, false)
      const [{ tool }] = JSON.parse(listed.content[0]!.text) as Array<{ tool: string }>
      assert.equal((await call.execute('unauthorized', { tool: 'delete_repo', args: {} }, undefined)).details.notExecuted, true)
      assert.equal((await call.execute('invalid', { tool, args: {} }, undefined)).details.notExecuted, true)
      assert.equal(businessCalls, 0)
      assert.equal((await call.execute('allowed', { tool, args: { q: 'example' } }, undefined)).content[0]?.text, 'ok')
      assert.equal(businessCalls, 1)
      assert.equal(listCalls, 1)
    } finally { await runtime.dispose() }
    const binding = await registry.scheduledBinding(owner, entry, AbortSignal.timeout(5000))
    const directory = await binding.scheduled!.directory(AbortSignal.timeout(5000))
    assert.equal(directory[0]?.originalToolName, 'search')
    assert.equal(listCalls, 1)
    const warmed = registry.withCachedTools(owner, initial)
    assert.equal(warmed.connectors[0]?.tools[0]?.name, directory[0]?.name)
    const again = await registry.scheduledBinding(owner, entry, AbortSignal.timeout(5000))
    assert.deepEqual(await again.scheduled!.directory(AbortSignal.timeout(5000)), directory)
    assert.equal(listCalls, 1, 'a matching connector cache avoids a second tools/list request')
    const otherAccount = { ...owner, memberId: 'other' }
    assert.equal(registry.withCachedTools(otherAccount, initial).connectors[0]?.tools.length, 0)
  } finally {
    registry.cancel(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('scheduled binding rejects account, revision, and revoked authorization changes', async () => {
  let account = 'first-account'
  let revision = 'v1'
  let revoked = false
  let binds = 0
  const owner = { enterpriseId: 'e', memberId: 'm' }
  const provider: ConnectorRuntimePort = {
    state: async () => ({ id: 'feishu', status: 'connected' }), connect: async () => {}, disconnect: async () => {}, cancel() {},
    localAuthorization: async () => ({ revision, account }),
    authorizationInvalid: () => revoked,
    binding: async () => { binds++; return { revision, servers: [], fetch } },
  }
  const ids: ConnectorId[] = ['dingtalk', 'feishu', 'wecom', 'douyin', 'tmeet', 'qqmail', 'mail-assistant', 'kdocs', 'github']
  const registry = new ConnectorRegistry(Object.fromEntries(ids.map(id => [id, async () => provider])) as Record<ConnectorId, () => Promise<ConnectorRuntimePort>>)
  const snapshot = async () => (await registry.scheduledCatalog(owner, '.')).catalog.connectors.find(item => item.id === 'feishu')!
  const first = await snapshot()
  account = 'second-account'
  await assert.rejects(registry.scheduledBinding(owner, first, AbortSignal.timeout(1000)), /账号|授权|配置版本/)
  account = 'first-account'; revision = 'v2'
  await assert.rejects(registry.scheduledBinding(owner, first, AbortSignal.timeout(1000)), /账号|授权|配置版本/)
  revision = 'v1'; revoked = true
  await assert.rejects(registry.scheduledBinding(owner, first, AbortSignal.timeout(1000)), /账号|授权|配置版本/)
  assert.equal(binds, 0)
})
