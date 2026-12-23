import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { attachConnectorTools, connectorWorkspaceOutput } from './pi-connector-tools'
import type { PiAgentSessionConfig } from './pi-agent-runtime'
import { CadgenWorkspaceRuntime } from '../../runtime/cadgen-workspace'
import type { McpRuntime } from './pi-mcp-client'
import type { ConnectorBinding } from '../../domain/connectors'
import { ConnectorInputError } from '../../domain/connectors'
import type { ConnectorRuntimePort } from '../../domain/connectors'
import { ConnectorRegistry } from '../../runtime/connector-registry'
import { connectorIdSchema, type ConnectorId } from '../../../src/shared/connectors'
import { evaluateToolCall } from '../../../pi-extension/guard'
import type { CloudDocumentResult } from '../../../src/shared/cloud-document-result'
import type { ScheduledConnectorCatalog, ScheduledConnectorTool } from '../../../src/shared/scheduled-tasks'

test('scheduled browser downloads publish only the planned file without overwriting it', async t => {
  const workspaceDir = await mkdtemp(join(await realpath(tmpdir()), 'csep-browser-output-'))
  t.after(() => rm(workspaceDir, { recursive: true, force: true }))
  const config = { workspaceDir, scheduledBrowserPaths: ['reports/bill.csv', '../unsafe.csv'],
    scheduledTools: { async issue() { return undefined }, async submit(_tool, _op, _signal, invoke) { return invoke() } },
    toolPolicy: { workspaceDir, allowedTools: ['read', 'write'], allowedPaths: [], deniedPaths: [], unattended: true,
      fileAccess: 'workspace', preset: 'workspace-edit', commandPolicy: 'disabled', approvalMode: 'confirm-each' },
  } satisfies Partial<PiAgentSessionConfig>
  assert.equal(connectorWorkspaceOutput(config), undefined)
  const output = connectorWorkspaceOutput(config, true)!
  assert.deepEqual(output.plannedFilenames, ['bill.csv'])
  const save = (file: string) => output.publish(file, Buffer.from('bill'), new AbortController().signal)
  await assert.rejects(save('other.csv'))
  await assert.rejects(save('../unsafe.csv'))
  assert.deepEqual(await save('bill.csv'), { path: 'reports/bill.csv', registered: true })
  await assert.rejects(save('bill.csv'))
  assert.equal(await readFile(join(workspaceDir, 'reports', 'bill.csv'), 'utf8'), 'bill')
})

test('CAD connector delivers the script and declared artifacts through the managed conversation result directory', async t => {
  const workspaceDir = await mkdtemp(join(await realpath(tmpdir()), 'csep-cadgen-output-'))
  t.after(() => rm(workspaceDir, { recursive: true, force: true }))
  await mkdir(join(workspaceDir, 'results'))
  const original = join(workspaceDir, 'results', 'base.step')
  await writeFile(original, 'existing file')
  const scope = { enterpriseId: 'e', memberId: 'm' }
  let record: unknown
  let runs = 0
  const provider = new CadgenWorkspaceRuntime({ read: async () => record, write: async (_scope, value) => { record = value } },
    () => scope, async () => process.execPath, async () => {}, async job => {
      runs++
      assert.deepEqual(job.formats, ['step', 'pdf'])
      return [{ format: 'step', bytes: Buffer.from('ISO-10303-21;') }, { format: 'pdf', bytes: Buffer.from('%PDF-1.7') }]
    }, async () => {})
  await provider.connect(scope)
  const binding = await provider.binding(scope)
  const registered: string[] = []
  const config = { workspaceDir, registerWrittenFile: async (file: string) => { registered.push(file) },
    toolPolicy: { workspaceDir, allowedTools: ['read', 'write'], allowedPaths: [], deniedPaths: [],
      fileAccess: 'workspace', preset: 'workspace-edit', commandPolicy: 'disabled', approvalMode: 'confirm-each',
      conversationOutput: { status: 'ready', relativePath: 'results' } } } satisfies Partial<PiAgentSessionConfig>
  const base: McpRuntime = { tools: [], permissions: new Map(), dispose: async () => {} }
  assert.equal(attachConnectorTools(base, binding, workspaceDir).tools.length, 0)
  const output = connectorWorkspaceOutput(config)
  assert.ok(output)
  await assert.rejects(output.publish('../outside.step', Buffer.from('x'), new AbortController().signal))
  const runtime = attachConnectorTools(base, binding, workspaceDir, undefined, undefined, undefined, undefined, output)
  assert.deepEqual(runtime.tools.map(tool => tool.name), ['cad_toolbox_reference', 'cad_toolbox_schema', 'cad_toolbox_execute'])
  assert.equal(runtime.permissions.get('cad_toolbox_execute'), 'confirm-each')
  const tool = runtime.tools.find(item => item.name === 'cad_toolbox_execute')!
  const code = 'print("model")'
  const input = { args: ['build', JSON.stringify({ name: 'base', formats: ['step', 'pdf'], code })] }
  const response = await tool.execute('build', input, undefined)
  assert.equal(response.details.isError, false)
  assert.deepEqual(JSON.parse(response.content[0].text).registeredFiles, ['results/base - 2.step', 'results/base.pdf', 'results/base.py'])
  assert.equal(await readFile(original, 'utf8'), 'existing file')
  assert.equal(await readFile(registered[2]!, 'utf8'), code)
  assert.deepEqual(await output.publish('report.txt', Buffer.from('saved'), new AbortController().signal),
    { path: 'results/report.txt', registered: true })
  const retry = connectorWorkspaceOutput({ ...config, toolPolicy: { ...config.toolPolicy,
    conversationOutput: { status: 'retryable', relativePath: 'retry' } } })!
  const signal = new AbortController().signal
  for (const filename of ['报告.csv', 'chart.png', 'report.PDF', 'notes.md', 'data.json', '表格.xlsx']) {
    const result = await retry.publish(filename, Buffer.from('result'), signal)
    assert.equal(result.registered, true)
    assert.equal(await readFile(join(workspaceDir, 'retry', filename), 'utf8'), 'result')
  }
  for (const filename of ['CON.txt', '../unsafe.csv', 'demo.exe', 'data.json']) {
    await assert.rejects(retry.publish(filename, Buffer.from('replaced'), signal))
  }
  assert.equal(await readFile(join(workspaceDir, 'retry', 'data.json'), 'utf8'), 'result')
  await provider.disconnect(scope)
  assert.equal((await tool.execute('revoked', input, undefined)).details.isError, true)
  assert.equal(runs, 1)
})

test('full DingTalk tools use registered approvals and preserve MCP tools and disposal', async () => {
  let disposed = false
  const base: McpRuntime = { tools: [], permissions: new Map(), dispose: async () => { disposed = true } }
  const binding: ConnectorBinding = { revision: '1', servers: [], fetch, commands: [{ id: 'dingtalk', name: '钉钉', instructions: { reference: 'reference', schema: 'schema', execute: 'execute' },
    reference: async () => 'official guide', schema: async () => ({ text: '{}', isError: false }),
    execute: async () => ({ text: 'uncertain', isError: true, executionUncertain: true }),
  }] }
  assert.equal(attachConnectorTools(base, undefined, '.'), base)
  const runtime = attachConnectorTools(base, binding, '.')
  assert.equal(runtime.tools.length, 3)
  const both = attachConnectorTools(base, { ...binding, commands: [...binding.commands!, { ...binding.commands![0], id: 'feishu', name: '飞书' }] }, '.')
  assert.deepEqual(both.tools.map(tool => tool.name), ['dingtalk_reference', 'dingtalk_schema', 'dingtalk_execute', 'feishu_reference', 'feishu_schema', 'feishu_execute'])
  assert.equal(both.permissions.get('feishu_execute'), 'confirm-each')
  const wecom = attachConnectorTools(base, { ...binding, commands: [{ ...binding.commands![0], id: 'wecom', name: '企业微信' }] }, '.')
  assert.deepEqual(wecom.tools.map(tool => tool.name), ['wecom_reference', 'wecom_schema', 'wecom_execute'])
  assert.equal(wecom.permissions.get('wecom_execute'), 'confirm-each')
  assert.equal((await wecom.tools[2].execute('dotted', { args: ['message.aibot.sessions.list'] }, undefined)).details.executionUncertain, true)
  assert.equal((await wecom.tools[2].execute('empty', { args: [] }, undefined)).details.notExecuted, true)
  assert.equal((await runtime.tools[2].execute('one-arg', { args: ['chat.send'] }, undefined)).details.notExecuted, true)
  const tmeet = attachConnectorTools(base, { ...binding, commands: [{ ...binding.commands![0], id: 'tmeet', name: '腾讯会议' }] }, '.')
  assert.deepEqual(tmeet.tools.map(tool => tool.name), ['tmeet_reference', 'tmeet_schema', 'tmeet_execute'])
  assert.equal(tmeet.permissions.get('tmeet_execute'), 'confirm-each')
  const mail = attachConnectorTools(base, { ...binding, commands: [{ ...binding.commands![0], id: 'qqmail', name: 'QQ 邮箱' }] }, '.')
  assert.deepEqual(mail.tools.map(tool => tool.name), ['qqmail_reference', 'qqmail_schema', 'qqmail_execute'])
  const mailPolicy = { allowedTools: [...mail.permissions.keys()], allowedPaths: [], deniedPaths: [], commandPolicy: 'disabled' as const, approvalMode: 'confirm-each' as const, workspaceDir: '.' }
  assert.equal(evaluateToolCall('qqmail_execute', {}, mailPolicy, mail.permissions).requiresApproval, true)
  assert.equal(evaluateToolCall('qqmail_schema', {}, mailPolicy, mail.permissions).requiresApproval, false)
  const meetingPolicy = { allowedTools: [...tmeet.permissions.keys()], allowedPaths: [], deniedPaths: [], commandPolicy: 'disabled' as const, approvalMode: 'confirm-each' as const, workspaceDir: '.' }
  assert.equal(evaluateToolCall('tmeet_execute', {}, meetingPolicy, tmeet.permissions).requiresApproval, true)
  assert.equal(evaluateToolCall('tmeet_schema', {}, meetingPolicy, tmeet.permissions).requiresApproval, false)
  const policy = { allowedTools: [...runtime.permissions.keys()], allowedPaths: [], deniedPaths: [], commandPolicy: 'disabled' as const, approvalMode: 'confirm-each' as const, workspaceDir: '.' }
  assert.equal(evaluateToolCall('dingtalk_execute', {}, policy, runtime.permissions).requiresApproval, true)
  assert.equal(evaluateToolCall('dingtalk_schema', {}, policy, runtime.permissions).requiresApproval, false)
  const result = await runtime.tools[2].execute('id', { args: ['chat', 'send'] }, undefined)
  assert.equal(result.details.executionUncertain, true)
  for (const input of [{ args: '["chat","send"]' }, { args: ['chat', 123] }, { args: ['chat', 'x'.repeat(64001)] }, { args: ['chat', 'send'], extra: true }]) {
    const rejected = await runtime.tools[2].execute('invalid-shape', input, undefined)
    assert.equal(rejected.details.notExecuted, true)
    assert.equal(rejected.details.executionUncertain, undefined)
  }
  assert.equal((await runtime.tools[1].execute('invalid-path', { path: false }, undefined)).details.notExecuted, true)
  const controller = new AbortController()
  let referenceSignal: AbortSignal | undefined
  binding.commands![0].reference = async (_path, signal) => { referenceSignal = signal; return 'guide' }
  await runtime.tools[0].execute('reference', { path: 'SKILL.md' }, controller.signal)
  assert.equal(referenceSignal, controller.signal)
  binding.commands![0].execute = async () => { throw new ConnectorInputError('请查询 dingtalk_schema。') }
  const invalid = await runtime.tools[2].execute('invalid', { args: ['auth', 'export'] }, undefined)
  assert.equal(invalid.details.isError, true)
  assert.match(JSON.stringify(invalid.content), /调用未执行.*dingtalk_schema/)
  binding.commands![0].execute = async () => { throw new Error('secret-credential-must-not-leak') }
  binding.commands![0].scheduledOperation = () => ({ identity: ['write'], replayIdentity: ['same-write'] })
  assert.equal(runtime.readOnlyConnectorTool?.('dingtalk_reference', { path: 'help' }), true)
  assert.deepEqual(runtime.connectorWriteIdentity?.('dingtalk_execute', { args: ['chat', 'send'] }), ['same-write'])
  const failure = await runtime.tools[2].execute('failure', { args: ['contact', 'list'] }, undefined)
  assert.doesNotMatch(JSON.stringify(failure), /secret-credential/)
  assert.equal(failure.details.executionUncertain, true)
  await runtime.dispose()
  assert.equal(disposed, true)
})

test('connector tools register only successful cloud results and do not turn a local failure into a failed remote write', async () => {
  const document = { provider: 'kdocs', fileId: 'pdf-1', name: '测试.pdf', url: 'https://kdocs.cn/l/Pdf1' } as const
  const base: McpRuntime = { tools: [], permissions: new Map(), dispose: async () => {} }
  const confirmed = { text: document.url, isError: false, cloudDocument: document }
  const provider: NonNullable<ConnectorBinding['commands']>[number] = {
    id: 'kdocs', name: '金山文档', instructions: { reference: '', schema: '', execute: '' },
    reference: async () => '', schema: async () => confirmed, execute: async () => confirmed,
  }
  const binding: ConnectorBinding = { revision: '1', servers: [], fetch, commands: [provider] }
  const seen: CloudDocumentResult[] = []
  const [, schema, execute] = attachConnectorTools(base, binding, '.', undefined, async item => { seen.push(item) }).tools
  const input = { args: ['drive', 'create-file-with-content', '--json', '{}'] }
  await schema.execute('schema', { path: 'drive' }, undefined)
  const controller = new AbortController(); controller.abort()
  await execute.execute('aborted', input, controller.signal)
  provider.execute = async () => ({ ...confirmed, executionUncertain: true })
  await execute.execute('uncertain', input, undefined)
  provider.execute = async () => ({ ...confirmed, isError: true })
  await execute.execute('failed', input, undefined)
  assert.deepEqual(seen, [])
  provider.execute = async () => confirmed
  assert.equal((await execute.execute('confirmed', input, undefined)).details.isError, false)
  assert.deepEqual(seen, [document])
  const failing = attachConnectorTools(base, binding, '.', undefined, async () => { throw new Error('private disk path') }).tools[2]
  const result = await failing.execute('persistence-error', input, undefined)
  assert.equal(result.details.isError, false)
  assert.match(result.content[0].text, /不要重复创建/)
  assert.doesNotMatch(result.content[0].text, /private disk path/)
})

test('scheduled connector tools resolve on first invocation, cache successes by connector, and retry failures', async () => {
  const base: McpRuntime = { tools: [], permissions: new Map(), dispose: async () => {} }
  const tool = (connectorId: 'dingtalk' | 'feishu'): ScheduledConnectorTool => ({
    connectorId, kind: 'command', name: `${connectorId}_execute`, label: `${connectorId}: execute`,
    description: 'Execute a connector command.', promptSnippet: 'Use the connector command.', commandKind: 'execute',
    parameters: { type: 'object', properties: { args: { type: 'array', items: { type: 'string' } } }, required: ['args'], additionalProperties: false },
  })
  const catalog: ScheduledConnectorCatalog = { version: 1, connectors: [
    { id: 'dingtalk', revision: 'ding-1', authorization: { account: 'a'.repeat(64), remote: false }, tools: [tool('dingtalk')] },
    { id: 'feishu', revision: 'fei-1', authorization: { account: 'b'.repeat(64), remote: false }, tools: [tool('feishu')] },
  ] }
  let dingExecutions = 0
  const binding = (id: 'dingtalk' | 'feishu', revision: string): ConnectorBinding => ({ revision, servers: [], fetch,
    commands: [{ id, name: id, instructions: { reference: '', schema: '', execute: '' }, reference: async () => '',
      schema: async () => ({ text: '', isError: false }), execute: async () => { if (id === 'dingtalk') dingExecutions++; return { text: `${id} result`, isError: false } } }] })
  const ready = new Set<'dingtalk' | 'feishu'>()
  const resolutions = new Map<'dingtalk' | 'feishu', number>()
  const scheduled = { issue: async () => undefined,
    submit: async (_name: string, _operation: { identity: readonly unknown[] }, _signal: AbortSignal | undefined, invoke: () => Promise<{ text: string; isError: boolean }>) => invoke() }
  const runtime = attachConnectorTools(base, undefined, '.', scheduled, undefined, catalog, async id => {
    const connectorId = id as 'dingtalk' | 'feishu'
    resolutions.set(connectorId, (resolutions.get(connectorId) ?? 0) + 1)
    return ready.has(connectorId) ? binding(connectorId, connectorId === 'dingtalk' ? 'ding-1' : 'fei-1') : undefined
  })
  const ding = runtime.tools.find(item => item.name === 'dingtalk_execute')!
  const fei = runtime.tools.find(item => item.name === 'feishu_execute')!
  assert.equal((await ding.execute('ding-fail', { args: ['chat', 'list'] }, undefined)).details.isError, true)
  assert.deepEqual([...resolutions], [['dingtalk', 1]])
  ready.add('dingtalk')
  assert.equal((await ding.execute('ding-first-success', { args: ['chat', 'list'] }, undefined)).content[0]?.text, 'dingtalk result')
  assert.equal((await ding.execute('ding-cached', { args: ['chat', 'list'] }, undefined)).content[0]?.text, 'dingtalk result')
  assert.equal(resolutions.get('dingtalk'), 2, 'failed lookup may retry, successful binding must be reused')
  assert.equal(dingExecutions, 2)
  ready.add('feishu')
  assert.equal((await fei.execute('fei-first', { args: ['im', 'list'] }, undefined)).content[0]?.text, 'feishu result')
  assert.equal(resolutions.get('feishu'), 1, 'the first Feishu tool call resolves Feishu independently')
  await runtime.dispose()
})

test('scheduled connector cancellation before binding prevents business dispatch', async () => {
  const base: McpRuntime = { tools: [], permissions: new Map(), dispose: async () => {} }
  const catalog: ScheduledConnectorCatalog = { version: 1, connectors: [{ id: 'feishu', revision: 'v1', authorization: { account: 'd'.repeat(64), remote: false }, tools: [{
    connectorId: 'feishu', kind: 'command', commandKind: 'execute', name: 'feishu_execute', label: 'execute', description: 'execute', promptSnippet: 'execute',
    parameters: { type: 'object', properties: { args: { type: 'array', items: { type: 'string' } } }, required: ['args'] },
  }] }] }
  const runtime = attachConnectorTools(base, undefined, '.', { issue: async () => undefined,
    submit: async (_name, _operation, _signal, invoke) => invoke() }, undefined, catalog, async () => new Promise(() => {}))
  const controller = new AbortController()
  const call = runtime.tools.find(tool => tool.name === 'feishu_execute')!.execute('cancel', { args: ['im', 'send'] }, controller.signal)
  controller.abort()
  const result = await call
  assert.equal(result.details.notExecuted, true)
  await runtime.dispose()
})

for (const outcome of ['restored', 'timeout', 'cancelled'] as const) {
  test(`original scheduled connector write during automatic recovery: ${outcome}`, async t => {
    const scope = { enterpriseId: 'e', memberId: 'm' }
    const command = { id: 'feishu' as const, name: 'Feishu', instructions: { reference: 'guide', schema: 'schema', execute: 'execute' } }
    let finishRecovery!: () => void
    let startedWaiting!: () => void
    const waiting = new Promise<void>(resolve => { startedWaiting = resolve })
    let recovery: Promise<void> | undefined = new Promise<void>(resolve => { finishRecovery = resolve })
    let writes = 0
    let bindings = 0
    const provider: ConnectorRuntimePort = {
      state: async () => assert.fail('do not probe state'), connect: async () => assert.fail('do not start another connection'),
      disconnect: async () => {}, cancel() {}, localAuthorization: async () => ({ revision: 'v1', command }),
      pendingRecovery: () => { startedWaiting(); return recovery },
      binding: async () => {
        bindings++
        assert.equal(recovery, undefined)
        return { revision: 'v1', servers: [], fetch, commands: [{ ...command, reference: async () => 'guide',
          schema: async () => ({ text: '{}', isError: false }), execute: async () => { writes++; return { text: 'sent', isError: false } } }] }
      },
    }
    const other: ConnectorRuntimePort = { ...provider, localAuthorization: async () => undefined }
    const factories = Object.fromEntries(connectorIdSchema.options.map(id => [id, async () => id === 'feishu' ? provider : other]))
    const registry = new ConnectorRegistry(factories as Record<ConnectorId, () => Promise<ConnectorRuntimePort>>)
    const { catalog } = await registry.scheduledCatalog(scope, '.')
    const base: McpRuntime = { tools: [], permissions: new Map(), dispose: async () => {} }
    const runtime = attachConnectorTools(base, undefined, '.', { issue: async () => undefined,
      submit: async (_name, _operation, _signal, invoke) => invoke() }, undefined, catalog,
    (id, signal) => registry.scheduledBinding(scope, catalog.connectors.find(entry => entry.id === id)!, signal!))
    const release = () => { recovery = undefined; finishRecovery() }
    t.after(async () => { release(); registry.cancel(); await runtime.dispose() })
    const tool = runtime.tools.find(item => item.name === 'feishu_execute')!
    const controller = new AbortController()
    const original = tool.execute('original', { args: ['im', 'send'] }, controller.signal)
    await waiting
    assert.equal(writes, 0)
    assert.equal(bindings, 0)
    if (outcome === 'restored') release()
    if (outcome === 'cancelled') controller.abort()
    // AbortSignal.timeout is unref'ed; keep the test alive to observe the production deadline.
    const watchdog = setTimeout(() => controller.abort(), 7500)
    let result: Awaited<typeof original>
    try { result = await original } finally { clearTimeout(watchdog) }
    if (outcome === 'restored') {
      assert.equal(result.content[0]?.text, 'sent')
      assert.equal(writes, 1)
      assert.equal(bindings, 1)
    } else {
      assert.equal(result.details.connectorFailure, outcome === 'timeout' ? 'unavailable' : 'cancelled')
      assert.equal(result.details.notExecuted, true)
      release()
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(writes, 0, 'late recovery must not dispatch the original write')
      assert.equal(bindings, 0)
      assert.equal((await tool.execute('explicit-retry', { args: ['im', 'send'] }, undefined)).content[0]?.text, 'sent')
      assert.equal(writes, 1)
    }
  })
}

test('scheduled connector tools reject a per-connector revision mismatch before execution', async () => {
  const base: McpRuntime = { tools: [], permissions: new Map(), dispose: async () => {} }
  const catalog: ScheduledConnectorCatalog = { version: 1, connectors: [{ id: 'feishu', revision: 'saved-revision', authorization: { account: 'c'.repeat(64), remote: false }, tools: [{
    connectorId: 'feishu', kind: 'command', name: 'feishu_execute', label: 'Feishu execute', description: 'Execute', promptSnippet: 'Use Feishu.', commandKind: 'execute',
    parameters: { type: 'object', properties: { args: { type: 'array', items: { type: 'string' } } }, required: ['args'], additionalProperties: false },
  }] }] }
  let executed = false
  const runtime = attachConnectorTools(base, undefined, '.', { issue: async () => undefined,
    submit: async (_name: string, _operation: { identity: readonly unknown[] }, _signal: AbortSignal | undefined, invoke: () => Promise<{ text: string; isError: boolean }>) => invoke() }, undefined,
  catalog, async () => ({ revision: 'new-revision', servers: [], fetch, commands: [{ id: 'feishu', name: 'Feishu',
    instructions: { reference: '', schema: '', execute: '' }, reference: async () => '', schema: async () => ({ text: '', isError: false }),
    execute: async () => { executed = true; return { text: 'unexpected', isError: false } } }] }))
  const response = await runtime.tools[0]!.execute('mismatch', { args: ['im', 'send'] }, undefined)
  assert.equal(response.details.isError, true)
  assert.match(response.content[0]!.text, /版本不匹配/)
  assert.equal(executed, false)
  await runtime.dispose()
})
