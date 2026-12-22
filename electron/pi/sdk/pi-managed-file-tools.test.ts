import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { runtimeFileToolPolicy } from '../../runtime/file-tool-policy'
import { effectivePermissionPolicy } from '../../domain/arrangement-plan'
import { SCHEDULED_TEXT_DELIVERY_TOOL } from '../../domain/arrangement-delivery'
import { PDF_EXPORT_TOOL, SPREADSHEET_CONVERT_TOOL } from './pi-managed-file-tools'
import { exportSpreadsheetCopy } from '../../runtime/spreadsheet-reader'
import { queryXlsx } from '../../runtime/xlsx-analyzer'
import { managedFileTools, managedReadTools } from './pi-coding-agent-adapter'
import type { PiAgentSessionConfig } from './pi-agent-runtime'
import { selectedAttachmentOriginal } from '../../data/attachment-original'
import { evaluateToolCall } from '../../../pi-extension/guard'
import { workspaceXlsxEnabled, workspaceXlsxTool } from './pi-xlsx-tools'

async function fixture(t: TestContext) {
  const tmp = await mkdtemp(join(tmpdir(), 'csep-managed-file-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const root = await realpath(tmp)
  const workspaceDir = await mkdtemp(join(root, 'work-'))
  const config: PiAgentSessionConfig = {
    runId: 'run', modelId: 'model', gatewayUrl: '', agentDir: root, sessionDir: root, workspaceDir,
    getAccessToken: async () => '', authorizeTool: async () => false, toolPolicy: runtimeFileToolPolicy(undefined, workspaceDir),
  }
  return { root, workspaceDir, config }
}

function write(config: PiAgentSessionConfig) {
  const [tool] = managedFileTools(config)
  return (path: string, content: string, signal?: AbortSignal) => tool.execute('call', { path, content }, signal, undefined, {} as never)
}

test('spreadsheet tool forwards the format for authorized work files and rejects outside files', async t => {
  const { root, workspaceDir, config } = await fixture(t)
  const query = { operation: 'xlsx_inspect' } as const
  const bytes = '编号,金额\n001,10'
  await writeFile(join(workspaceDir, 'input.CSV'), bytes)
  await writeFile(join(root, 'outside.csv'), bytes)
  let calls = 0
  config.workspaceXlsx = async (input, operation, _signal, format) => {
    calls++
    assert.equal(format, 'csv')
    assert.equal(Buffer.from(input).toString(), bytes)
    assert.deepEqual(operation, query)
    return { ...query, sheets: [], visibleSheets: 0, omittedSheets: 0 }
  }
  const tool = workspaceXlsxTool(config)
  const run = (path: string) => tool.execute('call', { ...query, path }, undefined, undefined, {} as never)
  await run('input.CSV')
  await assert.rejects(run(join(root, 'outside.csv')), /File access denied/)
  await assert.rejects(run('input.pdf'), /supported spreadsheet/)
  assert.equal(calls, 1)
  const saved = effectivePermissionPolicy({ preset: 'full-local', approvalMode: 'auto-approve' })
  config.toolPolicy = runtimeFileToolPolicy(saved, workspaceDir, { desktopConversation: true, fullFileAccess: true })
  assert.equal(workspaceXlsxEnabled(config), true)
  await run(join(root, 'outside.csv'))
  config.toolPolicy = runtimeFileToolPolicy(saved, workspaceDir, { unattended: true, scheduledFullFileAccess: true })
  await run(join(root, 'outside.csv'))
  config.toolPolicy = { ...config.toolPolicy, allowedTools: ['write'] }
  await assert.rejects(run('input.CSV'), /unavailable/)
  assert.equal(calls, 3)
})

test('spreadsheet conversion saves a new editable workbook, registers it and preserves the source', async t => {
  const { root, workspaceDir, config } = await fixture(t)
  const source = 'ID,Amount\n001,42'
  await writeFile(join(workspaceDir, 'input.csv'), source)
  await writeFile(join(root, 'outside.csv'), source)
  const attachmentPath = join(root, 'attachment.blob')
  await writeFile(attachmentPath, source)
  config.toolPolicy = { ...config.toolPolicy!, readableAttachmentPaths: [attachmentPath],
    attachmentNamesByPath: new Map([[attachmentPath, 'attached.csv']]) }
  config.convertSpreadsheet = async (bytes, format) => exportSpreadsheetCopy(bytes, format)
  const registered: string[] = []
  config.registerWrittenFile = async path => { registered.push(path) }
  const tool = managedFileTools(config).find(tool => tool.name === SPREADSHEET_CONVERT_TOOL)!
  const convert = (source: string, path: string, signal?: AbortSignal) => tool.execute('call', { source, path }, signal, undefined, {} as never)
  await convert('input.csv', 'converted.xlsx')
  const exported = join(workspaceDir, 'converted.xlsx')
  const result = await queryXlsx(await readFile(exported), { operation: 'xlsx_read_range', sheet: 'Sheet1', range: 'A2:B2' })
  assert.equal(result.operation, 'xlsx_read_range')
  assert.deepEqual(result.cells.map(cell => cell.value), ['001', 42])
  assert.deepEqual(registered, [exported])
  assert.equal(await readFile(join(workspaceDir, 'input.csv'), 'utf8'), source)
  await assert.rejects(convert('input.csv', 'converted.xlsx'), /already exists/)
  await assert.rejects(convert(join(root, 'outside.csv'), 'other.xlsx'), /access denied/)
  const fromAttachment = join(workspaceDir, 'attached.xlsx')
  await convert(attachmentPath, 'attached.xlsx')
  assert.deepEqual(await readFile(fromAttachment), await readFile(exported))
  const controller = new AbortController()
  config.convertSpreadsheet = async (bytes, format) => {
    controller.abort()
    return exportSpreadsheetCopy(bytes, format)
  }
  await assert.rejects(convert(attachmentPath, 'cancelled.xlsx', controller.signal), { name: 'AbortError' })
  await assert.rejects(readFile(join(workspaceDir, 'cancelled.xlsx')), { code: 'ENOENT' })
  assert.deepEqual(registered, [exported, fromAttachment])
})

test('bare conversation filenames default to the artifact directory, not the workspace root', async t => {
  const { workspaceDir, config } = await fixture(t)
  const relativePath = '成果/test-task'
  config.toolPolicy = { ...config.toolPolicy!, conversationOutput: { status: 'retryable', relativePath } }
  assert.equal(evaluateToolCall('write', { path: 'report.txt' }, config.toolPolicy).allowed, true)
  await writeFile(join(workspaceDir, 'report.txt'), 'original')
  const save = write(config)
  const result = await save('report.txt', 'artifact')
  const actual = join(workspaceDir, relativePath, 'report.txt')
  assert.deepEqual(result.content, [{ type: 'text', text: `File saved: ${actual}` }])
  assert.equal(await readFile(actual, 'utf8'), 'artifact')
  assert.equal(await readFile(join(workspaceDir, 'report.txt'), 'utf8'), 'original')
  await save('./explicit.txt', 'explicit')
  assert.equal(await readFile(join(workspaceDir, 'explicit.txt'), 'utf8'), 'explicit')
  config.toolPolicy = { ...config.toolPolicy, conversationOutput: { status: 'unsafe', relativePath } }
  assert.equal(evaluateToolCall('write', { path: 'blocked.txt' }, config.toolPolicy).allowed, false)
  await assert.rejects(write(config)('blocked.txt', 'data'), /output folder is unavailable/)
  await assert.rejects(readFile(join(workspaceDir, 'blocked.txt')), { code: 'ENOENT' })
})

test('PDF export registers a new result and preserves a conflicting destination', async t => {
  const { root, workspaceDir, config } = await fixture(t)
  const relativePath = '成果/test-task'
  config.toolPolicy = { ...config.toolPolicy!, conversationOutput: { status: 'ready', relativePath } }
  const registered: string[] = []
  config.registerWrittenFile = async path => { registered.push(path) }
  const bytes = Buffer.from('generated PDF')
  const tool = managedFileTools(config, async (_markdown, title) => {
    if (title === 'race') await writeFile(join(workspaceDir, relativePath, 'race.pdf'), 'existing PDF')
    return { bytes, pages: 2 }
  }).find(tool => tool.name === PDF_EXPORT_TOOL)!
  const save = (path: string, signal?: AbortSignal) => tool.execute('call', { path, markdown: '# 报告' }, signal, undefined, {} as never)
  const path = join(workspaceDir, relativePath, '报告.pdf')
  const result = await save('报告.pdf')
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify({ path, pages: 2 }) }])
  assert.deepEqual(await readFile(path), bytes)
  await assert.rejects(save('报告.pdf'), /already exists/)
  await assert.rejects(save('race.pdf'), /already exists/)
  assert.equal(await readFile(join(workspaceDir, relativePath, 'race.pdf'), 'utf8'), 'existing PDF')
  await assert.rejects(save(join(root, 'outside.pdf')), /access denied/)
  await assert.rejects(save('cancelled.pdf', AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(registered, [path])
  assert.equal(managedFileTools({ ...config, toolPolicy: { ...config.toolPolicy, preset: 'read-only' } }).some(tool => tool.name === PDF_EXPORT_TOOL), false)
})

test('a new file at an explicit external destination requires confirmation and never falls back or overwrites', async t => {
  const { root, workspaceDir, config } = await fixture(t)
  const relativePath = '成果/test-task'
  config.toolPolicy = { ...config.toolPolicy!, allowExternalSaveAs: true, conversationOutput: { status: 'ready', relativePath } }
  const writes: Array<Parameters<NonNullable<PiAgentSessionConfig['registerWrittenFile']>>> = []
  config.registerWrittenFile = async (...args) => { writes.push(args) }
  const desktop = join(root, 'Desktop')
  await mkdir(desktop)
  const path = join(desktop, '未完成工作.txt')
  assert.equal(evaluateToolCall('write', { path }, config.toolPolicy).allowed, true)
  await assert.rejects(write(config)(path, 'denied'), /Save As was not confirmed/)
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  await assert.rejects(readFile(join(workspaceDir, relativePath, '未完成工作.txt')), { code: 'ENOENT' })
  assert.equal(writes.length, 0)

  const controller = new AbortController()
  const withApproval = (authorizeTool: PiAgentSessionConfig['authorizeTool']) => write({ ...config, authorizeTool })
  const confirm = (request: Parameters<PiAgentSessionConfig['authorizeTool']>[0]) => {
    assert.deepEqual(request, { toolName: 'file_save_as', input: { path } })
  }
  await assert.rejects(withApproval(async request => { confirm(request); controller.abort(); return true })(path, 'cancelled', controller.signal), { name: 'AbortError' })
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  const result = await withApproval(async request => { confirm(request); return true })(path, 'saved')
  assert.deepEqual(result.content, [{ type: 'text', text: `File saved: ${path}` }])
  assert.equal(await readFile(path, 'utf8'), 'saved')
  assert.equal(writes.length, 1)
  assert.equal(writes[0]?.[0], path)
  assert.equal(writes[0]?.[1]?.size, Buffer.byteLength('saved'))

  const raced = join(desktop, 'race.txt')
  await assert.rejects(withApproval(async request => {
    assert.deepEqual(request, { toolName: 'file_save_as', input: { path: raced } })
    await writeFile(raced, 'manual content')
    return true
  })(raced, 'attempt to replace'), { code: 'EEXIST' })
  assert.equal(await readFile(raced, 'utf8'), 'manual content')
  assert.equal(writes.length, 1)
  for (const policy of [{ ...config.toolPolicy, preset: 'read-only' as const }, { ...config.toolPolicy, unattended: true }, { ...config.toolPolicy, deniedPaths: [desktop] }]) {
    const denied = join(desktop, 'blocked.txt')
    assert.equal(evaluateToolCall('write', { path: denied }, policy).allowed, false)
    await assert.rejects(write({ ...config, toolPolicy: policy, authorizeTool: async () => assert.fail('unexpected approval') })(denied, 'blocked'), /access denied/)
    await assert.rejects(readFile(denied), { code: 'ENOENT' })
  }
  const nonConversation = join(desktop, 'no-conversation.txt')
  config.toolPolicy = { ...config.toolPolicy, allowExternalSaveAs: false }
  const needsOriginal = withApproval(async () => assert.fail('a missing external original must not request approval'))
  await assert.rejects(needsOriginal(nonConversation, 'blocked'), /Only existing files can be edited outside the workspace/)
  await assert.rejects(readFile(nonConversation), { code: 'ENOENT' })
  config.toolPolicy = { ...config.toolPolicy, allowExternalSaveAs: true }
  const granted = join(desktop, 'granted.txt')
  await write({ ...config, toolPolicy: { ...config.toolPolicy, fileAccess: 'local' }, authorizeTool: async () => assert.fail('unexpected approval') })(granted, 'local grant')
  assert.equal(await readFile(granted, 'utf8'), 'local grant')
})

test('unattended writes reject existing files, even identical bytes, and report the conflict without approval', async t => {
  const { workspaceDir, config } = await fixture(t)
  config.toolPolicy = runtimeFileToolPolicy(undefined, workspaceDir, { unattended: true })
  config.authorizeTool = async () => assert.fail('unexpected approval')
  const events: unknown[] = []
  config.reportPolicyEvent = (type, data) => { events.push({ type, data }) }
  const save = write(config), path = join(workspaceDir, '定时验收.md')
  await writeFile(path, 'original')
  for (const content of ['changed', 'original']) {
    await assert.rejects(save(path, content), /同名文件已存在/)
    assert.equal(await readFile(path, 'utf8'), 'original')
  }
  assert.deepEqual(events, Array(2).fill({ type: 'tool_call_blocked', data: { reason: 'scheduled-file-exists' } }))
  await save('new.md', 'draft')
  await save('new.md', 'final')
  assert.equal(await readFile(join(workspaceDir, 'new.md'), 'utf8'), 'final')
})

test('authorized unattended local access can read and edit outside, without granting shell or overwriting workspace originals', async t => {
  const { root, workspaceDir, config } = await fixture(t)
  const saved = effectivePermissionPolicy({ preset: 'full-local', approvalMode: 'auto-approve' })
  const workspaceOnly = runtimeFileToolPolicy(saved, workspaceDir, { unattended: true, fullFileAccess: true })
  const policy = runtimeFileToolPolicy(saved, workspaceDir, { unattended: true, scheduledFullFileAccess: true })
  const source = join(root, 'source.txt')
  await writeFile(source, 'original')
  assert.equal(evaluateToolCall('read', { path: source }, workspaceOnly).allowed, false)
  assert.equal(evaluateToolCall('read', { path: source }, policy).allowed, true)
  assert.equal(evaluateToolCall('bash', { command: 'echo hello' }, policy).allowed, false)
  const secret = join(root, '.env')
  await writeFile(secret, 'private')
  assert.equal(evaluateToolCall('read', { path: secret }, policy).allowed, false)
  config.toolPolicy = policy
  config.authorizeTool = async () => assert.fail('unexpected approval')
  const [read] = managedReadTools(config)
  const result = await read.execute('read', { path: source }, undefined, undefined, {} as never)
  assert.match(JSON.stringify(result.content), /original/)
  const [, edit] = managedFileTools(config)
  await edit.execute('edit', { path: source, edits: [{ oldText: 'original', newText: 'updated' }] }, undefined, undefined, {} as never)
  assert.equal(await readFile(source, 'utf8'), 'updated')
  await assert.rejects(write(config)(source, 'overwrite'), /同名文件已存在/)
  await writeFile(join(workspaceDir, 'existing.txt'), 'keep')
  await assert.rejects(edit.execute('edit', { path: 'existing.txt', edits: [{ oldText: 'keep', newText: 'changed' }] }, undefined, undefined, {} as never), /同名文件已存在/)
  assert.equal(await readFile(join(workspaceDir, 'existing.txt'), 'utf8'), 'keep')
  const publication = join(root, 'output')
  await mkdir(publication)
  const published = join(publication, 'report.txt')
  config.toolPolicy = { ...policy, scheduledPublicationDirectory: publication }
  assert.equal(evaluateToolCall('write', { path: published }, config.toolPolicy).allowed, false)
  await assert.rejects(write(config)(published, 'bypass publication'), /access denied/)
})

test('scheduled text delivery resolves only the current node’s ID to its planned relative path', async t => {
  const { root, workspaceDir, config } = await fixture(t)
  const relativePath = 'reports/测试.txt'
  config.toolPolicy = runtimeFileToolPolicy(undefined, workspaceDir, { unattended: true })
  config.scheduledTextDeliverables = [{ id: 'report', path: relativePath }]
  config.authorizeTool = async () => assert.fail('scheduled workspace creation must not ask for approval')
  const parentPath = join(root, '测试.txt')
  await writeFile(parentPath, 'parent content')
  const [, , tool] = managedFileTools(config)
  assert.ok(tool)
  const save = (input: unknown, signal?: AbortSignal) => tool.execute('call', input as never, signal, undefined, {} as never)
  await assert.rejects(save({ deliverableId: 'other-node', content: 'unauthorized' }), /不可通过文本保存工具/)
  await assert.rejects(save({ deliverableId: 'report', content: 'override', path: parentPath }), /不要提供文件路径/)
  await assert.rejects(save({ deliverableId: 'report', content: 'cancelled' }, AbortSignal.abort()), { name: 'AbortError' })
  await assert.rejects(readFile(join(workspaceDir, relativePath)), { code: 'ENOENT' })
  const result = await save({ deliverableId: 'report', content: '测试' })
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify({ deliverableId: 'report', path: relativePath }) }])
  assert.equal(await readFile(join(workspaceDir, relativePath), 'utf8'), '测试')
  assert.equal(await readFile(parentPath, 'utf8'), 'parent content')
  for (const policy of [{ ...config.toolPolicy, unattended: false }, { ...config.toolPolicy, preset: 'read-only' as const },
    { ...config.toolPolicy, allowedTools: ['read'] }, { ...config.toolPolicy, workspaceDir: root }]) {
    assert.equal(managedFileTools({ ...config, toolPolicy: policy }).some(tool => tool.name === SCHEDULED_TEXT_DELIVERY_TOOL), false)
  }
  assert.equal(managedFileTools({ ...config, disableTools: true }).some(tool => tool.name === SCHEDULED_TEXT_DELIVERY_TOOL), false)
})

test('scheduled text delivery keeps the existing no-overwrite and content checks', async t => {
  const { workspaceDir, config } = await fixture(t)
  config.toolPolicy = runtimeFileToolPolicy(undefined, workspaceDir, { unattended: true })
  config.scheduledTextDeliverables = [{ id: 'existing', path: 'existing.txt' }, { id: 'empty', path: 'blank.txt', contentPolicy: 'empty' },
    { id: 'invalid', path: '../escaped.txt' }, { id: 'binary', path: 'report.docx' }]
  const [, , tool] = managedFileTools(config)
  assert.ok(tool)
  const save = (deliverableId: string, content: string) => tool.execute('call', { deliverableId, content }, undefined, undefined, {} as never)
  await writeFile(join(workspaceDir, 'existing.txt'), 'original')
  await assert.rejects(save('existing', 'new content'), /同名文件已存在/)
  assert.equal(await readFile(join(workspaceDir, 'existing.txt'), 'utf8'), 'original')
  await assert.rejects(save('empty', '\n'), /0 字节/)
  await save('empty', '')
  assert.equal((await readFile(join(workspaceDir, 'blank.txt'))).length, 0)
  await assert.rejects(save('invalid', 'escape'), /不可通过文本保存工具/)
  await assert.rejects(save('binary', 'wrong format'), /不可通过文本保存工具/)
})

async function scheduledWriteFixture(t: TestContext) {
  const { workspaceDir, config } = await fixture(t)
  const relativePath = 'reports/测试.txt'
  const path = join(workspaceDir, relativePath)
  config.toolPolicy = runtimeFileToolPolicy(undefined, workspaceDir, { unattended: true })
  config.scheduledTextDeliverables = [{ id: 'report', path: relativePath }]
  config.authorizeTool = async () => assert.fail('unexpected approval')
  const conflicts: unknown[] = []
  config.reportPolicyEvent = (type, data) => { conflicts.push({ type, data }) }
  const [legacy, , planned] = managedFileTools(config)
  assert.ok(planned)
  return { config, path, relativePath, conflicts,
    save: (content: string, signal?: AbortSignal) => planned.execute('planned', { deliverableId: 'report', content }, signal, undefined, {} as never),
    legacySave: (content: string) => legacy.execute('legacy', { path, content }, undefined, undefined, {} as never),
  }
}

test('parallel scheduled and legacy writes of identical bytes save and register once', async t => {
  const { config, path, relativePath, conflicts, save, legacySave } = await scheduledWriteFixture(t)
  const registered: string[] = []
  config.registerWrittenFile = async written => { registered.push(written) }
  const content = '完整文本\n'
  const [planned, legacy] = await Promise.all([save(content), legacySave(content)])
  assert.deepEqual(planned.content, [{ type: 'text', text: JSON.stringify({ deliverableId: 'report', path: relativePath }) }])
  assert.deepEqual(legacy.content, [{ type: 'text', text: `File saved: ${path}` }])
  assert.equal(await readFile(path, 'utf8'), content)
  assert.deepEqual(registered, [path])
  assert.deepEqual(conflicts, [])
})

test('parallel writes of different bytes remain a scheduled conflict', async t => {
  const { config, path, conflicts, save } = await scheduledWriteFixture(t)
  const registered: string[] = []
  config.registerWrittenFile = async written => { registered.push(written) }
  const first = save('first')
  await Promise.all([first, assert.rejects(save('second'), /同名文件已存在/)])
  assert.equal(await readFile(path, 'utf8'), 'first')
  assert.deepEqual(registered, [path])
  assert.deepEqual(conflicts, [{ type: 'tool_call_blocked', data: { reason: 'scheduled-file-exists' } }])
})

for (const outcome of ['cancelled', 'registration failed', 'file replaced'] as const) {
  test(`an in-flight scheduled duplicate cannot reuse a ${outcome} write`, async t => {
    const { config, path, conflicts, save } = await scheduledWriteFixture(t)
    let started!: () => void
    let release!: () => void
    const registering = new Promise<void>(resolve => { started = resolve })
    const finishRegistration = new Promise<void>(resolve => { release = resolve })
    const failure = new Error('registration failed')
    config.registerWrittenFile = async () => {
      started()
      await finishRegistration
      if (outcome === 'registration failed') throw failure
    }
    const first = save('same')
    const firstSettled = outcome === 'registration failed' ? assert.rejects(first, failure) : first
    await Promise.race([registering, first])
    const controller = new AbortController()
    const duplicate = save('same', controller.signal)
    const duplicateRejected = assert.rejects(duplicate, outcome === 'registration failed' ? failure
      : outcome === 'cancelled' ? { name: 'AbortError' } : /同名文件已存在/)
    try {
      if (outcome === 'cancelled') controller.abort()
      if (outcome === 'file replaced') {
        await rename(path, path + '.old')
        await writeFile(path, 'same')
      }
    } finally { release() }
    await Promise.all([firstSettled, duplicateRejected])
    if (outcome === 'registration failed') await assert.rejects(save('same'), /同名文件已存在/)
    assert.deepEqual(conflicts, outcome === 'cancelled' ? [] : [{ type: 'tool_call_blocked', data: { reason: 'scheduled-file-exists' } }])
  })
}

test('workspace-edit can directly create and update files across runs', async t => {
  const { workspaceDir, config } = await fixture(t)
  config.authorizeTool = async () => assert.fail('workspace file writes must not require approval')
  const save = write(config)
  await save('new.txt', 'first')
  await save('new.txt', 'second')
  await write(config)('new.txt', 'later run')
  const [, edit] = managedFileTools(config)
  await edit.execute('call', { path: 'new.txt', edits: [{ oldText: 'later run', newText: 'edited' }] }, undefined, undefined, {} as never)
  assert.equal(await readFile(join(workspaceDir, 'new.txt'), 'utf8'), 'edited')
  const readOnly = { ...config, toolPolicy: { ...config.toolPolicy!, preset: 'read-only' as const } }
  await assert.rejects(write(readOnly)('new.txt', 'blocked'), /access denied/)
  assert.equal(await readFile(join(workspaceDir, 'new.txt'), 'utf8'), 'edited')
})

for (const operation of ['write', 'edit'] as const) {
  test(`external ${operation} requests only one write approval and never writes on denial`, async t => {
    const { root, config } = await fixture(t)
    const path = join(root, 'original.md')
    const before = operation === 'edit' ? 'private context\nbefore' : 'before'
    await writeFile(path, before)
    const approvals: Parameters<PiAgentSessionConfig['authorizeTool']>[0][] = []
    let approved = false
    const [writeTool, editTool] = managedFileTools({ ...config, authorizeTool: async request => {
      approvals.push(request)
      assert.equal(await readFile(path, 'utf8'), before)
      return approved
    } })
    const change = () => operation === 'write'
      ? writeTool.execute('call', { path, content: 'after' }, undefined, undefined, {} as never)
      : editTool.execute('call', { path, edits: [{ oldText: 'before', newText: 'after' }] }, undefined, undefined, {} as never)
    const expected = { toolName: 'file_edit_once', input: { path, before: 'before', after: 'after' } }
    await assert.rejects(change(), /not approved/)
    assert.deepEqual(approvals.splice(0), [expected])
    assert.equal(await readFile(path, 'utf8'), before)
    approved = true
    const result = await change()
    assert.deepEqual(approvals, [expected])
    assert.equal(result.details, undefined)
    assert.equal(await readFile(path, 'utf8'), operation === 'edit' ? 'private context\nafter' : 'after')
  })
}

test('an unapproved external edit cannot test whether the source contains a proposed fragment', async t => {
  const { root, config } = await fixture(t)
  const path = join(root, 'original.md')
  await writeFile(path, 'private context')
  const [, edit] = managedFileTools({ ...config, authorizeTool: async request => {
    assert.deepEqual(request, { toolName: 'file_edit_once', input: { path, before: 'wrong guess', after: 'replacement' } })
    return false
  } })
  await assert.rejects(edit.execute('call', { path, edits: [{ oldText: 'wrong guess', newText: 'replacement' }] }, undefined, undefined, {} as never), /File change was not approved/)
  assert.equal(await readFile(path, 'utf8'), 'private context')
})

test('an external original changed while waiting for approval is not overwritten', async t => {
  const { root, config } = await fixture(t)
  const path = join(root, 'original.md')
  await writeFile(path, 'before')
  const [, edit] = managedFileTools({ ...config, authorizeTool: async request => {
    assert.equal(request.toolName, 'file_edit_once')
    await writeFile(path, 'manual edit')
    return true
  } })
  await assert.rejects(edit.execute('call', { path, edits: [{ oldText: 'before', newText: 'after' }] }, undefined, undefined, {} as never), /File changed/)
  assert.equal(await readFile(path, 'utf8'), 'manual edit')
})

test('an expired, cancelled or stale file approval does not write', async t => {
  const { root, config } = await fixture(t)
  const path = join(root, 'original.txt')
  await writeFile(path, 'before')
  await assert.rejects(write(config)(path, 'expired'), /not approved/)
  const controller = new AbortController()
  await assert.rejects(write({ ...config, authorizeTool: async () => { controller.abort(); return true } })(path, 'cancelled', controller.signal), { name: 'AbortError' })
  assert.equal(await readFile(path, 'utf8'), 'before')
  await assert.rejects(write({ ...config, authorizeTool: async () => { await writeFile(path, 'manual edit'); return true } })(path, 'stale'), /File changed/)
  assert.equal(await readFile(path, 'utf8'), 'manual edit')
})

test('a shared WeChat turn can create and update workspace text without approvals across turns', async t => {
  const { root, workspaceDir, config } = await fixture(t)
  const controller = new AbortController()
  const bound: PiAgentSessionConfig = { ...config, isolatedWorkspace: {
    signal: controller.signal, assertCurrent: () => controller.signal.throwIfAborted(), allowWorkspaceWritesWithoutApproval: true,
  }, authorizeTool: async () => assert.fail('workspace writes should not request approval') }
  const path = join(workspaceDir, 'wechat-check.md')
  await write(bound)('wechat-check.md', '微信联调成功')
  assert.equal(await readFile(path, 'utf8'), '微信联调成功')
  const [save, edit] = managedFileTools(bound)
  await edit.execute('call', { path, edits: [{ oldText: '微信联调成功', newText: '已编辑' }] }, undefined, undefined, {} as never)
  assert.equal(await readFile(path, 'utf8'), '已编辑')
  await save.execute('call', { path, content: '已覆盖' }, undefined, undefined, {} as never)
  assert.equal(await readFile(path, 'utf8'), '已覆盖')
  const outside = join(root, 'outside.md')
  await writeFile(outside, 'outside original')
  await assert.rejects(write(bound)('../outside.md', 'outside'), /access denied/)
  assert.equal(await readFile(outside, 'utf8'), 'outside original')
  await assert.rejects(write(bound)('.git/config', 'protected'), /access denied/)
  await assert.rejects(write(bound)('.env', 'protected'), /access denied/)
  controller.abort()
  await assert.rejects(write(bound)(path, 'revoked'), { name: 'AbortError' })
  assert.equal(await readFile(path, 'utf8'), '已覆盖')
  await assert.rejects(write(bound)('new-folder/revoked.md', 'revoked'), { name: 'AbortError' })
  await assert.rejects(readFile(join(workspaceDir, 'new-folder', 'revoked.md')), { code: 'ENOENT' })
})

test('a shared WeChat overwrite rechecks the binding immediately before commit', async t => {
  const { workspaceDir, config } = await fixture(t)
  const controller = new AbortController()
  let checks = 0
  const path = join(workspaceDir, 'existing.md')
  await writeFile(path, 'before')
  const save = write({ ...config,
    assertToolCurrent() { if (++checks === 2) controller.abort(); controller.signal.throwIfAborted() },
    authorizeTool: async () => assert.fail('workspace writes must not require approval'),
  })
  await assert.rejects(save(path, 'after'), { name: 'AbortError' })
  assert.equal(await readFile(path, 'utf8'), 'before')
})

test('isolated sessions still require write approval unless explicitly enabled', async t => {
  const { workspaceDir, config } = await fixture(t)
  const { signal } = new AbortController()
  const save = write({ ...config, isolatedWorkspace: { signal, assertCurrent: () => signal.throwIfAborted() } })
  await assert.rejects(save('new.md', 'test'), /File creation was not approved/)
  await assert.rejects(readFile(join(workspaceDir, 'new.md')), { code: 'ENOENT' })
  const existing = join(workspaceDir, 'existing.md')
  await writeFile(existing, 'before')
  await assert.rejects(save(existing, 'after'), /File change was not approved/)
  assert.equal(await readFile(existing, 'utf8'), 'before')
})

test('a bound original skips the picker but does not skip change approval or accept a replacement', async t => {
  const { root, config } = await fixture(t)
  const path = join(root, 'selected.md')
  await writeFile(path, 'before')
  const binding = (await selectedAttachmentOriginal(path))!
  const permissions = { ...config.toolPolicy!, originalFiles: new Map([['@original/attachment', binding]]) }
  const calls: string[] = []
  const save = write({ ...config, toolPolicy: permissions, authorizeTool: async request => { calls.push(request.toolName); return true } })
  await save('@original/attachment', 'after')
  assert.deepEqual(calls, ['file_edit_once'])
  assert.equal(await readFile(path, 'utf8'), 'after')
  await assert.rejects(save('@original/attachment', 'stale identity'), /original changed/)
})

for (const operation of ['write', 'edit'] as const) {
  test(`full local ${operation} of a bound original skips approval but still checks file identity`, async t => {
    const { root, config } = await fixture(t)
    const path = join(root, 'selected.md')
    await writeFile(path, 'before')
    const binding = (await selectedAttachmentOriginal(path))!
    const alias = '@original/attachment'
    const [writeTool, editTool] = managedFileTools({
      ...config, toolPolicy: { ...config.toolPolicy!, fileAccess: 'local', originalFiles: new Map([[alias, binding]]) },
      authorizeTool: async () => assert.fail('full local file edits do not require separate approval'),
    })
    const change = (oldText: string, newText: string) => operation === 'write'
      ? writeTool.execute('call', { path: alias, content: newText }, undefined, undefined, {} as never)
      : editTool.execute('call', { path: alias, edits: [{ oldText, newText }] }, undefined, undefined, {} as never)
    await change('before', 'after')
    assert.equal(await readFile(path, 'utf8'), 'after')
    await assert.rejects(change('after', 'unsafe replacement'), /original changed/)
    assert.equal(await readFile(path, 'utf8'), 'after')
  })
}

test('reading an external file by absolute path does not request approval before its one-time edit', async t => {
  const { root, config } = await fixture(t)
  const path = join(root, 'original.txt')
  await writeFile(path, 'before')
  const approvals: Parameters<PiAgentSessionConfig['authorizeTool']>[0][] = []
  config.authorizeTool = async request => { approvals.push(request); return true }
  const [read] = managedReadTools(config)
  const [, edit] = managedFileTools(config)
  const result = await read.execute('call', { path }, undefined, undefined, {} as never)
  assert.deepEqual(result.content, [{ type: 'text', text: 'before' }])
  assert.deepEqual(approvals, [])
  await edit.execute('call', { path, edits: [{ oldText: 'before', newText: 'after' }] }, undefined, undefined, {} as never)
  assert.deepEqual(approvals, [{ toolName: 'file_edit_once', input: { path, before: 'before', after: 'after' } }])
  assert.equal(await readFile(path, 'utf8'), 'after')
})

test('direct external reads retain path protections and do not grant directory access', async t => {
  const { root, workspaceDir, config } = await fixture(t)
  const policy = config.toolPolicy!
  const path = join(root, 'original.txt')
  const protectedPath = join(root, '.env')
  await writeFile(path, 'outside')
  await writeFile(protectedPath, 'protected')
  const authorizeTool = async () => assert.fail('reads must not request file selection')
  const [read, ls] = managedReadTools({ ...config, authorizeTool })
  for (const blocked of [root, protectedPath, '../original.txt']) {
    await assert.rejects(read.execute('call', { path: blocked }, undefined, undefined, {} as never), /access denied|Unsupported file/)
  }
  assert.equal(config.toolPolicy?.fileAccess, 'workspace')
  assert.equal(evaluateToolCall('ls', { path: root }, policy).allowed, false)
  await assert.rejects(ls.execute('call', { path: root }, undefined, undefined, {} as never), /Path not found/)
  for (const toolPolicy of [{ ...policy, unattended: true }, { ...policy, deniedPaths: [path] }, { ...policy, allowedPaths: [workspaceDir] }]) {
    assert.equal(evaluateToolCall('read', { path }, toolPolicy).allowed, false)
    const [restrictedRead] = managedReadTools({ ...config, toolPolicy, authorizeTool })
    await assert.rejects(restrictedRead.execute('call', { path }, undefined, undefined, {} as never), /access denied/)
  }
})

test('managed recursive search omits protected matches', async t => {
  const { workspaceDir, config } = await fixture(t)
  await writeFile(join(workspaceDir, '.env'), 'test-token hidden')
  await writeFile(join(workspaceDir, 'visible.txt'), 'test-token visible')
  const grep = managedReadTools(config).find(tool => tool.name === 'grep')!
  const result = await grep.execute('call', { pattern: 'test-token' } as never, undefined, undefined, {} as never)
  assert.match(JSON.stringify(result.content), /visible\.txt/)
  assert.doesNotMatch(JSON.stringify(result.content), /hidden|\.env/)
})

test('write saves NUL bytes verbatim and enforces the actual UTF-8 byte limit', async t => {
  const { workspaceDir, config } = await fixture(t)
  const save = write(config)
  const body = '\u754c'.repeat(43690) + '\0!'
  assert.equal(Buffer.byteLength(body), 128 * 1024)
  await save('report.txt', body)
  assert.deepEqual(await readFile(join(workspaceDir, 'report.txt')), Buffer.from(body))
  await assert.rejects(save('report.txt', body + '!'), /Text output exceeds the 128 KiB limit.*run_python.*authorized new path/)
  assert.deepEqual(await readFile(join(workspaceDir, 'report.txt')), Buffer.from(body))
  await save('report.txt', 'after\0')
  assert.deepEqual(await readFile(join(workspaceDir, 'report.txt')), Buffer.from('after\0'))
  await assert.rejects(save('report.xlsx', 'plain text'), /only support UTF-8 text formats/)
  await writeFile(join(workspaceDir, 'invalid.txt'), Buffer.from([255]))
  await assert.rejects(save('invalid.txt', 'replacement'), /not valid UTF-8/)
  const edit = managedFileTools(config)[1]!
  const change = (path: string, newText: string) => edit.execute('call', { path, edits: [{ oldText: 'after', newText }] }, undefined, undefined, {} as never)
  await assert.rejects(change('report.txt', 'new'), /do not support NUL/)
  await save('report.txt', 'after')
  await assert.rejects(change('report.txt', 'new\0'), /do not support NUL/)
})
