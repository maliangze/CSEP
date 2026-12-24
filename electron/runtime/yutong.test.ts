import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateToolArguments } from '@earendil-works/pi-ai'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { connectorIdSchema, type ConnectorId, yutongCredentialsSchema } from '../../src/shared/connectors'
import { ConnectorStore } from '../data/connector-store'
import { ScopePath, type TaskOwnerScope } from '../data/scope-path'
import { createMcpRuntime } from '../pi/sdk/pi-mcp-client'
import { parseMcpServers } from '../pi/sdk/pi-mcp-config'
import { ConnectorService } from '../service/connector-service'
import { ConnectorRegistry } from './connector-registry'
import type { ConnectorRuntimePort } from '../domain/connectors'
import { YUTONG_ENDPOINT, yutongMcpFetch } from './yutong-api'
import { YutongWorkspaceRuntime } from './yutong-workspace'

const owner = { enterpriseId: 'e', memberId: 'm' }
const credentials = { apiKey: 'ytos_fixture_only' }
const data = { success: true, count: 1, departments: [{ department_id: 1, department_name: '缝制', parent_id: null, head: 9 }] }
const text = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
const departments: Tool = { name: 'queryDepartments', description: '远端的部门查询说明',
  inputSchema: { type: 'object', properties: { keyword: { type: 'string' } }, additionalProperties: false },
  annotations: { readOnlyHint: true } }

function fixture() {
  const state = { scope: owner as TaskOwnerScope | null, status: 0, pages: [[departments]] as Tool[][],
    server: 'yutong-open', result: text(data) as unknown, sse: false, expectedKey: credentials.apiKey }
  const calls: { method?: string; params?: unknown; id?: number; result?: unknown }[] = []
  let stored: unknown
  const store = { read: async () => stored, write: async (_: TaskOwnerScope, value: unknown) => { stored = value } }
  const request: typeof fetch = async (input, init) => {
    assert.equal(String(input), YUTONG_ENDPOINT)
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('X-API-Key'), state.expectedKey)
    assert.equal(headers.has('Cookie') || headers.has('Authorization'), false)
    assert.equal(init?.redirect, 'error'); assert.equal(init?.credentials, 'omit')
    if (state.status) return new Response(credentials.apiKey, { status: state.status, headers: { 'Retry-After': '17' } })
    if (init?.method !== 'POST') return new Response(null, { status: 405 })
    const rpc = JSON.parse(String(init.body))
    calls.push(rpc)
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id: rpc.id, result })
    if (rpc.method === 'initialize') return Response.json(reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: state.server, version: '0.2.0' } }))
    if (rpc.method === 'tools/list') {
      const page = Number(rpc.params?.cursor ?? 0)
      return Response.json(reply({ tools: state.pages[page] ?? [],
        ...(page + 1 < state.pages.length ? { nextCursor: String(page + 1) } : {}) }))
    }
    if (rpc.method === 'tools/call') {
      if (!state.sse) return Response.json(reply(state.result))
      const ping = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' })
      return new Response(`data: ${ping}\n\ndata: ${JSON.stringify(reply(state.result))}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
    }
    return new Response(null, { status: 202 })
  }
  const currentScope = () => state.scope
  const runtime = new YutongWorkspaceRuntime({ currentScope, store, request })
  const other = async () => { throw new Error('not installed') }
  const factories = {} as Record<ConnectorId, () => Promise<ConnectorRuntimePort>>
  for (const id of connectorIdSchema.options) factories[id] = id === 'yutong' ? async () => runtime : other
  const registry = new ConnectorRegistry(factories)
  const service = new ConnectorService({ currentScope }, async () => registry)
  return { state, request, runtime, registry, service, calls, store }
}

test('Yutong uses scoped interactive approval and appears in the scheduled authorization catalog', async t => {
  const f = fixture()
  let warmed = false
  f.registry.warmCatalog = () => { warmed = true }
  await assert.rejects(f.service.connect('yutong'))
  await f.service.connectYutong(credentials)
  assert.equal(warmed, false)
  const catalog = await f.registry.scheduledCatalog(owner, '.')
  assert.deepEqual(catalog.catalog.connectors.map(connector => connector.id), ['yutong'])
  assert.equal(catalog.catalog.connectors[0]?.revision, (await f.runtime.localAuthorization(owner))?.revision)
  assert.deepEqual(f.calls.map(call => call.method), ['initialize', 'notifications/initialized', 'tools/list'])
  const binding = await f.registry.binding(owner)
  assert.ok(binding)
  assert.doesNotMatch(JSON.stringify([binding, await f.runtime.state(owner)]), /ytos_|apiKey/)
  const bridge = await createMcpRuntime(binding.servers, '.', new Map([['yutong', binding]]))
  t.after(() => bridge.dispose())
  assert.deepEqual(bridge.tools.map(tool => tool.name), ['mcp__yutong__queryDepartments'])
  const tool = bridge.tools[0]!
  assert.equal(bridge.permissions.get(tool.name), 'confirm-each')
  assert.equal(tool.description, departments.description)
  assert.throws(() => validateToolArguments(tool, { type: 'toolCall', id: 'bad', name: tool.name, arguments: { tenant_id: 3 } }), /Validation failed/)
  f.state.sse = true
  const nested = { success: true, data: { count: data.count, departments: data.departments } }
  f.state.result = text(nested)
  const all = await tool.execute('all', {}, undefined)
  assert.equal(all.details.isError, false)
  assert.deepEqual(JSON.parse(all.content[0]!.text), nested)
  f.state.result = { content: [], structuredContent: { ...data, extra: credentials.apiKey } }
  const filtered = await tool.execute('filter', { keyword: '缝制' }, undefined)
  assert.deepEqual(JSON.parse(filtered.content[0]!.text), { ...data, extra: '[redacted]' })
  // SDK handles the server's ping independently of the tools/call response.
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(f.calls.some(call => call.id === 99 && call.result))
  assert.deepEqual(f.calls.filter(call => call.method === 'tools/call').map(call => call.params), [
    { name: 'queryDepartments', arguments: {} }, { name: 'queryDepartments', arguments: { keyword: '缝制' } },
  ])
  f.state.sse = false
  for (const [code, message] of [['TENANT_REQUIRED', /租户/], ['FORBIDDEN', /所需权限/], ['QUERY_DEPARTMENTS_FAILED', /工具执行失败/]] as const) {
    f.state.result = text({ success: false, code, message: credentials.apiKey })
    const result = await tool.execute('failure', {}, undefined)
    assert.equal(result.details.isError, true)
    assert.match(result.content[0]!.text, message)
    assert.doesNotMatch(JSON.stringify(result), /ytos_/)
  }
})

test('Yutong reauthorization replaces the scoped directory and uses remote schemas and arguments', async t => {
  const f = fixture()
  const retired: Tool = { name: 'retiredTool', inputSchema: { type: 'object' } }
  f.state.pages = [[departments, retired]]
  await f.runtime.connect(owner, credentials)
  const original = (await f.registry.binding(owner))!
  assert.deepEqual(original.servers[0]?.enabledTools, ['queryDepartments', 'retiredTool'])

  const employees: Tool = { name: 'findEmployees', description: '远端的员工查询说明',
    inputSchema: { type: 'object', properties: { department: { type: 'integer' } }, required: ['department'] },
    annotations: { readOnlyHint: true } }
  const updatedDepartments: Tool = { ...departments,
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } }
  f.state.pages = [[employees], [updatedDepartments]]
  const replacement = { apiKey: 'ytos_replacement_fixture' }
  f.state.expectedKey = replacement.apiKey
  await f.service.connectYutong(replacement)
  assert.ok(f.calls.some(call => call.method === 'tools/list' && (call.params as { cursor?: string })?.cursor === '1'))
  await assert.rejects(original.fetch(YUTONG_ENDPOINT))

  const binding = (await f.registry.binding(owner))!
  assert.notEqual(binding.revision, original.revision)
  assert.deepEqual(binding.servers[0]?.enabledTools, ['findEmployees', 'queryDepartments'])
  const bridge = await createMcpRuntime(binding.servers, '.', new Map([['yutong', binding]]))
  t.after(() => bridge.dispose())
  assert.deepEqual(bridge.tools.map(tool => tool.name), ['mcp__yutong__findEmployees', 'mcp__yutong__queryDepartments'])
  assert.deepEqual([...bridge.permissions.values()], ['confirm-each', 'confirm-each'])
  const [employeeTool, departmentTool] = bridge.tools
  assert.ok(employeeTool && departmentTool)
  const input = { department: 7 }
  assert.equal(employeeTool.description, employees.description)
  assert.deepEqual(validateToolArguments(employeeTool, { type: 'toolCall', id: 'employee', name: employeeTool.name, arguments: input }), input)
  assert.throws(() => validateToolArguments(departmentTool, { type: 'toolCall', id: 'outdated', name: departmentTool.name, arguments: { keyword: '缝制' } }), /Validation failed/)
  f.state.result = { content: [], structuredContent: { employees: ['test employee'] } }
  const result = await employeeTool.execute('employee', input, undefined)
  assert.equal(result.details.isError, false)
  assert.deepEqual(JSON.parse(result.content[0]!.text), { employees: ['test employee'] })
  assert.deepEqual(f.calls.filter(call => call.method === 'tools/call').at(-1)?.params, { name: 'findEmployees', arguments: input })

  f.state.pages = [[employees], [employees]]
  await assert.rejects(f.service.connectYutong(replacement), /工具列表无效/)
  assert.equal((await f.registry.binding(owner))?.revision, binding.revision)
  assert.deepEqual((await f.registry.binding(owner))?.servers[0]?.enabledTools, ['findEmployees', 'queryDepartments'])

  f.state.pages = [[]]
  await f.runtime.connect(owner, replacement)
  assert.deepEqual((await f.runtime.binding(owner))?.servers[0]?.enabledTools, [])
})

test('Yutong discovers tools for a legacy authorization without a stored directory', async () => {
  const f = fixture()
  const revision = randomUUID()
  await f.store.write(owner, { revision, connectedAt: Date.now(), credentials })
  f.state.pages = [[{ name: 'availableForLegacyKey', inputSchema: { type: 'object' } }]]
  const binding = await f.runtime.binding(owner)
  assert.equal(binding?.revision, revision)
  assert.deepEqual(binding?.servers[0]?.enabledTools, ['availableForLegacyKey'])
})

test('Yutong only permits its exact public HTTP endpoint through the built-in connector binding', async () => {
  assert.equal(YUTONG_ENDPOINT, 'http://dev.yuutong.cloud/ai/mcp/open')
  const f = fixture()
  await f.runtime.connect(owner, credentials)
  const binding = (await f.registry.binding(owner))!
  const server = binding.servers[0]!
  const requests = f.calls.length
  assert.throws(() => parseMcpServers([server]), /Invalid MCP configuration/)
  await assert.rejects(createMcpRuntime([server], '.'), /Invalid MCP configuration/)
  await assert.rejects(createMcpRuntime([server], '.', new Map([['yutong', binding.fetch]])), /Invalid MCP configuration/)
  const trusted = new Map([['yutong', binding]])
  for (const denied of [
    { ...server, name: 'other' },
    { ...server, autoApproveTools: ['queryDepartments'] },
    ...['http://other.invalid/ai/mcp/open', `${YUTONG_ENDPOINT}/`, `${YUTONG_ENDPOINT}?x`, `${YUTONG_ENDPOINT}#x`]
      .map(url => ({ ...server, transport: { ...server.transport, url } })),
  ]) await assert.rejects(createMcpRuntime([denied], '.', trusted), /Invalid MCP configuration/)
  assert.equal(f.calls.length, requests)
})

test('Yutong rejects credential overrides, other destinations, incomplete discovery and HTTP failures before saving', async () => {
  const f = fixture()
  for (const value of [{ ...credentials, url: YUTONG_ENDPOINT }, { apiKey: 'bad' }, { apiKey: credentials.apiKey + '\r\nHeader: x' }]) {
    assert.equal(yutongCredentialsSchema.safeParse(value).success, false)
  }
  const authenticated = yutongMcpFetch(credentials, new AbortController().signal, f.request)
  for (const url of ['https://dev.yuutong.cloud/ai/mcp/open', YUTONG_ENDPOINT.replace('/open', ''), 'https://other.invalid/', `${YUTONG_ENDPOINT}?x`]) {
    await assert.rejects(authenticated(url), /地址无效/)
  }
  await authenticated(YUTONG_ENDPOINT, { headers: { Authorization: 'other', Cookie: 'other' } })
  f.state.server = 'unexpected'
  await assert.rejects(f.runtime.connect(owner, credentials))
  f.state.server = 'yutong-open'; f.state.pages = [[departments, departments]]
  await assert.rejects(f.runtime.connect(owner, credentials), /工具列表无效/)
  f.state.pages = [[departments]]
  for (const [status, message] of [[401, /吊销/], [429, /17 秒/], [302, /服务暂时不可用/]] as const) {
    f.state.status = status
    await assert.rejects(f.runtime.connect(owner, credentials), message)
  }
  assert.equal(await f.store.read(), undefined)
})

test('Yutong invalidates stale leases on replacement, sign-out, disconnect and 401, but not 429', async () => {
  const f = fixture()
  await f.runtime.connect(owner, credentials)
  const old = (await f.runtime.binding(owner))!
  await f.runtime.connect(owner, credentials)
  await assert.rejects(old.fetch(YUTONG_ENDPOINT))
  const current = (await f.runtime.binding(owner))!
  f.state.scope = { ...owner, memberId: 'other' }
  await assert.rejects(current.fetch(YUTONG_ENDPOINT))
  f.runtime.cancel(); f.state.scope = owner
  await assert.rejects(current.fetch(YUTONG_ENDPOINT))
  const active = (await f.runtime.binding(owner))!
  f.state.status = 429
  await assert.rejects(active.fetch(YUTONG_ENDPOINT), /17 秒/)
  assert.equal((await f.runtime.state(owner)).status, 'connected')
  f.state.status = 401
  await assert.rejects(active.fetch(YUTONG_ENDPOINT), /吊销/)
  assert.equal(await f.runtime.binding(owner), undefined)
  f.state.status = 0
  await f.runtime.connect(owner, credentials)
  const last = (await f.runtime.binding(owner))!
  await f.runtime.disconnect(owner)
  await assert.rejects(last.fetch(YUTONG_ENDPOINT))
  assert.equal(await f.store.read(), null)
})

test('Yutong uses the encrypted connector store partitioned by enterprise and member', async () => {
  const root = await mkdtemp(join(process.env.CSEP_TEST_TEMP ?? tmpdir(), 'yutong-'))
  const store = new ConnectorStore(root, { available: () => true, encrypt: s => Buffer.from(s).toString('base64'), decrypt: s => Buffer.from(s, 'base64').toString() }, 'yutong')
  const runtime = new YutongWorkspaceRuntime({ currentScope: () => owner, request: fixture().request, store })
  await runtime.connect(owner, credentials)
  assert.doesNotMatch(await readFile(join(new ScopePath(root).ownerRoot(owner), 'connectors/yutong.json'), 'utf8'), /ytos_/)
  assert.equal(await store.read({ ...owner, enterpriseId: 'other' }), undefined)
  assert.equal(await store.read({ ...owner, memberId: 'other' }), undefined)
  assert.equal((await runtime.state(owner)).status, 'connected')
})
