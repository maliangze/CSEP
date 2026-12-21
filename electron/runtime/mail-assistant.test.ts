import * as assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createServer } from 'node:net'
import { ImapFlow } from 'imapflow'
import { zipSync } from 'fflate'
import nodemailer from 'nodemailer'
import type { SendMailOptions } from 'nodemailer'
import { simpleParser } from 'mailparser'
import { MAIL_ATTACHMENT_MAX_BYTES, type MailAttachment } from '../../src/shared/mail-assistant'
import type { ToolPolicy } from '../../pi-extension/guard'
import type { ScheduledConnectorCatalog, ScheduledDefinition, ScheduledDeliveryReceipt, ScheduledOccurrence, ScheduledSnapshot } from '../../src/shared/scheduled-tasks'
import type { ScheduledToolExecution } from '../domain/connectors'
import type { ScheduledRepository } from '../data/scheduled-task-store'
import { ScheduledOperations } from '../service/scheduled-operations'
import { ConnectorStore } from '../data/connector-store'
import { ScopePath } from '../data/scope-path'
import { attachConnectorTools } from '../pi/sdk/pi-connector-tools'
import { toolApprovalSummaryMessage } from '../../src/shared/tool-approval'
import { MailApi, MailError } from './mail-assistant-api'
import { mailRequest, mailSchema } from './mail-assistant-command'
import { mailAssistantFileReader } from './mail-assistant-files'
import { MailAssistantWorkspaceRuntime } from './mail-assistant-workspace'

const owner = { enterpriseId: 'e', memberId: 'm' }
const credentials = { email: 'test@163.com', authorizationCode: 'fixture-private-code' }
const send = { args: ['message', 'send', '--json', JSON.stringify({ to: ['recipient@example.com'], subject: 'Hello', text: 'Message body' })] }
const argv = (method: string, data: unknown): string[] => [...method.split('.'), '--json', JSON.stringify(data)]

test('scheduled mail deduplicates attachment copies within one occurrence and sends in later ones', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'csep-mail-replay-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const firstPath = join(root, 'first.txt')
  const copyPath = join(root, 'copy.txt')
  await writeFile(firstPath, 'first content')
  await writeFile(copyPath, 'first content')
  let record: unknown
  let calls = 0
  let uncertain = true
  const runtime = new MailAssistantWorkspaceRuntime({ currentScope: () => owner,
    store: { read: async () => record, write: async (_scope, value) => { record = value } },
    api: { verify: async () => {}, execute: async () => { calls++; if (uncertain) throw new MailError('uncertain', 'timeout'); return {} } },
  })
  t.after(() => runtime.cancel())
  await runtime.connect(owner, credentials)
  const command = (await runtime.binding(owner))!.commands![0]
  const files = mailAssistantFileReader(root, { workspaceDir: root, fileAccess: 'workspace', unattended: true,
    allowedTools: ['read'], allowedPaths: [], deniedPaths: [], commandPolicy: 'disabled', approvalMode: 'confirm-each' })
  const inspect = async (path: string): Promise<MailAttachment> => JSON.parse((await command.execute(argv('attachment.inspect', { path }), root, undefined, undefined, undefined, files)).text) as MailAttachment
  const first = await inspect(firstPath)
  const copy = { ...await inspect(copyPath), filename: first.filename }
  const input = { goal: 'Send report' } as ScheduledOccurrence['input']
  const definition = { id: 'schedule', revision: 1, pausedAt: null, input } as ScheduledDefinition
  const snapshot: ScheduledSnapshot = { definitions: [definition], occurrences: [] }
  const repository: ScheduledRepository = { read: async () => structuredClone(snapshot), update: async (_scope, mutate) => mutate(snapshot) }
  const operations = new ScheduledOperations(repository, () => owner)
  const submit = (id: string, attachment: MailAttachment, method = 'message.send') => {
    if (!snapshot.occurrences.some(item => item.id === id)) snapshot.occurrences.push({ id, definitionId: definition.id, taskId: id, revision: 1, input, status: 'running', stopReason: null } as ScheduledOccurrence)
    const run = operations.bind(owner, { definitionId: definition.id, occurrenceId: id }, id, `${id}:1`)
    const args = argv(method, { to: ['recipient@example.com'], text: 'Body', attachments: [attachment],
      ...(method === 'message.send' ? { subject: 'Report' } : { uid: 1, uid_validity: '7' }) })
    return run.submit('mail_assistant_execute', command.scheduledOperation!(args)!, undefined, () => command.execute(args, root, undefined, true, undefined, files))
  }
  assert.equal((await submit('first', first)).executionUncertain, true)
  assert.equal((await submit('first', copy)).executionUncertain, true)
  assert.equal(calls, 1)
  uncertain = false
  assert.equal((await submit('copy', copy)).isError, false)
  assert.equal((await submit('copy', first)).isError, false)
  assert.equal(calls, 2)
  await writeFile(copyPath, 'other content')
  const changed = { ...await inspect(copyPath), filename: first.filename }
  uncertain = false
  assert.equal((await submit('changed', changed)).isError, false)
  assert.equal(calls, 3)
  uncertain = true
  assert.equal((await submit('reply', changed, 'message.reply')).executionUncertain, true)
  assert.equal((await submit('reply', changed, 'message.reply')).executionUncertain, true)
  uncertain = false
  assert.equal((await submit('reply-repeat', changed, 'message.reply')).isError, false)
  assert.equal(calls, 5)

  // The old copy no longer matches the inspected hash. Only the corrected path may dispatch.
  assert.equal((await submit('corrected', copy)).notExecuted, true)
  assert.equal(calls, 5)
  assert.equal((await submit('corrected', first)).isError, false)
  assert.equal((await submit('corrected', copy)).isError, false)
  assert.equal(calls, 6)
  assert.deepEqual(snapshot.occurrences.at(-1)?.operations?.map(item => item.status), ['not-executed', 'succeeded'])
})

test('mail attachments reject excess bytes, excessive counts and Nodemailer overrides', () => {
  const file = { path: 'report.pdf', filename: 'report.pdf', size: 1, sha256: 'a'.repeat(64) }
  const data = { to: ['recipient@example.com'], subject: 'Report', text: 'Body' }
  for (const attachments of [[], Array(11).fill(file), [{ ...file, size: MAIL_ATTACHMENT_MAX_BYTES + 1 }],
    [{ ...file, size: MAIL_ATTACHMENT_MAX_BYTES }, file], [{ ...file, filename: 'bad\r\nBcc: x' }],
    [{ ...file, filename: '../secret' }], [{ ...file, sha256: 'bad' }], [{ ...file, content: 'override' }],
    [{ ...file, href: 'https://example.com/file' }]]) {
    assert.throws(() => mailRequest(argv('message.send', { ...data, attachments })))
    assert.throws(() => mailRequest(argv('message.reply', { to: data.to, text: data.text, uid: 1, uid_validity: '1', attachments })))
  }
  assert.doesNotThrow(() => JSON.parse(mailSchema('message.send')))
  assert.match(mailSchema('attachment'), /attachment.inspect/)
})

test('mail reader enforces task scopes, denied paths, snapshot grants, links and size limits', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'csep-mail-files-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  await writeFile(join(workspace, 'report.txt'), 'report')
  const outside = join(root, 'outside.txt')
  await writeFile(outside, 'outside')
  const policy: ToolPolicy = { workspaceDir: workspace, preset: 'workspace-edit', fileAccess: 'workspace', allowedTools: ['read'],
    allowedPaths: [], deniedPaths: [], commandPolicy: 'disabled', approvalMode: 'confirm-each' }
  const signal = AbortSignal.timeout(10000)
  const reader = (overrides: Partial<ToolPolicy> = {}) => mailAssistantFileReader(workspace, { ...policy, ...overrides })
  assert.equal((await reader().read('report.txt', 20, signal)).bytes.toString(), 'report')
  for (const [path, overrides] of [
    [outside, {}], ['../outside.txt', {}], ['report.txt', { deniedPaths: ['report.txt'] }],
    ['report.txt', { allowedPaths: ['other'] }], ['report.txt', { allowedTools: [] }], ['.', {}],
  ] as [string, Partial<ToolPolicy>][]) await assert.rejects(reader(overrides).read(path, 20, signal), /附件不可读取/)
  await assert.rejects(reader().read('report.txt', 5, signal), /附件不可读取/)
  await assert.rejects(mailAssistantFileReader(workspace, undefined).read('report.txt', 20, signal), /附件不可读取/)
  assert.equal((await reader({ readableAttachmentPaths: [outside] }).read(outside, 20, signal)).bytes.toString(), 'outside')
  assert.equal((await reader({ readableDeliveryPaths: [outside] }).read(outside, 20, signal)).bytes.toString(), 'outside')
  await assert.rejects(reader({ readableAttachmentPaths: [outside], deniedPaths: [outside] }).read(outside, 20, signal))
  await link(outside, join(workspace, 'hardlink.txt'))
  await assert.rejects(reader().read('hardlink.txt', 20, signal))
  const other = join(root, 'other')
  await mkdir(other)
  await writeFile(join(other, 'secret.txt'), 'secret')
  await symlink(other, join(workspace, 'junction'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(reader().read('junction/secret.txt', 20, signal))
  await writeFile(join(workspace, 'large.bin'), '')
  await truncate(join(workspace, 'large.bin'), MAIL_ATTACHMENT_MAX_BYTES + 1)
  await assert.rejects(reader().read('large.bin', MAIL_ATTACHMENT_MAX_BYTES, signal))
  const cancelled = new AbortController(); cancelled.abort()
  await assert.rejects(reader().read('report.txt', 20, cancelled.signal), { name: 'AbortError' })
})

test('mail send and reply compile verified buffers into MIME without forwarding local paths', async () => {
  const mime = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix', disableFileAccess: true, disableUrlAccess: true })
  const messages: Buffer[] = []
  const original = Buffer.from('From: recipient@example.com\r\nTo: test@163.com\r\nMessage-ID: <original@example.com>\r\nSubject: Report\r\n\r\nOriginal body')
  const api = new MailApi({
    imap: () => Object.assign(new ImapFlow({ logger: false }), {
      connect: async () => {}, mailboxOpen: async () => ({ uidValidity: 7n, exists: 1 }),
      fetchOne: async (_uid: number, fields: { source?: unknown }) => fields.source ? { uid: 1, source: original } :
        { uid: 1, size: original.length, envelope: { from: [{ address: 'recipient@example.com' }] } },
    }),
    smtp: () => Object.assign(nodemailer.createTransport({ host: 'smtp.example.com' }), {
      sendMail: async (options: SendMailOptions) => {
        assert.equal(options.disableFileAccess, true)
        assert.equal(options.disableUrlAccess, true)
        assert.doesNotMatch(JSON.stringify(options.attachments), /local-only/)
        const compiled = await mime.sendMail(options)
        assert.ok(Buffer.isBuffer(compiled.message))
        messages.push(compiled.message)
        return { messageId: compiled.messageId, accepted: ['recipient@example.com'], rejected: [] }
      },
    }),
  })
  const content = Buffer.from('附件内容\0binary')
  const descriptor = { path: '/local-only/report.txt', filename: '报告.txt', size: content.length, sha256: createHash('sha256').update(content).digest('hex') }
  const sendData = { to: ['recipient@example.com'], subject: 'Report', text: 'Body', attachments: [descriptor] }
  const signal = AbortSignal.timeout(10000)
  await assert.rejects(api.execute(credentials, mailRequest(argv('message.send', sendData)), signal), /附件未经验证/)
  for (const [method, data] of [['message.send', sendData], ['message.reply', { ...sendData, subject: undefined, uid: 1, uid_validity: '7' }]] as const) {
    const result = await api.execute(credentials, mailRequest(argv(method, data)), signal, [{ filename: descriptor.filename, content }])
    assert.equal((result as { status: string }).status, 'submitted')
    const parsed = await simpleParser(messages.at(-1)!)
    assert.equal(parsed.attachments[0].filename, '报告.txt')
    assert.deepEqual(parsed.attachments[0].content, content)
    assert.equal(parsed.text?.trim(), 'Body')
    if (method === 'message.reply') assert.equal(parsed.inReplyTo, '<original@example.com>')
  }
  assert.equal(messages.length, 2)
})

test('forward uses the original Excel bytes after a short IMAP range, without local file access or inherited recipients', async t => {
  const mime = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' })
  const filename = 'excel表格分析功能测试.xlsx'
  const content = Buffer.alloc(2 * 1024 * 1024, 0xbc)
  const original = (await mime.sendMail({
    from: 'author@example.com', to: credentials.email, cc: 'private@example.com', replyTo: 'reply@example.com',
    subject: filename, text: '请查收表格', attachments: [{ filename, content }],
  })).message
  assert.ok(Buffer.isBuffer(original))
  const sources: unknown[] = []
  const sent: Buffer[] = []
  let mode: 'normal' | 'short' | 'wrong-uid' | 'offline' | 'uncertain' = 'normal'
  const api = new MailApi({
    imap: () => Object.assign(new ImapFlow({ logger: false }), {
      connect: async () => {}, mailboxOpen: async () => ({ uidValidity: 7n, exists: 1 }),
      fetchOne: async (uid: number, fields: { source?: unknown }) => {
        if (mode === 'offline') throw new Error('disconnected')
        if (!fields.source) return { uid, size: original.length }
        sources.push(fields.source)
        if (mode === 'wrong-uid') return { uid: uid + 1, source: original }
        return { uid, source: fields.source === true && mode !== 'short' ? original : original.subarray(0, 128) }
      },
    }),
    smtp: () => Object.assign(nodemailer.createTransport({ host: 'smtp.example.com' }), {
      sendMail: async (options: SendMailOptions) => {
        assert.equal(options.disableFileAccess, true)
        assert.equal(options.disableUrlAccess, true)
        assert.deepEqual(options.to, ['target@example.com'])
        assert.equal(options.cc, undefined)
        assert.equal(options.bcc, undefined)
        const compiled = await mime.sendMail(options)
        assert.ok(Buffer.isBuffer(compiled.message))
        sent.push(compiled.message)
        if (mode === 'uncertain') throw new Error('disconnected')
        return { messageId: compiled.messageId, accepted: ['target@example.com'], rejected: [] }
      },
    }),
  })
  let record: unknown
  const runtime = new MailAssistantWorkspaceRuntime({ currentScope: () => owner,
    store: { read: async () => record, write: async (_scope, value) => { record = value } },
    api: { verify: async () => {}, execute: api.execute.bind(api) },
  })
  t.after(() => runtime.cancel())
  await runtime.connect(owner, credentials)
  const command = (await runtime.binding(owner))!.commands![0]
  const id = { uid: 2197, uid_validity: '7' }
  const data = { ...id, to: ['target@example.com'], text: '转给你参考' }
  const args = argv('message.forward', data)
  assert.match(mailSchema('message'), /message.forward/)
  assert.doesNotThrow(() => JSON.parse(mailSchema('message.forward')))
  for (const extra of [{ attachments: [] }, { from: 'spoof@example.com' }, { to: [] }, { uid_validity: undefined }]) {
    assert.throws(() => mailRequest(argv('message.forward', { ...data, ...extra })))
  }
  assert.equal(command.evaluateCommand?.(args)?.kind, 'approval')
  assert.equal(command.scheduledOperation?.(args)?.action, 'message.forward')
  assert.notDeepEqual(command.scheduledOperation?.(args)?.replayIdentity,
    command.scheduledOperation?.(argv('message.forward', { ...data, uid: 2198 }))?.replayIdentity)
  const preview = await command.execute(argv('message.get', id), '.')
  assert.equal(preview.isError, false)
  assert.match(preview.text, /excel表格分析功能测试.xlsx/)
  assert.equal(preview.text.includes('"content":'), false)
  assert.deepEqual(sources, [{ start: 0, maxLength: original.length + 1 }, true])
  const result = await command.execute(args, '.')
  assert.deepEqual(result.delivery, { action: 'message.forward', target: data.to[0], confirmation: 'submitted' })
  assert.equal(sent.length, 1)
  const parsed = await simpleParser(sent[0])
  assert.equal(parsed.subject, `Fwd: ${filename}`)
  assert.equal(parsed.from?.value[0].address, credentials.email)
  assert.equal(parsed.replyTo, undefined)
  assert.equal(parsed.inReplyTo, undefined)
  assert.match(parsed.text!, /转给你参考[\s\S]*author@example.com[\s\S]*请查收表格/)
  assert.equal(parsed.attachments.length, 1)
  assert.equal(parsed.attachments[0].filename, filename)
  assert.deepEqual(parsed.attachments[0].content, content)
  const stale = await command.execute(argv('message.forward', { ...data, uid_validity: '8' }), '.')
  assert.equal(stale.notExecuted, true)
  for (mode of ['short', 'wrong-uid', 'offline'] as const) {
    const failure = await command.execute(args, '.')
    assert.equal(failure.notExecuted, true)
    assert.equal(failure.executionUncertain, undefined)
    assert.match(failure.text, /邮件未发送/)
  }
  assert.equal(sent.length, 1)
  mode = 'uncertain'
  const uncertain = await command.execute(args, '.')
  assert.equal(uncertain.executionUncertain, true)
  assert.equal(uncertain.notExecuted, undefined)
  assert.equal(sent.length, 2)
})

test('forward recovers a legacy source workbook name only with matching structure and a complete full fetch', async () => {
  const mime = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' })
  const subject = 'excel表格分析功能测试.xlsx'
  const xml = Buffer.from('<xml/>')
  const workbook = Buffer.from(zipSync({ '[Content_Types].xml': xml, 'xl/workbook.xml': xml, '_rels/.rels': xml }))
  let original = Buffer.alloc(0)
  let truncateFull = false
  const sent: SendMailOptions[] = []
  const api = new MailApi({
    imap: () => Object.assign(new ImapFlow({ logger: false }), {
      connect: async () => {}, mailboxOpen: async () => ({ uidValidity: 7n }),
      fetchOne: async (uid: number, fields: { source?: unknown }) => {
        const size = original.length - 6002
        if (!fields.source) return { uid, size }
        return { uid, source: fields.source === true ? (truncateFull ? original.subarray(0, -10) : original) : original.subarray(0, size + 1) }
      },
    }),
    smtp: () => Object.assign(nodemailer.createTransport({ host: 'smtp.example.com' }), {
      sendMail: async (options: SendMailOptions) => {
        sent.push(options)
        return { messageId: '<sent@example.com>', accepted: ['target@example.com'] }
      },
    }),
  })
  const forward = () => api.execute(credentials, mailRequest(argv('message.forward', {
    uid: 1, uid_validity: '7', to: ['target@example.com'],
  })), AbortSignal.timeout(5000))
  for (const [filename, content, expected] of [
    ['source', workbook, subject], ['source', xml, 'source'], ['其他.xlsx', workbook, '其他.xlsx'],
  ] as const) {
    const compiled = await mime.sendMail({ subject, text: 'x'.repeat(7000), attachments: [{ filename, content }] })
    assert.ok(Buffer.isBuffer(compiled.message))
    original = Buffer.from(compiled.message)
    await forward()
    assert.equal(sent.at(-1)?.attachments?.[0].filename, expected)
    assert.deepEqual(sent.at(-1)?.attachments?.[0].content, content)
  }
  truncateFull = true
  await assert.rejects(forward(), /未能完整读取/)
  assert.equal(sent.length, 3)
})

test('forward refuses oversize messages and excess attachment counts before SMTP', async () => {
  const mime = nodemailer.createTransport({ streamTransport: true, buffer: true })
  const original = (await mime.sendMail({ subject: 'files', text: 'body',
    attachments: Array.from({ length: 11 }, (_, i) => ({ filename: `${i}.txt`, content: 'x' })),
  })).message
  assert.ok(Buffer.isBuffer(original))
  let size = original.length
  let reads = 0
  const api = new MailApi({
    imap: () => Object.assign(new ImapFlow({ logger: false }), {
      connect: async () => {}, mailboxOpen: async () => ({ uidValidity: 7n, exists: 1 }),
      fetchOne: async (uid: number, fields: { source?: unknown }) => {
        if (!fields.source) return { uid, size }
        reads++
        return { uid, source: original }
      },
    }),
    smtp: () => assert.fail('invalid forward must not reach SMTP'),
  })
  const forward = () => api.execute(credentials, mailRequest(argv('message.forward', {
    to: ['target@example.com'], uid: 1, uid_validity: '7',
  })), AbortSignal.timeout(5000))
  await assert.rejects(forward(), /附件超过 10 个/)
  size = 24 * 1024 * 1024 + 1
  await assert.rejects(forward(), /超过 24 MiB/)
  assert.equal(reads, 1)
})

for (const mode of ['interactive', 'scheduled', 'scheduled-catalog'] as const) {
  test(`mail attachment inspection, approval and content checks through ${mode} tools`, async t => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'csep-mail-flow-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const path = join(root, 'source')
    await writeFile(path, 'before')
    let record: unknown
    let submissions = 0
    const runtime = new MailAssistantWorkspaceRuntime({ currentScope: () => owner,
      store: { read: async () => record, write: async (_scope, value) => { record = value } },
      api: { verify: async () => {}, execute: async (_account, _request, _signal, attachments) => {
        submissions++
        assert.equal(attachments?.[0].content.toString(), 'before')
        return { message_id: '<sent@example.com>', status: 'submitted', accepted: ['recipient@example.com'], rejected: [] }
      } },
    })
    t.after(() => runtime.cancel())
    await runtime.connect(owner, credentials)
    const binding = (await runtime.binding(owner))!
    const policy: ToolPolicy = { workspaceDir: root, fileAccess: 'workspace', allowedTools: ['read'], allowedPaths: [], deniedPaths: [],
      commandPolicy: 'disabled', approvalMode: 'confirm-each', unattended: mode !== 'interactive',
      attachmentNamesByPath: new Map([[path, 'report.txt']]) }
    const files = mailAssistantFileReader(root, policy)
    let receipt: ScheduledDeliveryReceipt | undefined
    const scheduled: ScheduledToolExecution = { issue: async () => undefined, submit: async (_tool, _operation, _signal, invoke) => {
      const result = await invoke()
      receipt = result.delivery
      return result
    } }
    const catalog: ScheduledConnectorCatalog = { version: 1, connectors: [{ id: 'mail-assistant', revision: binding.revision,
      authorization: { account: 'a'.repeat(64), remote: false }, tools: [{ connectorId: 'mail-assistant', name: 'mail_assistant_execute',
        kind: 'command', commandKind: 'execute', label: 'Mail', description: 'Mail', promptSnippet: 'Mail', parameters: {} }] }] }
    const tools = attachConnectorTools({ tools: [], permissions: new Map(), dispose: async () => {} }, mode === 'scheduled-catalog' ? undefined : binding,
      root, mode === 'interactive' ? undefined : scheduled, undefined, mode === 'scheduled-catalog' ? catalog : undefined, async () => binding, undefined, files)
    const execute = tools.tools.find(tool => tool.name === 'mail_assistant_execute')!
    const inspected = await execute.execute('inspect', { args: argv('attachment.inspect', { path }) }, undefined)
    assert.equal(inspected.details.isError, false)
    const file = JSON.parse(inspected.content[0].text) as MailAttachment
    assert.equal(file.size, 6)
    assert.equal(file.filename, 'report.txt')
    const stale = await execute.execute('stale-name', { args: argv('message.send', {
      to: ['recipient@example.com'], subject: 'Report', text: 'Body', attachments: [{ ...file, filename: 'source' }],
    }) }, undefined)
    assert.equal(stale.details.notExecuted, true)
    const args = argv('message.send', { to: ['recipient@example.com'], subject: 'Report', text: 'Body', attachments: [file] })
    assert.equal(binding.commands![0].scheduledOperation!(args)?.action, 'message.send')
    const decision = tools.evaluateConnectorCommand?.('mail_assistant_execute', { args })
    assert.equal(decision?.kind, 'approval')
    const message = toolApprovalSummaryMessage({ registeredTool: true, toolName: 'mail_assistant_execute', summary: decision?.kind === 'approval' ? decision.summary : undefined })!
    assert.match(message, /report.txt[\s\S]*6 字节/)
    assert.doesNotMatch(message, /sha256|csep-mail-flow/)
    assert.equal((await execute.execute('send', { args }, undefined)).details.isError, false)
    if (mode !== 'interactive') {
      assert.equal(receipt?.attachmentSha256, file.sha256)
      assert.equal(receipt?.confirmation, 'submitted')
    }
    await writeFile(path, 'after!') // Same size, different hash.
    const changed = await execute.execute('changed', { args }, undefined)
    assert.equal(changed.details.notExecuted, true)
    assert.equal(changed.details.executionUncertain, undefined)
    assert.match(changed.content[0].text, /附件内容或大小已变化/)
    assert.equal(submissions, 1)
    await runtime.disconnect(owner)
    assert.equal((await execute.execute('disconnected', { args }, undefined)).details.isError, true)
    assert.equal(submissions, 1)
  })
}

test('verification reports the failed protocol and reason without exposing server details', async () => {
  for (const [stage, flags, expected] of [
    ['IMAP', { code: 'SELF_SIGNED_CERT_IN_CHAIN' }, /IMAP 收件服务器的证书不受信任/],
    ['SMTP', { code: 'ECONNECTION', originalCode: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }, /SMTP 发件服务器的证书不受信任/],
    ['IMAP', { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }, /IMAP 收件服务器的证书与主机名不匹配/],
    ['IMAP', { code: 'CONNECT_TIMEOUT' }, /连接 IMAP 收件服务器超时/],
    ['SMTP', { code: 'EAUTH' }, /SMTP 发件服务验证未通过/],
    ['IMAP', { code: 'ENOTFOUND' }, /无法连接 IMAP 收件服务器/],
  ] as const) {
    const fail = async () => { throw Object.assign(new Error(credentials.authorizationCode), flags) }
    const smtp = nodemailer.createTransport({ host: 'smtp.example.com' })
    const api = new MailApi({
      imap: () => Object.assign(new ImapFlow({ logger: false }), {
        connect: stage === 'IMAP' ? fail : async () => {},
        mailboxOpen: async () => ({ path: 'INBOX', readOnly: true }),
      }),
      smtp: () => Object.assign(smtp, { verify: fail }),
    })
    await assert.rejects(api.verify(credentials, AbortSignal.timeout(5000)), error => {
      assert.ok(error instanceof Error)
      assert.match(error.message, expected)
      assert.doesNotMatch(error.message, /fixture-private-code/)
      return true
    })
  }
})

test('validates read-only inbox access during setup and reports a provider rejection during queries', async () => {
  const calls: unknown[] = []
  const account = { email: 'fixture@163.com', authorizationCode: 'fixture-private-code' }
  let opened = false
  const api = new MailApi({
    imap: () => Object.assign(new ImapFlow({ logger: false }), {
      connect: async () => { calls.push('IMAP login') },
      mailboxOpen: async (path: string, options: unknown) => {
        calls.push([path, options])
        if (!opened) throw Object.assign(new Error('Command failed'), { responseStatus: 'NO', responseText: 'EXAMINE Unsafe Login. fixture-private-code' })
        return { path, readOnly: true, uidNext: 1, uidValidity: 7n, exists: 0 }
      },
    }),
    smtp: () => Object.assign(nodemailer.createTransport({ host: 'smtp.example.com' }), {
      verify: async () => { calls.push('SMTP login'); return true },
    }),
  })
  const signal = AbortSignal.timeout(5000)
  const rejected = (error: unknown): boolean => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /邮箱服务拒绝打开文件夹/)
    assert.doesNotMatch(error.message, /fixture-private-code/)
    return true
  }
  await assert.rejects(api.verify(account, signal), rejected)
  assert.deepEqual(calls, ['IMAP login', ['INBOX', { readOnly: true }]])
  const request = { method: 'message.list', data: { folder: 'INBOX', limit: 5 } } as const
  await assert.rejects(api.execute(account, request, signal), rejected)
  opened = true
  await api.verify(account, signal)
  assert.deepEqual(await api.execute(account, request, signal), { folder: 'INBOX', uid_validity: '7', messages: [], next_before_uid: null })
  assert.equal(calls.filter(call => call === 'SMTP login').length, 1)
})

test('lists and searches unread mail when an inbox omits UIDNEXT', async () => {
  const lookup: unknown[] = []
  const searches: unknown[] = []
  let exists = 3
  const api = new MailApi({
    imap: () => Object.assign(new ImapFlow({ logger: false }), {
      connect: async () => {},
      mailboxOpen: async () => ({ uidValidity: 7n, exists }),
      fetchOne: async (range: string, fields: unknown) => { lookup.push([range, fields]); return { uid: 500 } },
      search: async (query: { uid: string }, options: unknown) => {
        searches.push([query, options])
        if (query.uid === '299:498') return [498]
        return searches.length === 2 ? [498, 500] : [498, 499, 500]
      },
      fetchAll: async (range: string) => range.split(',').map(uid => ({ uid: Number(uid), flags: new Set<string>() })),
    }),
    smtp: () => assert.fail('inbox queries use IMAP'),
  })
  const signal = AbortSignal.timeout(5000)
  const list = await api.execute(credentials, mailRequest(['message', 'list', '--json', '{"limit":2}']), signal)
  assert.deepEqual(lookup, [['*', { uid: true }]])
  assert.match(JSON.stringify(list), /"uid":500.*"uid":499.*"next_before_uid":499/)
  const unseen = await api.execute(credentials, mailRequest(['message', 'search', '--json', '{"unread":true}']), signal)
  assert.match(JSON.stringify(unseen), /"uid":500.*"uid":498/)
  await api.execute(credentials, mailRequest(['message', 'list', '--json', '{"before_uid":499,"uid_validity":"7"}']), signal)
  assert.deepEqual(searches, [
    [{ uid: '301:500' }, { uid: true }],
    [{ uid: '301:500', seen: false }, { uid: true }],
    [{ uid: '299:498' }, { uid: true }],
  ])
  assert.equal(lookup.length, 2, 'a valid cursor already provides the upper bound')
  exists = 0
  assert.deepEqual(await api.execute(credentials, mailRequest(['message', 'list', '--json', '{}']), signal),
    { folder: 'INBOX', uid_validity: '7', messages: [], next_before_uid: null })
  assert.equal(lookup.length, 2)
})

test('mail assistant keeps independent scoped credentials and exposes dedicated commands only while connected', async t => {
  const dir = await mkdtemp(join(process.env.CSEP_TEST_TEMP ?? tmpdir(), 'mail-assistant-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const encryption = { available: () => true, encrypt: (value: string) => Buffer.from(value).toString('base64'), decrypt: (value: string) => Buffer.from(value, 'base64').toString() }
  const store = new ConnectorStore(dir, encryption, 'mail-assistant')
  const qqstore = new ConnectorStore(dir, encryption, 'qqmail')
  await qqstore.write(owner, { saved: 'other connection' })
  const requests: string[] = []
  const runtime = new MailAssistantWorkspaceRuntime({ store, currentScope: () => owner, api: {
    verify: async input => { assert.deepEqual(input, credentials); requests.push('verify') },
    execute: async (_input, request) => { requests.push(request.method); return { text: credentials.authorizationCode } },
  } })
  t.after(() => runtime.cancel())
  await assert.rejects(runtime.connect(owner, { ...credentials, email: 'test@example.com' }))
  await runtime.connect(owner, credentials)
  assert.equal((await runtime.state(owner)).accountLabel, credentials.email)
  assert.equal(await store.read({ ...owner, memberId: 'other' }), undefined)
  const disk = await readFile(join(new ScopePath(dir).ownerRoot(owner), 'connectors', 'mail-assistant.json'), 'utf8')
  assert.doesNotMatch(disk, /test@163.com|fixture-private-code|authorizationCode/)
  const binding = await runtime.binding(owner)
  const tools = attachConnectorTools({ tools: [], permissions: new Map(), dispose: async () => {} }, binding, '.')
  assert.deepEqual(tools.tools.map(tool => tool.name), ['mail_assistant_reference', 'mail_assistant_schema', 'mail_assistant_execute'])
  const decision = tools.evaluateConnectorCommand?.('mail_assistant_execute', send)
  assert.equal(decision?.kind, 'approval')
  assert.match(toolApprovalSummaryMessage({ registeredTool: true, toolName: 'mail_assistant_execute', summary: decision?.kind === 'approval' ? decision.summary : undefined }) ?? '',
    /test@163.com[\s\S]*recipient@example.com[\s\S]*Message body/)
  const list = { args: ['message', 'list', '--json', '{}'] }
  assert.equal(tools.evaluateConnectorCommand?.('mail_assistant_execute', list)?.kind, 'read')
  const execute = tools.tools.find(tool => tool.name === 'mail_assistant_execute')!
  assert.doesNotMatch(JSON.stringify(await execute.execute('read', list, undefined)), /fixture-private-code/)
  const invalid = { args: ['message', 'send', '--json', JSON.stringify({ to: ['one@example.com\r\nBcc: two@example.com'], subject: 'Hello', text: 'Body' })] }
  assert.equal((await execute.execute('invalid', invalid, undefined)).details.isError, true)
  await runtime.disconnect(owner)
  assert.equal((await execute.execute('stale', send, undefined)).details.isError, true)
  assert.equal(await runtime.binding(owner), undefined)
  assert.deepEqual(await qqstore.read(owner), { saved: 'other connection' })
  assert.deepEqual(requests, ['verify', 'message.list'])
})

test('redacts authorization codes from string values without changing the result shape', async () => {
  let record: unknown
  const runtime = new MailAssistantWorkspaceRuntime({
    currentScope: () => owner,
    store: { read: async () => record, write: async (_scope, value) => { record = value } },
    api: { verify: async () => {}, execute: async () => ({ messages: [{ uid: 7, subject: 'code 7' }] }) },
  })
  try {
    await runtime.connect(owner, { ...credentials, authorizationCode: '7' })
    const binding = await runtime.binding(owner)
    const result = await binding!.commands![0].execute(['message', 'list', '--json', '{}'], '.')
    assert.deepEqual(JSON.parse(result.text), { messages: [{ uid: 7, subject: 'code [redacted]' }] })
  } finally { runtime.cancel() }
})

test('custom IMAP and SMTP endpoints refuse authentication without the required STARTTLS upgrade', async t => {
  const commands: string[] = []
  const server = createServer(socket => {
    socket.on('error', () => {})
    socket.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR] fixture\r\n')
    socket.on('data', bytes => {
      const command = bytes.toString()
      commands.push(command)
      socket.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR\r\n${command.split(' ')[0]} OK done\r\n`)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const endpoint = { host: '127.0.0.1', port: address.port, security: 'starttls' } as const
  const account = { ...credentials, email: 'test@example.com', servers: { imap: endpoint, smtp: endpoint } }
  const api = new MailApi()
  await assert.rejects(api.verify(account, AbortSignal.timeout(5000)), /无法与 IMAP 收件服务器建立加密连接/)
  assert.doesNotMatch(commands.join(''), /AUTHENTICATE|LOGIN/)
  server.removeAllListeners('connection')
  server.on('connection', socket => {
    socket.on('error', () => {})
    socket.write('220 fixture ESMTP\r\n')
    socket.on('data', bytes => {
      const command = bytes.toString()
      commands.push(command)
      socket.write(command.startsWith('EHLO') ? '250 fixture\r\n' : '502 Unsupported\r\n')
    })
  })
  await assert.rejects(api.execute(account, { method: 'message.send', data: { to: ['recipient@example.com'], subject: 'Test', text: 'Body' } }, AbortSignal.timeout(5000)))
  assert.match(commands.join(''), /STARTTLS/)
  assert.doesNotMatch(commands.join(''), /AUTH PLAIN|AUTH LOGIN|MAIL FROM/)
})
