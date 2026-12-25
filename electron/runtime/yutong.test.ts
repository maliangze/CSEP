import { attachConnectorTools } from '../pi/sdk/pi-connector-tools'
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
import { YUTONG_ENDPOINT, yutongMcpFetch, yutongToolDefinition } from './yutong-api'
import { YutongWorkspaceRuntime } from './yutong-workspace'
import { mcpToolName, scheduledMcpServerName } from '../common/mcp-tool-name'
import { ScheduledOperations } from '../service/scheduled-operations'
import { scheduledCompletionIssue } from '../../src/shared/scheduled-assessment'
import { scheduledCompletionContractIssue } from '../domain/scheduled-task'
import type { ScheduledOccurrence, ScheduledSnapshot } from '../../src/shared/scheduled-tasks'

const owner = { enterpriseId: 'e', memberId: 'm' }
const credentials = { apiKey: 'ytos_fixture_only' }
const data = { success: true, count: 1, departments: [{ department_id: 1, department_name: '缝制', parent_id: null, head: 9 }] }
const text = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
const departments: Tool = { name: 'queryDepartments', description: '远端的部门查询说明',
  inputSchema: { type: 'object', properties: { keyword: { type: 'string' } }, additionalProperties: false },
  annotations: { readOnlyHint: true } }
// Parameter shapes captured from the live Yutong directory, with descriptions omitted.
const int32 = { type: 'integer', format: 'int32' }
const listTables: Tool = { name: 'listTables', inputSchema: { type: 'object', properties: {
  keyword: { type: 'string' }, page: int32, pageSize: int32,
}, required: [], additionalProperties: false } }
const askDataQuestion: Tool = { name: 'askDataQuestion', inputSchema: { type: 'object', properties: {
  query: { type: 'string' }, maxRows: int32,
}, required: ['query'], additionalProperties: false } }
const runReadOnlySql: Tool = { name: 'runReadOnlySql', inputSchema: { type: 'object', properties: {
  sql: { type: 'string' }, maxRows: int32,
}, required: ['sql'], additionalProperties: false } }

function fixture() {
  const state = { scope: owner as TaskOwnerScope | null, status: 0, pages: [[departments]] as Tool[][],
    server: 'yutong-open', result: text(data) as unknown, sse: false, failCall: false, timeoutTool: '', expectedKey: credentials.apiKey }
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
      if (state.failCall) throw new Error('No response from MCP')
      if (rpc.params?.name === state.timeoutTool) return Response.json({
        jsonrpc: '2.0', id: rpc.id, error: { code: -32001, message: 'Request timed out' },
      })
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

test('scheduled Yutong queries reuse the current connector authorization and the discovered tool schema', async t => {
  const f = fixture()
  const base = { tools: [], permissions: new Map(), dispose: async () => {} }
  const signal = new AbortController().signal
  assert.deepEqual((await f.registry.scheduledCatalog(owner, '.')).catalog.connectors, [])
  f.state.pages = [[departments, { name: 'otherRemoteTool', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }]]
  await f.service.connectYutong(credentials)
  const saved = await f.store.read() as { toolSnapshot: { name: string; effect: string; definition: string }[] }
  assert.deepEqual(saved.toolSnapshot.map(({ name, effect }) => [name, effect]),
    [['queryDepartments', 'read'], ['otherRemoteTool', 'read']])
  assert.ok(saved.toolSnapshot.every(tool => /^[a-f0-9]{64}$/.test(tool.definition)))
  const { catalog } = await f.registry.scheduledCatalog(owner, '.')
  assert.equal(catalog.connectors.length, 1)
  const entry = catalog.connectors[0]!
  assert.equal(entry.id, 'yutong')
  assert.equal(entry.authorization?.remote, true)
  assert.deepEqual(entry.tools, [])
  assert.doesNotMatch(JSON.stringify(catalog), /ytos_|apiKey/)
  assert.deepEqual((await f.registry.scheduledCatalog({ ...owner, memberId: 'other' }, '.')).catalog.connectors, [])

  const binding = await f.registry.scheduledBinding(owner, entry, signal)
  const directory = await binding.scheduled!.directory(signal)
  assert.equal(directory.length, 2)
  assert.equal(directory[0]!.readOnly, true)
  assert.equal(directory[0]!.originalToolName, 'queryDepartments')
  assert.equal(directory[1]!.originalToolName, 'otherRemoteTool')
  assert.equal(directory[1]!.readOnly, false)

  const runtime = attachConnectorTools(base, undefined, '.', {
    async issue() { return undefined },
    async submit() { assert.fail('Department queries must not submit a write') },
  }, undefined, f.registry.withCachedTools(owner, catalog), (_id, preparation) => f.registry.scheduledBinding(owner, entry, preparation ?? signal))
  t.after(() => runtime.dispose())
  const tool = runtime.tools[0]!
  assert.equal(tool.name, directory[0]!.name)
  assert.equal((await tool.execute('invalid', { tenant_id: 3 }, signal)).details.notExecuted, true)
  f.state.result = { content: [], structuredContent: { ...data, extra: credentials.apiKey } }
  const result = await tool.execute('scheduled-query', { keyword: '缝制' }, signal)
  assert.equal(result.details.isError, false)
  assert.deepEqual(JSON.parse(result.content[0]!.text), { ...data, extra: '[redacted]' })
  f.state.failCall = true
  const failedRead = await tool.execute('connection-lost', {}, signal)
  assert.equal(failedRead.details.isError, true)
  assert.equal(failedRead.details.scheduledReadOnly, true)
  assert.equal(failedRead.details.executionUncertain, undefined)
  f.state.failCall = false

  f.state.pages = [[{ name: 'otherRemoteTool', inputSchema: { type: 'object' } }]]
  await f.service.connectYutong(credentials)
  assert.equal((await tool.execute('replaced', {}, signal)).details.notExecuted, true)
  await f.runtime.disconnect(owner)
  assert.equal((await tool.execute('revoked', {}, signal)).details.notExecuted, true)
  assert.equal(f.calls.filter(call => call.method === 'tools/call').length, 2)
  assert.deepEqual((await f.registry.scheduledCatalog(owner, '.')).catalog.connectors, [])
})

test('scheduled Yutong SQL counts record query evidence without submitting an external operation', async t => {
  const f = fixture()
  f.state.pages = [[runReadOnlySql]]
  await f.service.connectYutong(credentials)
  const { catalog } = await f.registry.scheduledCatalog(owner, '.')
  const entry = catalog.connectors[0]!
  const name = mcpToolName(scheduledMcpServerName('yutong', 'yutong'), 'runReadOnlySql')
  assert.deepEqual(entry.remoteToolNames, [name])
  assert.deepEqual((await f.runtime.binding(owner))?.remoteReadOnlyTools?.yutong, [])

  const origin = { definitionId: 'definition', occurrenceId: 'occurrence' }
  const run = { id: origin.occurrenceId, definitionId: origin.definitionId, revision: 1, taskId: 'task', status: 'running',
    operations: [], plan: { deliverables: [], completionRequirements: [{ kind: 'query', id: 'orders', tool: name }] } } as unknown as ScheduledOccurrence
  const snapshot = { definitions: [{ id: origin.definitionId, revision: 1, deleted: false }], occurrences: [run] } as ScheduledSnapshot
  const operations = new ScheduledOperations({ read: async () => snapshot, update: async (_scope, mutate) => mutate(snapshot) }, () => owner)
    .bind(owner, origin, run.taskId, 'occurrence:1')
  const signal = new AbortController().signal
  const runtime = attachConnectorTools({ tools: [], permissions: new Map(), dispose: async () => {} }, undefined, '.', {
    ...operations, async submit() { assert.fail('A read-only query must not be submitted as an external write') },
  }, undefined, catalog, (_id, preparation) => f.registry.scheduledBinding(owner, entry, preparation ?? signal))
  t.after(() => runtime.dispose())
  const discover = runtime.tools.find(tool => tool.name === 'yutong_discover')!
  const call = runtime.tools.find(tool => tool.name === 'yutong_call')!
  assert.equal((await discover.execute('discover', {}, signal)).details.isError, false)
  const input = { tool: name, args: { sql: 'SELECT COUNT(*) AS count FROM sales_orders', maxRows: 1 } }
  const malformed = await call.execute('overflow', { ...input, args: { ...input.args, maxRows: 2147483648 } }, signal)
  assert.equal(malformed.details.notExecuted, true)
  assert.match(malformed.details.failureMessage ?? '', /参数不符合/)
  assert.equal(f.calls.filter(call => call.method === 'tools/call').length, 0)
  f.state.result = text({ success: false, code: 'FORBIDDEN' })
  assert.equal((await call.execute('denied', input, signal)).details.isError, true)
  assert.equal(scheduledCompletionIssue(run)?.code, 'SCHEDULED_OUTCOME_MISSING')
  f.state.result = text({ success: true, data: { rows: [{ count: 2727 }] } })
  const result = await call.execute('count', input, signal)
  assert.equal(result.details.scheduledReadOnly, true)
  assert.equal(result.details.isError, false)
  assert.equal(run.queryEvidence?.[0]?.id, 'orders')
  assert.equal(scheduledCompletionIssue(run), undefined)
  assert.deepEqual(run.operations, [])
})

test('Yutong live directory schemas work in conversation, cold schedules and cached schedules', async t => {
  const f = fixture()
  const unsupported: Tool = { name: 'unsupported', inputSchema: { type: 'object', properties: {
    value: { type: 'string', format: 'unregistered-yutong-format' },
  } } }
  f.state.pages = [[listTables, askDataQuestion], [runReadOnlySql, unsupported]]
  await f.service.connectYutong(credentials)
  const binding = (await f.registry.binding(owner))!
  const interactive = await createMcpRuntime(binding.servers, '.', new Map([['yutong', binding]]))
  t.after(() => interactive.dispose())
  const inputs = { listTables: { keyword: '订单', page: 1, pageSize: 2 }, askDataQuestion: { query: '销售订单总笔数', maxRows: 1 },
    runReadOnlySql: { sql: 'SELECT COUNT(*) FROM sales_orders', maxRows: 1 } }
  for (const [method, args] of Object.entries(inputs)) {
    const tool = interactive.tools.find(item => item.name === mcpToolName('yutong', method))!
    assert.equal(interactive.permissions.get(tool.name), 'confirm-each')
    assert.deepEqual(validateToolArguments(tool, { type: 'toolCall', id: method, name: tool.name, arguments: args }), args)
    assert.equal((await tool.execute(method, args, undefined)).details.isError, false)
  }

  const { catalog } = await f.registry.scheduledCatalog(owner, '.')
  const entry = catalog.connectors[0]!
  const signal = new AbortController().signal
  const resolve = (_id: ConnectorId, preparation?: AbortSignal) => f.registry.scheduledBinding(owner, entry, preparation ?? signal)
  const submitted: string[] = []
  const queries: string[] = []
  for (const cached of [false, true]) {
    const atStart = f.calls.filter(call => call.method === 'tools/call').length
    const runtime = attachConnectorTools({ tools: [], permissions: new Map(), dispose: async () => {} }, undefined, '.', {
      async issue() { return undefined },
      async recordQuery(tool) { queries.push(tool) },
      async submit(tool, _operation, _signal, invoke) { submitted.push(tool); return invoke() },
    }, undefined, cached ? f.registry.withCachedTools(owner, catalog) : catalog, resolve)
    t.after(() => runtime.dispose())
    const run = (method: string, args: Record<string, unknown>) => {
      const name = mcpToolName(scheduledMcpServerName('yutong', 'yutong'), method)
      const tool = runtime.tools.find(item => item.name === (cached ? name : 'yutong_call'))!
      return tool.execute(method, cached ? args : { tool: name, args }, signal)
    }
    assert.equal((await run('listTables', { page: 1.5 })).details.notExecuted, true)
    assert.equal((await run('listTables', { page: '1' })).details.notExecuted, true)
    assert.equal((await run('askDataQuestion', { maxRows: 1 })).details.notExecuted, true)
    const unsupportedResult = await run('unsupported', { value: 'test' })
    assert.equal(unsupportedResult.details.notExecuted, true)
    assert.match(unsupportedResult.details.failureMessage ?? '', /参数定义不受支持/)
    assert.equal(unsupportedResult.details.connectorFailure, undefined)
    assert.equal(f.calls.filter(call => call.method === 'tools/call').length, atStart)

    for (const [method, args] of Object.entries(inputs)) {
      assert.equal((await run(method, args)).details.isError, false, method)
    }
    assert.deepEqual(f.calls.filter(call => call.method === 'tools/call').slice(atStart).map(call => call.params),
      Object.entries(inputs).map(([name, args]) => ({ name, arguments: args })))
  }
  assert.equal(submitted.length, 0)
  assert.deepEqual(queries, [...Object.keys(inputs), ...Object.keys(inputs)].map(name => mcpToolName(scheduledMcpServerName('yutong', 'yutong'), name)))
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
  assert.deepEqual(binding?.remoteReadOnlyTools?.yutong, [])
})

test('Yutong refreshes the directory for existing schedules when reconnecting the same Key', async () => {
  const f = fixture()
  const revision = randomUUID()
  await f.store.write(owner, { revision, connectedAt: Date.now(), credentials, tools: [departments.name] })
  const { catalog } = await f.registry.scheduledCatalog(owner, '.')
  const entry = catalog.connectors[0]!
  const signal = new AbortController().signal
  const old = await f.registry.scheduledBinding(owner, entry, signal)
  assert.equal((await old.scheduled!.directory(signal))[0]?.readOnly, true)
  assert.equal(f.registry.withCachedTools(owner, catalog).connectors[0]?.tools.length, 1)

  f.state.pages = [[{ ...departments, annotations: { readOnlyHint: false } }, askDataQuestion, {
    name: 'writeResult', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, destructiveHint: true },
  }]]
  await f.service.connectYutong(credentials)
  assert.equal(f.registry.withCachedTools(owner, catalog).connectors[0]?.tools.length, 0)
  await assert.rejects(old.fetch(YUTONG_ENDPOINT))
  const refreshed = await f.registry.scheduledBinding(owner, entry, signal)
  assert.equal(refreshed.revision, revision)
  assert.deepEqual((await refreshed.scheduled!.directory(signal)).map(tool => [tool.originalToolName, tool.readOnly]),
    [['queryDepartments', false], ['askDataQuestion', true], ['writeResult', false]])
  const saved = await f.store.read() as { toolSnapshot: { effect: string }[] }
  assert.deepEqual(saved.toolSnapshot.map(tool => tool.effect), ['external', 'unknown', 'external'])
  await assert.rejects(old.scheduled!.directory(signal), /授权或配置版本已变化/)

  f.state.expectedKey = 'ytos_new_fixture'
  await f.service.connectYutong({ apiKey: f.state.expectedKey })
  await assert.rejects(f.registry.scheduledBinding(owner, entry, signal), /授权或配置版本已变化/)
})

test('an existing schedule can verify a query from the refreshed Yutong directory without permitting replay', async t => {
  const f = fixture()
  const unknownQuery = { ...askDataQuestion, name: 'newQueryWithoutTrustedContract', annotations: { readOnlyHint: true } }
  f.state.pages = [[departments, unknownQuery]]
  await f.service.connectYutong(credentials)
  const { catalog } = await f.registry.scheduledCatalog(owner, '.')
  const entry = catalog.connectors[0]!
  f.state.pages = [[departments, unknownQuery, listTables]]
  await f.service.connectYutong(credentials)

  const name = mcpToolName(scheduledMcpServerName('yutong', 'yutong'), unknownQuery.name)
  const origin = { definitionId: 'definition', occurrenceId: 'occurrence' }
  const run = { id: origin.occurrenceId, definitionId: origin.definitionId, revision: 1, taskId: 'task', status: 'running',
    connectorCatalog: catalog, operations: [], plan: { deliverables: [], completionRequirements: [{ kind: 'query', id: 'orders', tool: name }] },
  } as unknown as ScheduledOccurrence
  assert.equal(scheduledCompletionContractIssue(run.plan, run.connectorCatalog), undefined)
  const snapshot = { definitions: [{ id: origin.definitionId, revision: 1, deleted: false }], occurrences: [run] } as ScheduledSnapshot
  const operations = new ScheduledOperations({ read: async () => snapshot, update: async (_scope, mutate) => mutate(snapshot) }, () => owner)
    .bind(owner, origin, run.taskId, 'occurrence:1')
  const signal = new AbortController().signal
  const runtime = attachConnectorTools({ tools: [], permissions: new Map(), dispose: async () => {} }, undefined, '.', operations,
    undefined, f.registry.withCachedTools(owner, catalog), (_id, preparation) => f.registry.scheduledBinding(owner, entry, preparation ?? signal))
  t.after(() => runtime.dispose())
  const discover = runtime.tools.find(tool => tool.name === 'yutong_discover')!
  assert.match((await discover.execute('current-directory', {}, signal)).content[0]!.text, /__listTables/)
  const call = runtime.tools.find(tool => tool.name === 'yutong_call')!
  const query = (id: string, question: string) => call.execute(id, { tool: name, args: { query: question } }, signal)
  f.state.result = text({ success: false, code: 'FORBIDDEN' })
  assert.equal((await query('denied', 'blocked query')).details.isError, true)
  assert.equal(scheduledCompletionIssue(run)?.code, 'SCHEDULED_OUTCOME_MISSING')
  f.state.result = text({ success: true, count: 12 })
  const verified = await query('verified', 'number of orders')
  assert.equal(verified.details.isError, false)
  assert.equal(verified.details.scheduledReadOnly, undefined)
  assert.equal(scheduledCompletionIssue(run), undefined)
  const evidence = structuredClone(run.queryEvidence)
  assert.equal((await query('replayed-result', 'number of orders')).details.isError, false)
  f.state.failCall = true
  assert.equal((await query('lost-response', 'another query')).details.executionUncertain, true)
  assert.equal((await query('retry', 'another query')).details.executionUncertain, true)
  assert.deepEqual(run.queryEvidence, evidence)
  assert.deepEqual(run.operations?.map(item => item.status), ['failed', 'succeeded', 'unknown'])
  assert.equal(f.calls.filter(call => call.method === 'tools/call').length, 3)
})

test('an old Yutong schedule can fall back to SQL after a read timeout and still blocks repeated uncertain writes', async t => {
  const f = fixture()
  const writeTool = { name: 'callOpenWriteApi', inputSchema: { type: 'object' as const } }
  f.state.pages = [[askDataQuestion, listTables, runReadOnlySql, writeTool]]
  const toolNames = f.state.pages[0]!.map(tool => tool.name)
  await f.store.write(owner, { revision: randomUUID(), connectedAt: Date.now(), credentials, tools: toolNames })
  const { catalog } = await f.registry.scheduledCatalog(owner, '.')
  const entry = catalog.connectors[0]!
  const registered = (name: string) => mcpToolName(scheduledMcpServerName('yutong', 'yutong'), name)
  const origin = { definitionId: 'definition', occurrenceId: 'occurrence' }
  const run = { id: origin.occurrenceId, definitionId: origin.definitionId, revision: 1, taskId: 'task', status: 'running',
    connectorCatalog: catalog, operations: [], plan: { deliverables: [], completionRequirements: [
      { kind: 'query', id: 'orders', tool: registered(runReadOnlySql.name) },
    ] },
  } as unknown as ScheduledOccurrence
  const snapshot = { definitions: [{ id: origin.definitionId, revision: 1, deleted: false }], occurrences: [run] } as ScheduledSnapshot
  const operations = new ScheduledOperations({ read: async () => snapshot, update: async (_scope, mutate) => mutate(snapshot) }, () => owner)
    .bind(owner, origin, run.taskId, 'occurrence:1')
  const signal = new AbortController().signal
  const runtime = attachConnectorTools({ tools: [], permissions: new Map(), dispose: async () => {} }, undefined, '.', operations,
    undefined, catalog, (_id, preparation) => f.registry.scheduledBinding(owner, entry, preparation ?? signal))
  t.after(() => runtime.dispose())
  const discover = runtime.tools.find(tool => tool.name === 'yutong_discover')!
  const directory = JSON.parse((await discover.execute('discover', {}, signal)).content[0]!.text) as { tool: string; readOnly: boolean }[]
  assert.deepEqual(directory.map(tool => [tool.tool, tool.readOnly]),
    toolNames.map(name => [registered(name), name !== writeTool.name]))
  const call = runtime.tools.find(tool => tool.name === 'yutong_call')!
  const invoke = (name: string, args: Record<string, unknown>) => call.execute(name, { tool: registered(name), args }, signal)
  f.state.timeoutTool = askDataQuestion.name
  const timeout = await invoke(askDataQuestion.name, { query: '销售订单总笔数' })
  assert.equal(timeout.details.isError, true)
  assert.equal(timeout.details.scheduledReadOnly, true)
  assert.match(timeout.details.failureMessage ?? '', /时限内未返回/)
  assert.equal(timeout.details.executionUncertain, undefined)
  assert.equal(scheduledCompletionIssue(run)?.code, 'SCHEDULED_OUTCOME_MISSING')
  assert.equal(run.operations?.length, 0)

  assert.equal((await invoke(listTables.name, { keyword: '销售订单' })).details.isError, false)
  f.state.result = text({ success: true, data: { rows: [{ count: 12 }] } })
  assert.equal((await invoke(runReadOnlySql.name, { sql: 'SELECT COUNT(*) AS count FROM sales_orders', maxRows: 1 })).details.isError, false)
  assert.equal(scheduledCompletionIssue(run), undefined)
  assert.equal(run.operations?.length, 0)

  f.state.timeoutTool = writeTool.name
  assert.equal((await invoke(writeTool.name, {})).details.executionUncertain, true)
  assert.equal((await invoke(writeTool.name, {})).details.executionUncertain, true)
  assert.equal((await invoke(listTables.name, {})).details.isError, false)
  assert.deepEqual(run.operations?.map(item => item.status), ['unknown'])
  assert.equal(f.calls.filter(call => call.method === 'tools/call').length, 5)
})

test('MCP preparation rechecks trusted read annotations and input schemas before dispatch', async () => {
  const f = fixture()
  await f.service.connectYutong(credentials)
  const binding = (await f.runtime.binding(owner))!
  const expected = yutongToolDefinition(departments).definition
  const fetches = new Map([['yutong', { ...binding,
    verifyRemoteTool: { yutong: (tool: Parameters<typeof yutongToolDefinition>[0]) => yutongToolDefinition(tool).definition === expected },
  }]])
  const prepare = () => createMcpRuntime(binding.servers, '.', fetches, undefined,
    { signal: new AbortController().signal, directory: new Map([['yutong', [departments]]]) })
  const stable = await prepare()
  assert.equal(stable.tools.length, 1)
  await stable.dispose()
  for (const updated of [{ ...departments, annotations: { readOnlyHint: false } },
    { ...departments, inputSchema: { ...departments.inputSchema, required: ['keyword'] } }]) {
    f.state.pages = [[updated]]
    await assert.rejects(prepare(), /授权或配置版本已变化/)
  }
  assert.equal(f.calls.filter(call => call.method === 'tools/call').length, 0)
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
